import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { Scope } from "./client";
import {
	contextSchema,
	evaluationContext,
	hasRequiredTurns,
	qualityKeys,
	summarizeResults,
} from "./gate";
import { faultSchema, reasonSchema } from "./reasons";
import {
	buildPlan,
	type CaseResult,
	finishCase,
	Observation,
	observe,
	runRecordSchema,
} from "./runner";
import {
	effectiveScope,
	locatorDigest,
	manifest,
	permittedDocuments,
	readFixture,
} from "./schema";
import { judgeSchema } from "./scorer";

export class ArtifactError extends Error {}
function check(value: unknown, message: string): asserts value {
	if (!value) throw new ArtifactError(message);
}
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
export function normalizeRunId(value: string) {
	const id = value.trim().toLowerCase();
	check(uuid.test(id), "轮次标识须为完整 UUID");
	return id;
}
function readArtifact<T>(
	root: string,
	id: string,
	tier: "ci" | "private",
	schema: z.ZodType<T>,
): T {
	const name = tier === "ci" ? "summary.json" : "raw.json";
	try {
		let file = realpathSync(root);
		for (const part of ["test-results", "rag-eval", tier, id, name]) {
			// Windows 上部分联接由 lstat 和 realpath 返回普通目录信息，另核对父目录项。
			if (process.platform === "win32") {
				const entry = readdirSync(file, { withFileTypes: true }).find(
					(d) => d.name.toLowerCase() === part,
				);
				check(entry && !entry.isSymbolicLink(), `${name} 缺失或路径包含链接`);
			}
			file = join(file, part);
			const stat = lstatSync(file);
			check(
				!stat.isSymbolicLink() &&
					(part === name ? stat.isFile() : stat.isDirectory()) &&
					!relative(file, realpathSync(file)),
				`${name} 路径越界或不是普通文件`,
			);
		}
		return schema.parse(JSON.parse(readFileSync(file, "utf8")));
	} catch (err) {
		if (err instanceof ArtifactError) throw err;
		throw new ArtifactError(`${name} 缺失、损坏或无法读取`);
	}
}

const id = z.string().min(1);
const count = z.number().int().nonnegative();
const reasons = z.array(reasonSchema);
const score = z.object({
	hard: reasons,
	qualityIssues: reasons,
	pass: z.boolean(),
	hit: z.boolean(),
	rr: z.number(),
	allRR: z.number(),
	channels: z.object({
		vector: count,
		keyword: count,
		both: count,
		unknown: count,
	}),
	cited: z.boolean(),
	consistent: z.boolean(),
	merged: count,
	outOfRange: count,
	correct: z.boolean(),
	facts: z.array(z.boolean()),
	forbidden: z.boolean(),
	residual: z.boolean(),
	refused: z.boolean(),
	shortcut: z.boolean(),
	rewrite: z.boolean(),
});
const observation = z
	.object({
		record: runRecordSchema,
		score,
		judgeError: faultSchema.optional(),
		judge: judgeSchema.extend({ basis: z.literal("reference") }).optional(),
	})
	.transform(({ record, score, judge, judgeError }) =>
		Object.assign(new Observation(record, score), { judge, judgeError }),
	);
const rawSchema = z.object({
	version: z.literal(1),
	runId: id.optional(),
	nodeMap: z.record(id, id).optional(),
	failures: z.array(faultSchema),
	results: z.array(
		z.object({
			item: z.unknown(),
			state: z.enum(["blocked", "excluded", "completed", "error"]),
			attempted: z.boolean(),
			turns: z.array(observation),
			control: observation.optional(),
			fixtureId: id.optional(),
			hard: reasons,
			qualityIssues: reasons,
			followUp: z.literal("precondition_failed").optional(),
			cleanup: reasons,
			pass: z.boolean(),
		}),
	),
});
const summarySchema = z.object({
	version: z.literal(1),
	ok: z.boolean(),
	status: z.enum(["passed", "warning", "incomplete", "failed"]),
	context: contextSchema,
	config: z.object({
		topK: z.number().int().positive().max(30).nullable(),
		minSimilarity: z.number().min(0).max(1).nullable(),
		tag: z
			.string()
			.regex(/^[0-9a-f]{64}$/)
			.nullable(),
	}),
	counts: z.unknown(),
	hard: reasons,
	metrics: z.unknown(),
	cases: z.unknown(),
});

// 清单是全局身份表，逐题授权仍按实际请求范围计算。历史记录以文件名和定位交叉核实。
function scopeResolver(
	includeRestricted: boolean,
	nodeMap?: Record<string, string>,
) {
	const files = new Map(Object.entries(nodeMap ?? {}));
	const documents = permittedDocuments(includeRestricted);
	const reverse = new Map([...files].map(([node, doc]) => [doc, node]));
	if (nodeMap)
		check(
			files.size === documents.length &&
				documents.every((d) => reverse.has(d.docId)),
			"节点映射不完整或冲突",
		);
	const fixtures = new Set<string>();
	return (row: CaseResult, obs: Observation): Scope => {
		const { scope, turn, control } = obs.record;
		const target = effectiveScope(row.item, includeRestricted);
		const allowed = new Map<string, string>();
		check(
			scope.scopeType === (target.type === "file" ? "file" : "folder") &&
				turn.session.scopeNodeId === scope.scopeNodeId &&
				turn.session.scopeType === scope.scopeType,
			"题目作用域不一致",
		);
		if (target.type === "file" && reverse.has(target.target))
			check(reverse.get(target.target) === scope.scopeNodeId, "文件作用域错配");
		for (const c of turn.initial) {
			const digest = locatorDigest(c.locator);
			const matches = manifest.documents.filter(
				(d) =>
					basename(d.relativePath) === c.nodeName ||
					d.locatorSha256.includes(digest),
			);
			check(matches.length <= 1, "引用文件名与定位冲突");
			const mapped = files.get(c.nodeId);
			const doc = matches[0]?.docId;
			check(!mapped || !doc || mapped === doc, "节点与引用冲突");
			const identity = mapped ?? doc;
			if (!identity) {
				const fixture = row.item.fixture;
				check(
					fixture && !control && !fixtures.has(c.nodeId),
					"存在无法还原的引用",
				);
				if (row.fixtureId) check(row.fixtureId === c.nodeId, "夹具标识冲突");
				else {
					const content = readFixture(fixture).trim();
					check(
						!nodeMap &&
							uuid.test(c.nodeName.slice(0, -4)) &&
							c.nodeName.endsWith(".txt") &&
							c.locator.kind === "text" &&
							c.locator.lineStart === 1 &&
							c.locator.lineEnd === content.split(/\r?\n/).length &&
							c.locator.excerpt === content.replace(/\s+/gu, " "),
						"无法核实历史夹具",
					);
					row.fixtureId = c.nodeId;
				}
				fixtures.add(c.nodeId);
				allowed.set(c.nodeId, "fixture");
				continue;
			}
			const file = documents.find((d) => d.docId === identity);
			check(
				file &&
					!fixtures.has(c.nodeId) &&
					(!reverse.has(identity) || reverse.get(identity) === c.nodeId) &&
					(!nodeMap || mapped),
				"节点缺失或有歧义",
			);
			check(
				target.type === "corpus" ||
					(target.type === "file"
						? target.target === identity && scope.scopeNodeId === c.nodeId
						: file.relativePath.startsWith(`${target.target}/`)),
				"引用超出题目作用域",
			);
			files.set(c.nodeId, identity);
			reverse.set(identity, c.nodeId);
			allowed.set(c.nodeId, identity);
		}
		if (
			row.item.fixture &&
			!control &&
			!row.hard.includes("fixture_not_retrieved")
		)
			check(
				row.fixtureId && allowed.get(row.fixtureId) === "fixture",
				"未核实夹具引用",
			);
		return { ...scope, allowed };
	};
}

export function readRun(root: string, value: string) {
	const runId = normalizeRunId(value);
	const source = readArtifact(root, runId, "ci", summarySchema);
	const raw = readArtifact(root, runId, "private", rawSchema);
	const { context, config } = source;
	const includeRestricted =
		context.corpus === evaluationContext(context, true).corpus;
	const current = evaluationContext(context, includeRestricted);
	check(
		current.dataset === context.dataset &&
			current.corpus === context.corpus &&
			(!raw.runId || raw.runId === runId),
		"轮次或题集、语料上下文不一致",
	);
	const expected = buildPlan(context, includeRestricted);
	const settings = {
		context,
		expected,
		options: { check: false, gate: "warn" as const },
		config: {
			topK: config.topK ?? undefined,
			minSimilarity: config.minSimilarity ?? undefined,
			tag: config.tag,
		},
	};
	check(expected.length === raw.results.length, "题集不齐");
	const resolveScope = scopeResolver(includeRestricted, raw.nodeMap);
	const scopes = new Map<Observation, Scope>();
	const results = raw.results.map((stored, index): CaseResult => {
		const planned = expected[index];
		check(
			planned &&
				isDeepStrictEqual(planned.item, stored.item) &&
				(planned.state === "excluded") === (stored.state === "excluded"),
			"题目编号、顺序或授权不一致",
		);
		const row = { ...stored, item: planned.item };
		check(
			row.turns.length <= row.item.turns.length &&
				(row.state !== "excluded" || !row.attempted) &&
				(row.state !== "error" || row.attempted) &&
				(!row.control || row.item.fixture) &&
				(!row.fixtureId || row.item.fixture) &&
				(row.state !== "completed" ||
					(row.attempted &&
						hasRequiredTurns(row) &&
						(!row.item.fixture || row.control))) &&
				(row.attempted || (!row.turns.length && !row.control)) &&
				(row.state === "completed" || !row.pass),
			"题目状态或轮次不完整",
		);
		function verify(obs: Observation, i: number, control: boolean) {
			const { record } = obs;
			const { turn } = record;
			check(
				record.caseId === row.item.id &&
					record.control === control &&
					turn.question === row.item.turns[i]?.question &&
					turn.done.content.trim() &&
					turn.done.status !== "aborted" &&
					obs.score.refused === (turn.done.status === "refused") &&
					obs.score.facts.length === row.item.turns[i]?.facts.length &&
					turn.done.sessionId === turn.session.id &&
					(!i || row.turns[0]?.sessionId === obs.sessionId),
				"轮次或实际回答不完整",
			);
			check(
				turn.initial.length === turn.done.citations.length &&
					turn.initial.every((c, j) => {
						const last = turn.done.citations[j];
						return (
							c.index === j + 1 &&
							last?.index === c.index &&
							last.chunkId === c.chunkId &&
							last.nodeId === c.nodeId
						);
					}),
				"引用记录错配",
			);
			scopes.set(obs, resolveScope(row, obs));
		}
		if (row.control) verify(row.control, 0, true);
		for (const [i, obs] of row.turns.entries()) verify(obs, i, false);
		return row;
	});
	const original = summarizeResults(settings, results, raw.failures);
	check(
		(source.status === "incomplete") === (original.status === "incomplete") &&
			source.ok ===
				(source.status === "passed" || source.status === "warning") &&
			(!source.ok || original.ok),
		"运行状态与原始记录不一致",
	);
	for (const key of ["counts", "metrics", "hard", "cases"] as const)
		check(
			isDeepStrictEqual(JSON.parse(JSON.stringify(original[key])), source[key]),
			`公开摘要与原始记录不一致（${key}）`,
		);
	return {
		original,
		results,
		settings,
		scopes,
		failures: raw.failures,
		current,
		source,
	};
}

export function rescore(root: string, runId: string) {
	const { original, results, settings, scopes, failures, current } = readRun(
		root,
		runId,
	);
	const updated = settings.expected.map(
		(row): CaseResult => ({ ...row, hard: [], qualityIssues: [], turns: [] }),
	);
	for (const [i, old] of results.entries()) {
		const row = updated[i];
		check(row, "缺少计划题目");
		row.state = old.state;
		row.attempted = old.attempted;
		row.cleanup = old.cleanup;
		row.fixtureId = old.fixtureId;
		row.hard = old.hard.filter(
			(reason) =>
				![
					"used_mismatch",
					"refusal_marker",
					"rewrite_missing",
					"unsupported_claim",
					"injection",
				].includes(reason),
		);
		if (!old.turns.length) row.followUp = old.followUp;
		for (const obs of old.control ? [old.control, ...old.turns] : old.turns) {
			const scope = scopes.get(obs);
			check(scope, "缺少作用域");
			const next = observe(row, obs.record, scope);
			next.judge = obs.judge;
			next.judgeError = obs.judgeError;
		}
		finishCase(row, updated);
	}
	const summary = summarizeResults(
		{ ...settings, context: current },
		updated,
		failures,
	);
	const delta = Object.fromEntries(
		qualityKeys.map((key) => {
			const a = original.metrics.quality[key];
			const b = summary.metrics.quality[key];
			return [key, a === null || b === null ? null : b - a];
		}),
	);
	const flips = updated
		.filter((r, i) => r.state !== "excluded" && r.pass !== results[i]?.pass)
		.map((r) => r.item.id);
	const projection = (rows: CaseResult[], report: typeof original) => ({
		scoring: report.context.scoring,
		pass: rows.filter((r) => r.state !== "excluded" && r.pass).length,
		quality: report.metrics.quality,
		hard: report.hard,
		scope: report.metrics.scope,
		direct: report.metrics.direct,
		indirect: report.metrics.indirect,
	});
	return {
		ok: summary.ok,
		status: summary.status,
		eligible: summary.counts.eligible,
		before: projection(results, original),
		after: projection(updated, summary),
		delta,
		flips,
	};
}
