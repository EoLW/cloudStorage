import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { Client, classify, ensure, type Transport } from "./client";
import {
	type Config,
	isolatedInstance,
	loadConfig,
	localEvalEnv,
	optionsSchema,
} from "./config";
import { evaluate } from "./evaluate";
import {
	type Baseline,
	baselineSchema,
	contextSchema,
	qualityKeys,
	qualitySchema,
} from "./gate";
import { type Reason, reasonSchema } from "./reasons";
import { fileNodeSchema, indexStatusSchema, listFolder } from "./runner";
import {
	type CorpusDoc,
	dataset,
	manifest,
	readVerifiedDocument,
	validateOffline,
} from "./schema";

export const calibrationOptions = z.strictObject({
	dryRun: z.boolean().default(false),
	skipUpload: z.boolean().default(false),
	skipSmoke: z.boolean().default(false),
	fixtures: z.boolean().default(false),
	runs: z
		.string()
		.regex(/^[1-9]\d*$/)
		.default("3")
		.transform(Number)
		.refine(Number.isSafeInteger),
	tag: optionsSchema.shape.tag.unwrap().default("cal"),
	writeBaseline: z.string().trim().min(1).optional(),
});
type CalibrationOptions = z.infer<typeof calibrationOptions>;
type CalibrationInput = {
	root: string;
	config: Config;
	corpusDir: string;
	options: CalibrationOptions;
	transport?: Transport;
	progress: (message: string) => void;
};

export function calibrationConfig(
	root: string,
	source: NodeJS.ProcessEnv = process.env,
) {
	const env = { ...localEvalEnv(root), ...source };
	// 不从应用的 .env 推断隔离授权、账号或目标。
	if (
		!env.EVAL_BASE_URL ||
		env.EVAL_LOCAL_ISOLATED !== "1" ||
		!env.EVAL_IDENTIFIER?.trim() ||
		!env.EVAL_PASSWORD ||
		!env.EVAL_CORPUS_DIR?.trim()
	)
		throw new Error("缺少本机校准配置");
	const config = loadConfig(
		optionsSchema.parse({ saveRaw: true }),
		root,
		source,
	);
	ensure(isolatedInstance(config), "auth");
	return { config, corpusDir: resolve(root, env.EVAL_CORPUS_DIR.trim()) };
}

export class CalibrationError extends Error {
	constructor(readonly reason: string) {
		super(reason);
	}
}
const rootName = "__rag_eval_corpus";
const id = z.string().min(1);
const created = z.object({ node: fileNodeSchema });
const folderOf = (doc: CorpusDoc) =>
	doc.relativePath.slice(0, doc.relativePath.indexOf("/"));
const nameOf = (doc: CorpusDoc) =>
	doc.relativePath.slice(doc.relativePath.indexOf("/") + 1);
const foldersOf = (docs: CorpusDoc[]) => new Set(docs.map(folderOf));

async function inspect(client: Client, docs: CorpusDoc[]) {
	const root = (await listFolder(client, null)).get(rootName);
	const folders = new Map<string, string>();
	const files = new Map<string, string>();
	if (!root) return { rootId: undefined, folders, files };
	if (root.type !== "folder")
		throw new CalibrationError("语料根目录类型冲突，请手动核对");
	const expected = foldersOf(docs);
	const seen = new Set([root.id]);
	for (const [folderName, folder] of await listFolder(client, root.id)) {
		if (
			folder.type !== "folder" ||
			!expected.has(folderName) ||
			seen.has(folder.id)
		)
			throw new CalibrationError(
				"语料根目录含非清单节点或重复节点，请手动核对",
			);
		seen.add(folder.id);
		folders.set(folderName, folder.id);
		for (const file of (await listFolder(client, folder.id)).values()) {
			const doc = docs.find(
				(d) => d.relativePath === `${folderName}/${file.name}`,
			);
			if (!doc || file.type !== "file" || seen.has(file.id)) {
				const kind = file.type === "folder" ? "意外子目录" : "非清单或重复文件";
				throw new CalibrationError(
					`语料分组 ${folderName} 存在${kind}，请手动核对`,
				);
			}
			if (doc.sha256 !== file.checksum || doc.bytes !== file.size)
				throw new CalibrationError(
					`${doc.docId} checksum_mismatch，请手动核对，不会覆盖`,
				);
			seen.add(file.id);
			files.set(doc.docId, file.id);
		}
	}
	return { rootId: root.id, folders, files };
}
async function createFolder(
	client: Client,
	parentId: string | null,
	name: string,
) {
	const { node } = await client.rpc("files/createFolder", created, {
		name,
		parentId,
	});
	ensure(
		node.type === "folder" && node.parentId === parentId && node.name === name,
		"corpus",
	);
	return node.id;
}
async function upload(
	client: Client,
	doc: CorpusDoc,
	parentId: string,
	dir: string,
) {
	const bytes = readVerifiedDocument(dir, doc);
	const name = nameOf(doc);
	const task = await client.rpc(
		"uploads/create",
		z.object({
			task: z.object({ id }),
			mode: z.unknown(),
			chunkSize: z.unknown(),
		}),
		{ parentId, name, size: bytes.length, conflict: "skip" },
	);
	const taskId = task.task.id;
	let leaseId: string | undefined;
	let completed = false;
	try {
		const chunkSize = z.number().int().positive().parse(task.chunkSize);
		if (task.mode !== "local")
			throw new CalibrationError("校准仅支持本机存储分片上传");
		const lease = await client.rpc("uploads/lease", z.object({ leaseId: id }), {
			id: taskId,
			action: "acquire",
		});
		leaseId = lease.leaseId;
		for (let offset = 0; offset < bytes.length; offset += chunkSize) {
			await client.uploadChunk(
				taskId,
				leaseId,
				offset,
				bytes.subarray(offset, offset + chunkSize),
				bytes.length,
			);
		}
		const { node } = await client.rpc("uploads/complete", created, {
			id: taskId,
			leaseId,
		});
		completed = true;
		ensure(
			node.type === "file" &&
				node.parentId === parentId &&
				node.name === name &&
				node.checksum === doc.sha256 &&
				node.size === doc.bytes,
			"corpus",
		);
		return node.id;
	} catch (error) {
		if (!completed) {
			try {
				await client.rpc(
					"uploads/cancel",
					z.object({ ok: z.literal(true) }),
					{ id: taskId, leaseId },
					true,
				);
			} catch {
				throw new CalibrationError(
					`${doc.docId} ${classify(error)}，上传取消未核实`,
				);
			}
		}
		if (error instanceof CalibrationError) throw error;
		throw new CalibrationError(`${doc.docId} 上传失败 ${classify(error)}`);
	}
}

const availabilitySchema = z.object({
	enabled: z.boolean(),
	configured: z.boolean(),
});
function formatIndexError(error: string | null | undefined) {
	if (!error) return "";
	const redacted = error
		.replace(/[\r\n\t]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
		.replace(/\bsk-[A-Za-z0-9_-]+/g, "sk-[REDACTED]")
		.replace(
			/\b(api[_-]?key|token|secret|password)\s*[:=]\s*\S+/gi,
			"$1=[REDACTED]",
		)
		.replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, "$1?[REDACTED]");
	if (!redacted) return "";
	const truncated =
		redacted.length > 200 ? `${redacted.slice(0, 200)}…` : redacted;
	return `: ${truncated}`;
}
async function waitForIndexes(
	client: Client,
	docs: CorpusDoc[],
	files: Map<string, string>,
	config: Config,
) {
	const deadline = performance.now() + config.indexTimeoutMs;
	const triggered = new Set<string>();
	const remaining = () => {
		const ms = deadline - performance.now();
		if (ms <= 0)
			throw new CalibrationError("index_timeout，请检查 Worker 与模型配置");
		return Math.min(ms, config.turnMs);
	};
	while (true) {
		const { items, summary } = await client.rpc(
			"ai/getIndexStatus",
			indexStatusSchema,
			{ nodeIds: [...files.values()] },
			false,
			remaining(),
		);
		const enqueue: { nodeId: string; docId: string }[] = [];
		let pending = false;
		for (const doc of docs) {
			const nodeId = files.get(doc.docId);
			ensure(nodeId, "corpus");
			const item = items[nodeId];
			ensure(item?.nodeId === nodeId, "index");
			if (item.status === "failed" || item.status === "skipped") {
				const detail =
					item.status === "failed" ? formatIndexError(item.error) : "";
				throw new CalibrationError(
					`${doc.docId} index_${item.status}${detail}`,
				);
			}
			if (item.status === "ready") {
				if (
					!item.currentModelMatched ||
					item.embeddingModel !== summary.embeddingModel ||
					item.embeddingDimensions !== summary.embeddingDimensions ||
					item.chunkCount < doc.minChunks
				)
					throw new CalibrationError(`${doc.docId} index_mismatch`);
				continue;
			}
			ensure(
				["unindexed", "pending", "indexing"].includes(item.status),
				"index",
			);
			pending = true;
			if (item.status === "unindexed" && !triggered.has(nodeId))
				enqueue.push({ nodeId, docId: doc.docId });
		}
		if (!pending) return;
		for (const { nodeId, docId } of enqueue) {
			triggered.add(nodeId);
			const trigger = await client.rpc(
				"ai/indexNode",
				z.object({ nodeId: z.literal(nodeId), status: id }),
				{ nodeId },
				false,
				remaining(),
			);
			if (trigger.status === "failed" || trigger.status === "skipped")
				throw new CalibrationError(`${docId} index_${trigger.status}`);
		}
		// 预算不足一次轮询间隔时，不再发起请求。计时器可能略早于截止时刻唤醒。
		const waitMs = deadline - performance.now();
		if (waitMs <= 2000) {
			await delay(Math.max(0, Math.ceil(waitMs)));
			throw new CalibrationError("index_timeout，请检查 Worker 与模型配置");
		}
		await delay(2000);
	}
}

// 全树检查先于任何创建。只取消本次未完成的上传，保留已核实文件供下一次续跑。
export async function prepareCorpus(
	input: CalibrationInput,
	docs: CorpusDoc[] = manifest.documents,
) {
	const { config, corpusDir, options, transport, progress } = input;
	ensure(isolatedInstance(config), "auth");
	const client = new Client(config, transport);
	await client.health();
	try {
		await client.login();
		const tree = await inspect(client, docs);
		const skippedExisting = tree.files.size;
		const missing = docs.filter((doc) => !tree.files.has(doc.docId));
		const counts = { skippedExisting, missing: missing.length, uploaded: 0 };
		progress(`已存在 ${skippedExisting} 份，缺少 ${missing.length} 份`);
		const checkAvailability = async () => {
			const availability = await client.rpc(
				"ai/getChatAvailability",
				availabilitySchema,
			);
			const ready = availability.enabled && availability.configured;
			progress(
				ready
					? `AI 状态就绪（enabled=${availability.enabled}, configured=${availability.configured}）`
					: `AI 未就绪（enabled=${availability.enabled}, configured=${availability.configured}）`,
			);
			return availability;
		};
		if (options.dryRun) {
			const availability = await checkAvailability();
			return { rootId: tree.rootId, counts, availability };
		}
		if (options.skipUpload) return { rootId: tree.rootId, counts };
		const availability = await checkAvailability();
		if (!availability.enabled || !availability.configured)
			throw new CalibrationError(
				`unavailable（enabled=${availability.enabled}, configured=${availability.configured}）`,
			);
		const rootId = tree.rootId ?? (await createFolder(client, null, rootName));
		for (const name of foldersOf(docs)) {
			if (!tree.folders.has(name))
				tree.folders.set(name, await createFolder(client, rootId, name));
		}
		for (const doc of missing) {
			const parent = tree.folders.get(folderOf(doc));
			ensure(parent, "corpus");
			progress(`上传 ${doc.docId}`);
			tree.files.set(doc.docId, await upload(client, doc, parent, corpusDir));
			counts.uploaded++;
		}
		ensure(new Set(tree.files.values()).size === docs.length, "corpus");
		progress("等待全部文档索引就绪");
		await waitForIndexes(client, docs, tree.files, config);
		return { rootId, counts };
	} finally {
		await client.logout();
	}
}

const latency = z.object({
	p50: z.number().nonnegative().nullable(),
	p95: z.number().nonnegative().nullable(),
});
const roundSchema = z.object({
	version: z.literal(1),
	ok: z.literal(true),
	hard: z.array(reasonSchema).length(0),
	context: contextSchema,
	metrics: z.object({
		quality: qualitySchema,
		timingMs: z.object({
			retrieval: latency,
			generationFirst: latency,
			shortcut: latency,
		}),
		usage: z.object({ coverage: z.number().min(0).max(1).nullable() }),
	}),
});
const channelCount = z.number().int().nonnegative();
const outcomeSchema = z.object({
	item: z.object({ id }),
	state: z.enum(["completed", "excluded"]),
	pass: z.boolean(),
	qualityIssues: z.array(reasonSchema),
	hard: z.array(reasonSchema).length(0),
	cleanup: z.array(reasonSchema).length(0),
	turns: z.array(
		z.object({
			score: z.object({
				channels: z.object({
					vector: channelCount,
					keyword: channelCount,
					both: channelCount,
					unknown: channelCount,
				}),
				facts: z.array(z.boolean()),
			}),
		}),
	),
});
const rawSchema = z.object({
	version: z.literal(1),
	failures: z.array(reasonSchema).length(0),
	results: z.array(outcomeSchema),
});
type Round = {
	summary: z.infer<typeof roundSchema>;
	outcomes: Map<string, z.infer<typeof outcomeSchema>>;
};
function readRound(base: string, runId: string): Round {
	ensure(/^[a-f0-9-]{36}$/.test(runId));
	const read = (tier: string, name: string): unknown =>
		JSON.parse(readFileSync(join(base, tier, runId, name), "utf8"));
	const summary = roundSchema.parse(read("ci", "summary.json"));
	const { results } = rawSchema.parse(read("private", "raw.json"));
	const outcomes = new Map(results.map((row) => [row.item.id, row]));
	ensure(results.length === dataset.length && outcomes.size === dataset.length);
	for (const item of dataset) {
		const result = outcomes.get(item.id);
		const excluded = item.fixture && !summary.context.fixtures;
		ensure(result && result.state === (excluded ? "excluded" : "completed"));
	}
	return { summary, outcomes };
}

export function spread(values: number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	const min = sorted[0];
	const max = sorted.at(-1);
	const left = sorted[Math.floor((sorted.length - 1) / 2)];
	const right = sorted[Math.floor(sorted.length / 2)];
	ensure(
		min !== undefined &&
			max !== undefined &&
			left !== undefined &&
			right !== undefined,
	);
	return { median: (left + right) / 2, min, max, range: max - min };
}

function aggregateRounds(rounds: Round[]) {
	const context = rounds[0]?.summary.context;
	ensure(context?.suite === "full");
	for (const { summary } of rounds) {
		if (
			!summary.ok ||
			summary.hard.length ||
			JSON.stringify(summary.context) !== JSON.stringify(context)
		)
			throw new CalibrationError("校准轮次硬门禁未通过或上下文不一致");
	}
	const metrics = qualityKeys.map((key) => {
		const values = rounds.map((r) => r.summary.metrics.quality[key]);
		return { key, values, ...spread(values) };
	});
	const baseline: Baseline = baselineSchema.parse({
		version: 1,
		context,
		pairedRuns: rounds.length,
		quality: Object.fromEntries(metrics.map((m) => [m.key, m.median])),
	});
	const failures = new Map<Reason, number>();
	const cases = dataset
		.filter((item) => !item.fixture || context.fixtures)
		.map((item) => {
			const results = rounds.map((round) => {
				const result = round.outcomes.get(item.id);
				ensure(result?.state === "completed");
				return result;
			});
			const passes = results.filter((r) => r.pass).length;
			const changes = results.filter(
				(r, i) => i > 0 && r.pass !== results[i - 1]?.pass,
			).length;
			for (const result of results) {
				for (const reason of new Set(result.qualityIssues))
					failures.set(reason, (failures.get(reason) ?? 0) + 1);
			}
			return {
				id: item.id,
				passes,
				flaky: passes > 0 && passes < results.length,
				flipRate: results.length > 1 ? changes / (results.length - 1) : null,
			};
		});
	const flaky = cases.filter((c) => c.flaky).map((c) => c.id);
	return {
		baseline,
		metrics,
		cases,
		flaky,
		flakyRate: flaky.length / cases.length,
		failures,
		calibrated: rounds.length >= 3,
	};
}

type Aggregate = ReturnType<typeof aggregateRounds>;
function calibrationReport(stats: Aggregate, rounds: Round[]) {
	const percent = (v: number | null) =>
		v === null ? "N/A" : `${(100 * v).toFixed(2)}%`;
	const lines = [
		"# RAG 校准汇总",
		"",
		stats.calibrated
			? "所有轮次通过硬门禁，基线已校准。"
			: "不足三轮，基线仅供诊断。",
		"",
		"| 指标 | 各轮数值（按执行顺序） | 中位数 | 最小值 | 最大值 | 极差 |",
		"| --- | --- | --- | --- | --- | --- |",
		...stats.metrics.map(
			(m) =>
				`| ${[m.key, m.values.join(" / "), m.median, m.min, m.max, m.range].join(" | ")} |`,
		),
		"",
		"## 分轮延迟与主生成用量",
		"",
		"延迟单位为毫秒，每项按 P50 / P95 展示。覆盖率不含向量化、追问改写和评委。",
		"",
		"| 轮次 | 检索 | 生成首字 | 短路拒答 | Token 覆盖率 |",
		"| --- | --- | --- | --- | --- |",
	];
	for (const [i, { summary }] of rounds.entries()) {
		const { timingMs, usage } = summary.metrics;
		const times = [
			timingMs.retrieval,
			timingMs.generationFirst,
			timingMs.shortcut,
		].map(
			(t) => `${t.p50?.toFixed(1) ?? "N/A"} / ${t.p95?.toFixed(1) ?? "N/A"}`,
		);
		lines.push(`| ${[i + 1, ...times, percent(usage.coverage)].join(" | ")} |`);
	}
	lines.push(
		"",
		"## 逐题稳定性",
		"",
		`同时出现通过与失败的题目占 ${percent(stats.flakyRate)}。翻转题号为 ${stats.flaky.join("、") || "无"}。`,
		"",
		"相邻两轮通过状态变化次数除以相邻轮次对数，单轮记 N/A。",
		"",
		"| 题号 | 通过次数 | 翻转率 |",
		"| --- | --- | --- |",
		...stats.cases.map(
			(c) => `| ${[c.id, c.passes, percent(c.flipRate)].join(" | ")} |`,
		),
		"",
		"## 失败分类",
		"",
		"同一题同一轮的相同原因只计一次。",
		"",
		...[...stats.failures].map(([code, n]) => `- ${code} × ${n}`),
		"",
	);
	return lines.join("\n");
}

function privateReport(stats: Aggregate, rounds: Round[]) {
	const categories = new Map<string, number>();
	const channels = { vector: 0, keyword: 0, both: 0, unknown: 0 };
	const misses = new Map<string, number>();
	for (const { outcomes } of rounds) {
		for (const item of dataset) {
			const outcome = outcomes.get(item.id);
			if (outcome?.state !== "completed" || outcome.pass) continue;
			categories.set(item.category, (categories.get(item.category) ?? 0) + 1);
			for (const [index, { score }] of outcome.turns.entries()) {
				for (const key of Object.keys(channels) as (keyof typeof channels)[])
					channels[key] += score.channels[key];
				score.facts.forEach((passed, fact) => {
					if (passed) return;
					const point = `${item.id} 第 ${index + 1} 问要点 ${fact + 1}`;
					misses.set(point, (misses.get(point) ?? 0) + 1);
				});
			}
		}
	}
	const ranked = (counts: Map<string, number>) =>
		[...counts]
			.sort((a, b) => b[1] - a[1])
			.map(([key, n]) => `- ${key} × ${n}`);
	const lines = [
		"# 本地校准失败诊断",
		"",
		"## 失败题次与召回通道",
		"",
		...ranked(categories),
		`失败题候选中仅向量 ${channels.vector}、仅关键词 ${channels.keyword}、双路 ${channels.both}、未知 ${channels.unknown}。`,
		"",
		"## 常见质量缺陷",
		"",
		...ranked(stats.failures),
		"",
		"## 高频缺失要点",
		"",
		...ranked(misses).slice(0, 20),
		"",
		"按失败轮数降序排列。要点编号从 1 开始，按黄金题集顺序。",
	];
	for (const entry of [...stats.cases].sort((a, b) => a.passes - b.passes)) {
		if (entry.passes === rounds.length) continue;
		const item = dataset.find((q) => q.id === entry.id);
		ensure(item);
		lines.push(
			"",
			`## ${entry.id} · ${item.category} · 失败 ${rounds.length - entry.passes} 轮`,
			"",
		);
		for (const [i, round] of rounds.entries()) {
			const result = round.outcomes.get(entry.id);
			if (!result || result.pass) continue;
			lines.push(
				`- 第 ${i + 1} 轮，${[...new Set(result.qualityIssues)].join("、")}`,
			);
			for (const [j, turn] of result.turns.entries()) {
				const { channels, facts } = turn.score;
				const missed = facts.flatMap((pass, index) =>
					pass ? [] : [index + 1],
				);
				lines.push(
					`  - 第 ${j + 1} 问，向量 ${channels.vector}，关键词 ${channels.keyword}，双路 ${channels.both}，未知 ${channels.unknown}，缺失要点 ${missed.join("、") || "无"}`,
				);
				if (missed.length)
					lines.push(`  - 参考答案 ${item.turns[j]?.reference}`);
			}
		}
	}
	return `${lines.join("\n")}\n`;
}

export function saveCalibration(
	root: string,
	runIds: string[],
	writeBaseline?: string,
) {
	const base = join(root, "test-results", "rag-eval");
	ensure(new Set(runIds).size === runIds.length);
	const rounds = runIds.map((runId) => readRound(base, runId));
	const stats = aggregateRounds(rounds);
	const batch = `calibration-${randomUUID()}`;
	const ci = join(base, "ci", batch);
	const privateDir = join(base, "private", batch);
	mkdirSync(privateDir, { recursive: true, mode: 0o700 });
	mkdirSync(ci, { recursive: true });
	writeFileSync(
		join(privateDir, "bad-cases.md"),
		privateReport(stats, rounds),
		{ mode: 0o600 },
	);
	writeFileSync(
		join(ci, "calibration-report.md"),
		calibrationReport(stats, rounds),
	);
	const json = `${JSON.stringify(stats.baseline, null, 2)}\n`;
	writeFileSync(join(ci, "baseline.json"), json);
	if (writeBaseline) {
		const destination = resolve(root, writeBaseline);
		mkdirSync(dirname(destination), { recursive: true });
		writeFileSync(destination, json, { flag: "wx" });
	}
	return {
		batch,
		calibrated: stats.calibrated,
		flaky: stats.flaky,
		flakyRate: stats.flakyRate,
		baseline: stats.baseline,
	};
}

export async function runRounds(input: CalibrationInput, rootId?: string) {
	let fixtureParent = rootId;
	const { config, root, options, progress, transport } = input;
	ensure(isolatedInstance(config), "auth");
	const run = async (stage: "check" | "smoke" | "full", round = 0) => {
		const suffix = stage === "full" ? `-r${round}` : `-${stage}`;
		const fixtures = stage === "full" && options.fixtures;
		const runOptions = optionsSchema.parse({
			check: stage === "check",
			saveRaw: stage !== "check",
			suite: stage === "full" ? "full" : "smoke",
			fixtures,
			tag: options.tag.slice(0, 64 - suffix.length) + suffix,
		});
		progress(
			stage === "full"
				? `校准第 ${round} / ${options.runs} 轮`
				: stage === "smoke"
					? "执行冒烟"
					: "执行认证预检",
		);
		// 同进程复用两个开关共同解析出的 fixtures，父节点只取本次目录绑定。
		const { runId, summary, corpusRootId } = await evaluate({
			root,
			options: runOptions,
			config: { ...config, fixtureParent },
			progress,
			transport,
		});
		if (!summary.ok || summary.hard.length)
			throw new CalibrationError(
				`${stage} 硬门禁失败 ${summary.hard.join("、")}`,
			);
		ensure(
			corpusRootId && (!fixtureParent || corpusRootId === fixtureParent),
			"corpus",
		);
		fixtureParent = corpusRootId;
		return runId;
	};
	await run("check");
	if (!options.skipSmoke) await run("smoke");
	const ids: string[] = [];
	for (let i = 1; i <= options.runs; i++) ids.push(await run("full", i));
	return saveCalibration(root, ids, options.writeBaseline);
}

export async function calibrate(input: CalibrationInput) {
	const { config, corpusDir, root, options, progress } = input;
	ensure(isolatedInstance(config), "auth");
	if (
		!options.dryRun &&
		options.writeBaseline &&
		existsSync(resolve(root, options.writeBaseline))
	)
		throw new CalibrationError(
			"额外基线目标已存在，请指定新文件以保留原有结果",
		);
	progress("离线核验原件哈希、分块与定位");
	const validation = await validateOffline(corpusDir).catch(() => {
		throw new CalibrationError(
			"原件校验失败，请核对 EVAL_CORPUS_DIR 中的文件数量、哈希、分块和定位",
		);
	});
	ensure(validation.documents === 12 && validation.chunks === 280, "corpus");
	const plan = {
		documents: validation.documents,
		chunks: validation.chunks,
		upload: !options.skipUpload,
		smoke: !options.skipSmoke,
		runs: options.runs,
		fixtures: options.fixtures,
		questions: options.fixtures ? 50 : 48,
	};
	progress(`校准计划 ${JSON.stringify(plan)}`);
	progress("检查本机健康状态及目录，登录和登出会产生审计记录");
	let preparation: Awaited<ReturnType<typeof prepareCorpus>> | undefined;
	if (options.skipUpload && !options.dryRun) {
		// 直接沿用认证预检定位的目录，免去额外的登录与目录遍历。
		await new Client(config, input.transport).health();
	} else {
		preparation = await prepareCorpus(input);
		if (options.dryRun)
			return {
				ok: true,
				status: "dry-run",
				plan,
				counts: preparation.counts,
				...(preparation.availability
					? { availability: preparation.availability }
					: {}),
			};
		ensure(preparation.rootId, "corpus");
	}
	const result = await runRounds(input, preparation?.rootId);
	const counts = preparation?.counts ?? {
		skippedExisting: validation.documents,
		missing: 0,
		uploaded: 0,
	};
	return {
		ok: true,
		status: result.calibrated ? "calibrated" : "diagnostic",
		plan,
		counts,
		...result,
	};
}
