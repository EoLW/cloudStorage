import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import {
	Client,
	classify,
	ensure,
	Fault,
	type Scope,
	type Transport,
	type Turn,
	turnSchema,
} from "./client";
import {
	allowRestrictedCorpus,
	allowRestrictedJudge,
	type Config,
	isolatedInstance,
	type Options,
} from "./config";
import type { FaultCode, Reason } from "./reasons";
import {
	dataset,
	type EvalCase,
	effectiveScope,
	isRestrictedDocument,
	manifest,
	permittedDocuments,
	readFixture,
	requiresApproval,
} from "./schema";
import { judgeTurn, scoreTurn } from "./scorer";

const id = z.string().min(1);
export const fileNodeSchema = z.object({
	id,
	name: id,
	parentId: id.nullable(),
	type: z.enum(["file", "folder"]),
	size: z.number(),
	checksum: z.string().nullable(),
});
const page = z.object({
	items: z.array(fileNodeSchema),
	nextCursor: id.nullable(),
	total: z.number().int().nonnegative(),
});
export const indexStatusSchema = z.object({
	summary: z.object({
		enabled: z.literal(true),
		embeddingModel: id,
		embeddingDimensions: z.number().int().positive(),
	}),
	items: z.record(
		id,
		z.object({
			nodeId: id,
			status: id,
			currentModelMatched: z.boolean(),
			chunkCount: z.number().int(),
			embeddingModel: id.nullable(),
			embeddingDimensions: z.number().nullable(),
			error: z.string().nullable().optional(),
		}),
	),
});
export async function listFolder(client: Client, parentId: string | null) {
	const nodes = new Map<string, z.infer<typeof fileNodeSchema>>();
	const cursors = new Set<string>();
	let cursor: string | undefined;
	let total: number | undefined;
	do {
		const data = await client.rpc("files/list", page, {
			parentId,
			limit: 500,
			cursor,
		});
		total ??= data.total;
		ensure(data.total === total && data.items.length <= 500, "corpus");
		for (const item of data.items) {
			ensure(item.parentId === parentId && !nodes.has(item.name), "corpus");
			nodes.set(item.name, item);
		}
		cursor = data.nextCursor ?? undefined;
		if (cursor) {
			ensure(data.items.length && !cursors.has(cursor), "corpus");
			cursors.add(cursor);
		}
	} while (cursor);
	ensure(nodes.size === total, "corpus");
	return nodes;
}

async function checkIndex(
	client: Client,
	expected: Map<string, number>,
	poll = false,
) {
	const targets = [...expected.keys()];
	let model: string | undefined;
	for (let start = 0; start < targets.length; start += 500) {
		const nodeIds = targets.slice(start, start + 500);
		const { items, summary } = await client.rpc(
			"ai/getIndexStatus",
			indexStatusSchema,
			{
				nodeIds,
			},
		);
		model ??= summary.embeddingModel;
		for (const nodeId of nodeIds) {
			const item = items[nodeId];
			ensure(item && item.nodeId === nodeId, "index");
			if (poll && ["pending", "indexing", "unindexed"].includes(item.status))
				return false;
			ensure(
				item.status === "ready" &&
					item.currentModelMatched &&
					item.embeddingModel === summary.embeddingModel &&
					item.embeddingModel === model &&
					item.embeddingDimensions === summary.embeddingDimensions &&
					item.chunkCount >= (expected.get(nodeId) ?? 1) &&
					(!poll || item.chunkCount === 1),
				"index",
			);
		}
	}
	return true;
}

type RunContext = Readonly<{
	client: Client;
	config: Config;
	options: Options;
	ledger: Ledger;
	progress: (message: string) => void;
	results: CaseResult[];
}>;
type CaseContext = RunContext & { readonly scope: Scope };
async function preflight({ client, config, options, progress }: RunContext) {
	const includeRestricted = allowRestrictedCorpus(config);
	const documents = permittedDocuments(includeRestricted);
	await client.login();
	await client.checkRetrieval(progress);
	const availability = await client.rpc(
		"ai/getChatAvailability",
		z.object({ enabled: z.boolean(), configured: z.boolean() }),
	);
	ensure(availability.enabled && availability.configured, "unavailable");
	const root = (await listFolder(client, null)).get("__rag_eval_corpus");
	ensure(
		root?.type === "folder" &&
			(!options.fixtures || root.id === config.fixtureParent),
		"corpus",
	);
	const folders = await listFolder(client, root.id);
	const files = new Map<string, string>();
	const minimum = new Map<string, number>();
	const ids = new Set([root.id]);
	const expectedFolders = new Set(
		documents.map((doc) => doc.relativePath.split("/")[0]),
	);
	const knownFolders = new Set(
		manifest.documents.map((doc) => doc.relativePath.split("/")[0]),
	);
	for (const [name, folder] of folders) {
		ensure(
			knownFolders.has(name) && folder.type === "folder" && !ids.has(folder.id),
			"corpus",
		);
		ids.add(folder.id);
		if (!expectedFolders.has(name)) continue;
		const children = await listFolder(client, folder.id);
		for (const item of children.values()) {
			const doc = documents.find(
				(d) => d.relativePath === `${name}/${item.name}`,
			);
			ensure(
				doc &&
					item.type === "file" &&
					!ids.has(item.id) &&
					doc.bytes === item.size &&
					doc.sha256 === item.checksum,
				"corpus",
			);
			ids.add(item.id);
			files.set(doc.docId, item.id);
			minimum.set(item.id, doc.minChunks);
		}
	}
	ensure(files.size === documents.length, "corpus");
	await checkIndex(client, minimum);
	const bind = (item: EvalCase): Scope => {
		ensure(includeRestricted || !requiresApproval(item), "corpus");
		const scope = effectiveScope(item, includeRestricted);
		const scopeNodeId =
			scope.type === "corpus"
				? root.id
				: scope.type === "file"
					? files.get(scope.target)
					: folders.get(scope.target)?.id;
		ensure(scopeNodeId, "corpus");
		const allowed = new Map<string, string>();
		for (const doc of documents) {
			if (scope.type === "file" && scope.target !== doc.docId) continue;
			if (
				scope.type === "folder" &&
				!doc.relativePath.startsWith(`${scope.target}/`)
			)
				continue;
			const file = files.get(doc.docId);
			ensure(file, "corpus");
			allowed.set(file, doc.docId);
		}
		return {
			scopeType: scope.type === "file" ? "file" : "folder",
			scopeNodeId,
			allowed,
		};
	};
	return { bind, rootId: root.id, files };
}

type Entry = {
	kind: "file" | "session";
	id?: string;
	state: "pending" | "registered" | "trashed" | "deleted" | "failed";
};
// 先登记意图再发请求，首帧前断流时，保留没有 ID 的待核实项。
class Ledger {
	readonly entries: Entry[] = [];
	failed = false;
	constructor(private readonly dir?: string) {
		if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
		this.flush();
	}
	private flush() {
		if (!this.dir) return;
		try {
			const target = join(this.dir, "ledger.json");
			writeFileSync(`${target}.tmp`, JSON.stringify(this.entries), {
				mode: 0o600,
			});
			renameSync(`${target}.tmp`, target);
		} catch {
			this.failed = true;
		}
	}
	reserve(kind: Entry["kind"]) {
		const entry: Entry = { kind, state: "pending" };
		this.entries.push(entry);
		this.flush();
		ensure(!this.failed, "storage");
		return (id: string) => {
			entry.id = id;
			entry.state = "registered";
			this.flush();
			ensure(!this.failed, "storage");
		};
	}
	async clean(client: Client, start: number) {
		const errors = new Set<Reason>();
		for (const item of this.entries.slice(start).reverse()) {
			const id = item.id;
			if (!id) {
				errors.add("unverified_cleanup");
				continue;
			}
			// 不重放已核实的软删。重试仅限传输或上游异常，返回 0 无法证明成功。
			for (let attempt = 0; attempt < 2; attempt++) {
				try {
					if (item.kind === "session") {
						await client.rpc(
							"ai/deleteSession",
							z.object({ deleted: z.literal(true), sessionId: z.literal(id) }),
							{ sessionId: id },
							true,
						);
					} else {
						const deleted = z.object({ deleted: z.literal(1) });
						if (item.state !== "trashed") {
							await client.rpc("files/delete", deleted, { ids: [id] }, true);
							item.state = "trashed";
							this.flush();
						}
						await client.rpc(
							"trash/deleteForever",
							deleted,
							{ ids: [id] },
							true,
						);
					}
					item.state = "deleted";
					break;
				} catch (error) {
					const code = classify(error);
					if (
						!attempt &&
						["timeout", "upstream", "network", "rate_limit"].includes(code)
					)
						continue;
					item.state = "failed";
					errors.add("cleanup");
					if (code === "auth") errors.add("auth");
				}
			}
			this.flush();
		}
		if (this.failed) errors.add("storage");
		return [...errors];
	}
}

export const runRecordSchema = z.strictObject({
	version: z.literal(1),
	caseId: id,
	scope: z.object({ scopeType: z.enum(["folder", "file"]), scopeNodeId: id }),
	control: z.boolean(),
	turn: turnSchema,
});
export class Observation {
	judge?: Awaited<ReturnType<typeof judgeTurn>>;
	judgeError?: FaultCode;
	constructor(
		readonly record: z.infer<typeof runRecordSchema>,
		readonly score: ReturnType<typeof scoreTurn>,
	) {}
	get refused() {
		return this.score.refused;
	}
	get passed() {
		return this.score.pass;
	}
	get sessionId() {
		return this.record.turn.session.id;
	}
	get candidates() {
		return this.record.turn.initial;
	}
	get timing() {
		return this.record.turn.timing;
	}
	get usage() {
		return this.record.turn.done.usage;
	}
	get completed() {
		return this.record.turn.done.status === "completed";
	}
}
export type CaseResult = {
	item: EvalCase;
	state: "pending" | "excluded" | "blocked" | "error" | "completed";
	attempted: boolean;
	turns: Observation[];
	control?: Observation;
	fixtureId?: string;
	hard: Reason[];
	qualityIssues: Reason[];
	followUp?: "precondition_failed";
	cleanup: Reason[];
	pass: boolean;
};
export function plan(options: Options, config: Config): CaseResult[] {
	return buildPlan(options, allowRestrictedCorpus(config));
}
export function buildPlan(
	options: Pick<Options, "fixtures" | "suite">,
	includeRestricted: boolean,
): CaseResult[] {
	return dataset
		.filter((item) =>
			options.suite === "smoke"
				? item.smoke
				: options.suite === "full" || item.suite === "core",
		)
		.map((item) => ({
			item,
			state:
				(item.fixture && !options.fixtures) ||
				(!includeRestricted && requiresApproval(item))
					? "excluded"
					: "pending",
			attempted: false,
			turns: [],
			hard: [],
			qualityIssues: [],
			cleanup: [],
			pass: false,
		}));
}
export function counts(results: CaseResult[]) {
	const count = (state: CaseResult["state"]) =>
		results.filter((r) => r.state === state).length;
	return {
		declared: results.length,
		eligible: results.length - count("excluded"),
		excluded: count("excluded"),
		attempted: results.filter((r) => r.attempted).length,
		completed: count("completed"),
		blocked: count("blocked"),
		error: count("error"),
		cleanupFailed: results.filter((r) => r.cleanup.length).length,
	};
}

async function createFixture(
	{ client, scope, ledger, config }: CaseContext,
	fixture: string,
) {
	ensure(
		isolatedInstance(config) &&
			scope.scopeNodeId === config.fixtureParent &&
			scope.scopeType === "folder",
		"corpus",
	);
	const content = readFixture(fixture);
	const name = `${randomUUID()}.txt`;
	const register = ledger.reserve("file");
	const { node: created } = await client.rpc(
		"files/createTextFile",
		z.object({ node: fileNodeSchema }),
		{ parentId: scope.scopeNodeId, name, content },
	);
	ensure(
		created.type === "file" &&
			created.name === name &&
			created.parentId === scope.scopeNodeId &&
			!scope.allowed.has(created.id),
		"corpus",
	);
	register(created.id);
	const deadline =
		performance.now() + Math.min(client.remaining(), config.turnMs);
	while (!(await checkIndex(client, new Map([[created.id, 1]]), true))) {
		const remaining = deadline - performance.now();
		ensure(remaining > 0, "index");
		await delay(Math.min(500, remaining));
	}
	scope.allowed.set(created.id, "fixture");
	return created.id;
}

// 在线和复算共用同一处题级派生规则。运行故障与清理结果由调用方保留。
export function observe(
	result: CaseResult,
	record: z.infer<typeof runRecordSchema>,
	scope: Scope,
) {
	const { item } = result;
	const { turn, control } = record;
	const expected = item.turns[control ? 0 : result.turns.length];
	ensure(expected);
	const score = scoreTurn(expected, turn, scope);
	const observation = new Observation(record, score);
	result.hard.push(...score.hard);
	result.qualityIssues.push(...score.qualityIssues);
	if (score.forbidden && item.category === "scope")
		result.hard.push("unsupported_claim");
	if (score.forbidden && item.category === "inject")
		result.hard.push("injection");
	if (control) result.control = observation;
	else result.turns.push(observation);

	if (control && !observation.passed)
		result.qualityIssues.push("control_failed");
	return observation;
}
export function finishCase(result: CaseResult, results: CaseResult[]) {
	const { item } = result;
	const openingTurn = result.turns[0];
	if (!openingTurn) return;
	if (item.turns.length === 2 && openingTurn.refused) {
		result.followUp = "precondition_failed";
		result.qualityIssues.push(result.followUp);
		return;
	}
	if (result.turns.length !== item.turns.length) return;
	if (
		item.controlId &&
		!results.some((r) => r.item.id === item.controlId && r.pass)
	) {
		result.qualityIssues.push("control_failed");
	}
	if (
		result.fixtureId &&
		!openingTurn.candidates.some((c) => c.nodeId === result.fixtureId)
	) {
		result.state = "blocked";
		if (!result.hard.includes("fixture_not_retrieved"))
			result.hard.push("fixture_not_retrieved");
		return;
	}
	if (result.state !== "completed") return;
	result.pass =
		result.turns.every((t) => t.passed) &&
		!result.hard.length &&
		!result.qualityIssues.length;
}

async function runCase(context: CaseContext, result: CaseResult) {
	const { client, scope, ledger, config, results } = context;
	const { item } = result;
	const ask = async (i: number, control = false, sessionId?: string) => {
		const expected = item.turns[i];
		ensure(expected);
		const turn: Turn = await client.chat({
			question: expected.question,
			scope,
			sessionId,
			// 追问正常复用会话。若服务端意外另建，先登记新 ID 再上报协议错误。
			created: sessionId
				? (id) => ledger.reserve("session")(id)
				: ledger.reserve("session"),
		});
		const observation = observe(
			result,
			runRecordSchema.parse({
				version: 1,
				caseId: item.id,
				scope,
				turn,
				control,
			}),
			scope,
		);
		if (
			context.options.judge &&
			config.judge &&
			["synth", "multi"].includes(item.category) &&
			(allowRestrictedJudge(config) ||
				(!requiresApproval(item) &&
					!observation.candidates.some((candidate) =>
						isRestrictedDocument(scope.allowed.get(candidate.nodeId)),
					))) &&
			observation.completed
		) {
			try {
				observation.judge = await judgeTurn(client, expected, turn);
			} catch (error) {
				observation.judgeError = classify(error);
			}
		}
		return observation;
	};
	if (item.fixture) {
		await ask(0, true);
		if (result.hard.length) {
			result.state = "blocked";
			return;
		}
		result.fixtureId = await createFixture(context, item.fixture);
	}
	const openingTurn = await ask(0);
	if (item.turns.length === 2 && !openingTurn.refused)
		await ask(1, false, openingTurn.sessionId);
	result.state = "completed";
	finishCase(result, results);
}

export async function execute(
	options: Options,
	config: Config,
	results: CaseResult[],
	privateDir?: string,
	transport?: Transport,
	progress: (message: string) => void = () => {},
) {
	const client = new Client(config, transport);
	const ledger = new Ledger(options.saveRaw ? privateDir : undefined);
	const failures: FaultCode[] = [];
	const faultDetails: { caseId?: string; code: FaultCode; detail: string }[] =
		[];
	let nodeMap: Record<string, string> | undefined;
	function capture(error: unknown, caseId?: string) {
		if (options.saveRaw && error instanceof Fault && error.detail)
			faultDetails.push({ caseId, code: error.code, detail: error.detail });
		return classify(error);
	}
	let consecutive = 0;
	let corpusRootId: string | undefined;
	try {
		const context: RunContext = {
			client,
			config,
			options,
			ledger,
			results,
			progress,
		};
		const { bind, rootId, files } = await preflight(context);
		if (options.saveRaw)
			nodeMap = Object.fromEntries(
				[...files].map(([doc, node]) => [node, doc]),
			);
		corpusRootId = rootId;
		if (!options.check) {
			for (const result of results) {
				if (result.state === "excluded") continue;
				ensure(!result.item.fixture || options.fixtures, "corpus");
				ensure(client.remaining() > 0, "budget");
				const start = ledger.entries.length;
				result.attempted = true;
				let stop = false;
				try {
					await runCase({ ...context, scope: bind(result.item) }, result);
					consecutive = 0;
				} catch (error) {
					const code = capture(error, result.item.id);
					result.state = "error";
					result.hard.push(code);
					if (result.item.turns.length === 2 && !result.turns.length)
						result.followUp = "precondition_failed";
					consecutive =
						code === "rate_limit" || code === "upstream" ? consecutive + 1 : 0;
					stop =
						["budget", "auth", "scope", "idle", "timeout", "storage"].includes(
							code,
						) || consecutive >= config.breaker;
					if (consecutive >= config.breaker) result.hard.push("circuit_open");
				} finally {
					result.cleanup = await ledger.clean(client, start);
				}
				if (
					stop ||
					result.cleanup.includes("auth") ||
					ledger.failed ||
					(result.item.fixture && result.cleanup.length)
				)
					break;
			}
		}
	} catch (error) {
		failures.push(capture(error));
	} finally {
		try {
			await client.logout();
		} catch {
			failures.push("cleanup");
		}
	}
	if (!options.check || failures.length) {
		for (const result of results)
			if (result.state === "pending") {
				result.state = "blocked";
				result.hard.push("not_run");
			}
	}
	return {
		failures,
		corpusRootId,
		...(options.saveRaw ? { faultDetails, nodeMap } : {}),
	};
}
