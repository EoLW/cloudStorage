import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join, relative } from "node:path";

import { Client } from "pg";

import { envValue } from "./env";
import { redact } from "./redact";

const AI_CONFIG_SETTING_KEY = "ai.config";
const AI_EMBEDDING_DIMENSIONS = 1024;
const DEFAULT_TIMEOUT_MS = 5_000;
const ERROR_TEXT_LIMIT = 200;
const MODEL_TEXT_LIMIT = 120;
const NODE_TEXT_LIMIT = 200;
const FAILED_LIMIT = 10;
const KNOWN_INDEX_STATUSES = [
	"pending",
	"indexing",
	"ready",
	"failed",
	"skipped",
] as const;
const QUALITY_KEYS = [
	"hit",
	"mrr",
	"allMRR",
	"cited",
	"facts",
	"falseRefusal",
	"refusal",
	"multi",
] as const;
const ALLOWED_EVAL_STATUSES = new Set([
	"passed",
	"warning",
	"failed",
	"incomplete",
	"checked",
]);
const ALLOWED_EVAL_SUITES = new Set(["smoke", "core", "full"]);

const CONNECT_FIX =
	"确认 PostgreSQL 已启动且根 .env 的 DATABASE_URL 正确；本机可运行 docker start pg-dev";
const QUERY_FIX =
	"确认数据库已应用迁移：bun run db:migrate；并确认根 .env 的 DATABASE_URL 指向正确数据库";
const MISSING_DATABASE_URL_FIX =
	"在根目录 .env 中设置 DATABASE_URL，或运行 bun run setup -- install 完成安装";

export type AiDoctorStatus = "ok" | "warn" | "fail";

export interface AiDoctorCheck {
	id: string;
	label: string;
	critical: boolean;
	status: AiDoctorStatus;
	detail: string;
	fix?: string;
}

export interface AiConfigSummary {
	configured: boolean;
	enabled: boolean;
	chat: {
		baseUrl: string | null;
		model: string;
		hasKey: boolean;
	};
	embedding: {
		baseUrl: string | null;
		model: string;
		dimensions: number;
		sendDimensions: boolean;
		hasKey: boolean;
	};
	retrieval: {
		topK: number;
		minSimilarity: number;
		maxFileSizeMb: number;
	};
	updatedAt: string | null;
}

export interface AiRecentFailure {
	nodeId: string;
	nodeName: string;
	error: string | null;
	updatedAt: string;
}

export interface AiIndexSummary {
	counts: Record<string, number>;
	total: number;
	recentFailed: AiRecentFailure[];
}

export interface AiRecentEvaluation {
	runId: string;
	status: string;
	ok: boolean;
	preflight: boolean;
	suite: string;
	fixtures: boolean | null;
	topK: number | null;
	minSimilarity: number | null;
	quality: Record<(typeof QUALITY_KEYS)[number], number | null> | null;
	modifiedAt: string;
}

export interface AiDoctorReport {
	ok: boolean;
	mode: "ai";
	checks: AiDoctorCheck[];
	config: AiConfigSummary | null;
	indexes: AiIndexSummary | null;
	recentEvaluation: AiRecentEvaluation | null;
	warnings: string[];
	summary: {
		total: number;
		ok: number;
		warnings: number;
		failed: number;
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function positiveNumber(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: fallback;
}

function finiteNumber(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function toIsoDate(value: unknown): string | null {
	if (value instanceof Date) {
		return Number.isNaN(value.getTime()) ? null : value.toISOString();
	}
	if (typeof value === "string" && value.trim()) {
		const parsed = new Date(value);
		return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
	}
	return null;
}

/** 地址只保留源站，去掉用户信息、路径、查询与片段；非法地址不回显原值。 */
export function sanitizeAiBaseUrl(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return null;
		}
		return parsed.origin;
	} catch {
		return null;
	}
}

/** 错误明细先脱敏再单行截断，省略号计入 200 字上限。 */
export function sanitizeAiErrorText(
	value: unknown,
	secrets: string[] = [],
): string | null {
	if (value === null || value === undefined) return null;
	return redact(String(value), ERROR_TEXT_LIMIT, secrets);
}

function collectConfigSecrets(
	rawConfig: unknown,
	env: Record<string, string>,
): string[] {
	const secrets = new Set<string>();
	if (isRecord(rawConfig)) {
		for (const group of [rawConfig.chat, rawConfig.embedding]) {
			if (!isRecord(group)) continue;
			const encrypted = group.apiKeyEncrypted;
			if (typeof encrypted === "string" && encrypted.trim().length >= 6) {
				secrets.add(encrypted);
			}
		}
	}
	for (const key of ["BETTER_AUTH_SECRET", "STORAGE_ENCRYPTION_KEY"]) {
		const value = envValue(env, key);
		if (value.length >= 6) secrets.add(value);
	}
	return [...secrets];
}

function projectAiConfig(
	rawValue: unknown,
	updatedAt: unknown,
	secrets: string[],
): AiConfigSummary {
	const raw = isRecord(rawValue) ? rawValue : null;
	const chatRaw = raw && isRecord(raw.chat) ? raw.chat : {};
	const embeddingRaw = raw && isRecord(raw.embedding) ? raw.embedding : {};
	const retrievalRaw = raw && isRecord(raw.retrieval) ? raw.retrieval : {};

	const enabled = Boolean(raw?.enabled ?? false);
	const chatBaseUrl = stringValue(chatRaw.baseUrl);
	const chatModel = stringValue(chatRaw.model);
	const embeddingBaseUrl = stringValue(embeddingRaw.baseUrl);
	const embeddingModel = stringValue(embeddingRaw.model);
	const dimensions = positiveNumber(
		embeddingRaw.dimensions,
		AI_EMBEDDING_DIMENSIONS,
	);
	const configured = Boolean(
		chatBaseUrl.trim() &&
			chatModel.trim() &&
			embeddingBaseUrl.trim() &&
			embeddingModel.trim() &&
			dimensions === AI_EMBEDDING_DIMENSIONS,
	);
	const sendDimensions =
		typeof embeddingRaw.sendDimensions === "boolean"
			? embeddingRaw.sendDimensions
			: true;

	return {
		configured,
		enabled,
		chat: {
			baseUrl: sanitizeAiBaseUrl(chatBaseUrl),
			model: redact(chatModel, MODEL_TEXT_LIMIT, secrets),
			hasKey: Boolean(chatRaw.apiKeyEncrypted),
		},
		embedding: {
			baseUrl: sanitizeAiBaseUrl(embeddingBaseUrl),
			model: redact(embeddingModel, MODEL_TEXT_LIMIT, secrets),
			dimensions,
			sendDimensions,
			hasKey: Boolean(embeddingRaw.apiKeyEncrypted),
		},
		retrieval: {
			topK: positiveNumber(retrievalRaw.topK, 8),
			minSimilarity: finiteNumber(retrievalRaw.minSimilarity, 0.25),
			maxFileSizeMb: positiveNumber(retrievalRaw.maxFileSizeMb, 20),
		},
		updatedAt: toIsoDate(updatedAt),
	};
}

function buildIndexSummary(
	statusRows: readonly { status: unknown; count: unknown }[],
	failedRows: readonly {
		node_id: unknown;
		node_name: unknown;
		error: unknown;
		updated_at: unknown;
	}[],
	secrets: string[],
): AiIndexSummary {
	const counts: Record<string, number> = Object.create(null);
	for (const status of KNOWN_INDEX_STATUSES) counts[status] = 0;
	for (const row of statusRows) {
		const status = redact(stringValue(row.status), 64, secrets) || "unknown";
		const count = typeof row.count === "number" ? row.count : Number(row.count);
		if (!Number.isFinite(count) || count < 0) continue;
		counts[status] = (counts[status] ?? 0) + Math.trunc(count);
	}
	const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
	const recentFailed = failedRows.slice(0, FAILED_LIMIT).map((row) => ({
		nodeId: redact(stringValue(row.node_id), NODE_TEXT_LIMIT, secrets),
		nodeName: redact(stringValue(row.node_name), NODE_TEXT_LIMIT, secrets),
		error: sanitizeAiErrorText(row.error, secrets),
		updatedAt: toIsoDate(row.updated_at) ?? new Date(0).toISOString(),
	}));
	return { counts, total, recentFailed };
}

function classifyDatabaseError(
	error: unknown,
	phase: "connect" | "query",
): { detail: string; fix: string } {
	const code =
		isRecord(error) && typeof error.code === "string" ? error.code : "";
	const name = error instanceof Error ? error.name.toLowerCase() : "";
	const message = error instanceof Error ? error.message : "";
	const timedOut =
		code === "57014" ||
		name.includes("timeout") ||
		/timeout|timed out|超时/i.test(message);

	if (phase === "connect") {
		if (code === "3D000") {
			return {
				detail: "数据库连接失败：目标数据库不存在",
				fix: "创建数据库或修改根 .env 的 DATABASE_URL 指向已有数据库",
			};
		}
		if (code === "28P01" || code === "28000") {
			return {
				detail: "数据库连接失败：认证失败",
				fix: "核对根 .env 的 DATABASE_URL 用户名与密码",
			};
		}
		if (code === "ECONNREFUSED") {
			return { detail: "数据库连接失败：连接被拒绝", fix: CONNECT_FIX };
		}
		if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
			return {
				detail: "数据库连接失败：主机无法解析",
				fix: "检查根 .env 的 DATABASE_URL 主机名",
			};
		}
		if (timedOut) {
			return { detail: "数据库连接失败：连接超时", fix: CONNECT_FIX };
		}
		return {
			detail: "数据库连接失败：无法连接到 PostgreSQL",
			fix: CONNECT_FIX,
		};
	}

	if (code === "42P01") {
		return {
			detail: "数据库查询失败：缺少数据表",
			fix: QUERY_FIX,
		};
	}
	if (code === "42703") {
		return {
			detail: "数据库查询失败：缺少数据列",
			fix: QUERY_FIX,
		};
	}
	if (code === "42501") {
		return {
			detail: "数据库查询失败：权限不足",
			fix: "确认数据库用户可读取 app_settings、drive_nodes 与 ai_document_indexes 表",
		};
	}
	if (timedOut) {
		return {
			detail: "数据库查询失败：查询超时",
			fix: "确认数据库响应正常且无阻塞后重试",
		};
	}
	return {
		detail: "数据库查询失败：无法完成只读查询",
		fix: QUERY_FIX,
	};
}

type DatabaseOutcome =
	| { ok: true; config: AiConfigSummary; indexes: AiIndexSummary }
	| { ok: false; detail: string; fix: string };

async function queryAiDatabase(
	connectionString: string,
	env: Record<string, string>,
	timeoutMs: number,
): Promise<DatabaseOutcome> {
	let client: Client;
	try {
		client = new Client({
			connectionString,
			connectionTimeoutMillis: timeoutMs,
			query_timeout: timeoutMs,
			application_name: "cloudstorage-ai-doctor",
		});
	} catch {
		return {
			ok: false,
			detail: "数据库连接失败：连接参数无效",
			fix: CONNECT_FIX,
		};
	}
	try {
		await client.connect();
	} catch (error) {
		await client.end().catch(() => undefined);
		return { ok: false, ...classifyDatabaseError(error, "connect") };
	}
	try {
		const configResult = await client.query<{
			value: unknown;
			updated_at: unknown;
		}>("select value, updated_at from app_settings where key = $1 limit 1", [
			AI_CONFIG_SETTING_KEY,
		]);
		const rawConfig = configResult.rows[0]?.value;
		const secrets = collectConfigSecrets(rawConfig, env);
		const config = projectAiConfig(
			rawConfig,
			configResult.rows[0]?.updated_at,
			secrets,
		);
		const statsResult = await client.query<{
			status: unknown;
			count: unknown;
		}>(
			"select i.status as status, count(*)::int as count " +
				"from ai_document_indexes i " +
				"join drive_nodes n on n.id = i.node_id " +
				"where n.deleted_at is null and n.type = 'file' " +
				"group by i.status order by i.status",
		);
		const failedResult = await client.query<{
			node_id: unknown;
			node_name: unknown;
			error: unknown;
			updated_at: unknown;
		}>(
			"select i.node_id as node_id, n.name as node_name, i.error as error, i.updated_at as updated_at " +
				"from ai_document_indexes i " +
				"join drive_nodes n on n.id = i.node_id " +
				"where i.status = 'failed' and n.deleted_at is null and n.type = 'file' " +
				"order by i.updated_at desc, i.node_id asc limit 10",
		);
		const indexes = buildIndexSummary(
			statsResult.rows,
			failedResult.rows,
			secrets,
		);
		return { ok: true, config, indexes };
	} catch (error) {
		return { ok: false, ...classifyDatabaseError(error, "query") };
	} finally {
		await client.end().catch(() => undefined);
	}
}

function parseEvaluationSummary(
	raw: unknown,
	runId: string,
	modifiedAt: string,
): AiRecentEvaluation | null {
	if (!isRecord(raw) || raw.version !== 1) return null;
	if (typeof raw.ok !== "boolean") return null;
	const status = stringValue(raw.status);
	if (!ALLOWED_EVAL_STATUSES.has(status)) return null;
	const context = raw.context;
	if (!isRecord(context)) return null;
	const suite = stringValue(context.suite);
	if (!ALLOWED_EVAL_SUITES.has(suite)) return null;
	const fixtures =
		typeof context.fixtures === "boolean" ? context.fixtures : null;
	const metrics = raw.metrics;
	if (!isRecord(metrics)) return null;
	const qualityRaw = metrics.quality;
	if (!isRecord(qualityRaw)) return null;
	const quality = {} as Record<(typeof QUALITY_KEYS)[number], number | null>;
	for (const key of QUALITY_KEYS) {
		if (!(key in qualityRaw)) return null;
		const value = qualityRaw[key];
		if (value === null) {
			quality[key] = null;
			continue;
		}
		if (
			typeof value !== "number" ||
			!Number.isFinite(value) ||
			value < 0 ||
			value > 1
		) {
			return null;
		}
		quality[key] = value;
	}
	const config = raw.config;
	const topK =
		isRecord(config) &&
		typeof config.topK === "number" &&
		Number.isFinite(config.topK)
			? config.topK
			: null;
	const minSimilarity =
		isRecord(config) &&
		typeof config.minSimilarity === "number" &&
		Number.isFinite(config.minSimilarity)
			? config.minSimilarity
			: null;
	const preflight = status === "checked";
	return {
		runId: redact(runId, MODEL_TEXT_LIMIT) || "unknown",
		status,
		ok: raw.ok,
		preflight,
		suite,
		fixtures,
		topK,
		minSimilarity,
		quality: preflight ? null : quality,
		modifiedAt,
	};
}

async function scanRecentEvaluation(
	root: string,
): Promise<AiRecentEvaluation | null> {
	// 逐级检查公开目录，拒绝包括 ci 本身在内的链接，尤其是 Windows 目录联接。
	let ci = await realpath(root);
	for (const part of ["test-results", "rag-eval", "ci"]) {
		const entry = (await readdir(ci, { withFileTypes: true })).find(
			(d) => d.name === part,
		);
		if (!entry?.isDirectory() || entry.isSymbolicLink()) return null;
		ci = join(ci, part);
		if (relative(ci, await realpath(ci))) return null;
	}
	const candidates: { runId: string; path: string; mtime: number }[] = [];
	for (const entry of await readdir(ci, { withFileTypes: true })) {
		if (
			!entry.isDirectory() ||
			entry.isSymbolicLink() ||
			entry.name.toLowerCase() === "private"
		)
			continue;
		const path = join(ci, entry.name, "summary.json");
		try {
			const stat = await lstat(path);
			if (
				!stat.isFile() ||
				stat.isSymbolicLink() ||
				relative(path, await realpath(path))
			)
				continue;
			candidates.push({ runId: entry.name, path, mtime: stat.mtimeMs });
		} catch {
			// 校准目录没有摘要，评测目录也可能在扫描途中被清理。
		}
	}
	candidates.sort(
		(a, b) => b.mtime - a.mtime || a.runId.localeCompare(b.runId),
	);
	for (const { runId, path, mtime } of candidates) {
		try {
			const parsed = parseEvaluationSummary(
				JSON.parse(await readFile(path, "utf8")),
				runId,
				new Date(mtime).toISOString(),
			);
			if (parsed) return parsed;
		} catch {
			// 写入未完成或损坏时继续查找更早的有效摘要。
		}
	}
	return null;
}

function formatRate(value: number | null | undefined): string {
	if (typeof value !== "number" || !Number.isFinite(value)) return "N/A";
	return `${(value * 100).toFixed(1)}%`;
}

function formatCounts(counts: Record<string, number>): string {
	const entries = Object.entries(counts).filter(([, count]) => count > 0);
	if (entries.length === 0) return "尚无索引记录";
	return entries.map(([status, count]) => `${status}=${count}`).join("、");
}

function buildConfigCheck(config: AiConfigSummary): AiDoctorCheck {
	const addressLabel = (value: string | null) => value ?? "地址为空或无效";
	if (!config.configured) {
		return {
			id: "ai_config",
			label: "AI 配置",
			critical: false,
			status: "warn",
			detail: `AI 未配置完整（configured=false，enabled=${config.enabled}）`,
			fix: "在管理中心配置 chat/embedding 地址、模型与 1024 维向量化；无需 AI 时可忽略",
		};
	}
	if (!config.enabled) {
		return {
			id: "ai_config",
			label: "AI 配置",
			critical: false,
			status: "warn",
			detail: "AI 配置完整但未启用（enabled=false）",
			fix: "如需使用 AI 问答与检索，请在管理中心启用 AI 功能",
		};
	}
	return {
		id: "ai_config",
		label: "AI 配置",
		critical: false,
		status: "ok",
		detail:
			`已配置并启用：chat=${config.chat.model || "未配置"}@${addressLabel(config.chat.baseUrl)}；` +
			`embedding=${config.embedding.model || "未配置"}@${addressLabel(config.embedding.baseUrl)}（${config.embedding.dimensions} 维）；` +
			`topK=${config.retrieval.topK}，minSimilarity=${config.retrieval.minSimilarity}，sendDimensions=${config.embedding.sendDimensions}。` +
			`密钥 chat=${config.chat.hasKey ? "已配置" : "未配置"}，embedding=${config.embedding.hasKey ? "已配置" : "未配置"}`,
	};
}

function buildIndexCheck(indexes: AiIndexSummary): AiDoctorCheck {
	const detail =
		indexes.total === 0
			? "非回收站文件尚无索引记录"
			: `非回收站文件已有索引行 ${indexes.total} 条：${formatCounts(indexes.counts)}`;
	if ((indexes.counts.failed ?? 0) > 0) {
		return {
			id: "ai_indexes",
			label: "AI 索引统计",
			critical: false,
			status: "warn",
			detail,
		};
	}
	return {
		id: "ai_indexes",
		label: "AI 索引统计",
		critical: false,
		status: "ok",
		detail,
	};
}

function buildRecentFailuresCheck(indexes: AiIndexSummary): AiDoctorCheck {
	if (indexes.recentFailed.length === 0) {
		return {
			id: "ai_recent_failures",
			label: "最近失败索引",
			critical: false,
			status: "ok",
			detail: "无失败索引记录",
		};
	}
	return {
		id: "ai_recent_failures",
		label: "最近失败索引",
		critical: false,
		status: "warn",
		detail: `最近失败 ${indexes.recentFailed.length} 条（最多显示 10 条，按更新时间倒序、节点升序）`,
	};
}

function buildEvaluationCheck(
	recent: AiRecentEvaluation | null,
): AiDoctorCheck {
	if (!recent) {
		return {
			id: "ai_recent_evaluation",
			label: "最近本地评测",
			critical: false,
			status: "warn",
			detail:
				"无本地评测记录（test-results/rag-eval/ci 下没有有效 summary.json）",
			fix: "需要评测时运行 bun run eval:rag -- --suite smoke（需已启动实例）",
		};
	}
	if (recent.preflight) {
		return {
			id: "ai_recent_evaluation",
			label: "最近本地评测",
			critical: false,
			status: "warn",
			detail: `最近评测摘要 ${recent.runId}：预检（status=checked，跳过质量评分）`,
		};
	}
	const quality = recent.quality;
	const detail =
		`最近评测摘要 ${recent.runId}：status=${recent.status}，suite=${recent.suite}` +
		`${recent.fixtures ? "，含夹具" : ""}；` +
		`hit=${formatRate(quality?.hit)}，facts=${formatRate(quality?.facts)}，refusal=${formatRate(quality?.refusal)}`;
	return {
		id: "ai_recent_evaluation",
		label: "最近本地评测",
		critical: false,
		status: recent.ok && recent.status === "passed" ? "ok" : "warn",
		detail,
	};
}

function summarizeChecks(
	checks: AiDoctorCheck[],
	payload: Pick<AiDoctorReport, "config" | "indexes" | "recentEvaluation">,
): AiDoctorReport {
	const warnings = checks
		.filter((check) => check.status === "warn")
		.map((check) => check.detail);
	const failed = checks.filter((check) => check.status === "fail").length;
	return {
		ok: failed === 0,
		mode: "ai",
		checks,
		...payload,
		warnings,
		summary: {
			total: checks.length,
			ok: checks.filter((check) => check.status === "ok").length,
			warnings: warnings.length,
			failed,
		},
	};
}

/**
 * 独立快速只读 AI 诊断：只查询 AI 配置与索引表，扫描公开评测摘要，不读取私密目录。
 * 所有异常都转为固定安全文案，不透出原始错误消息或连接凭据。
 */
export async function runAiDoctor(
	root: string,
	env: Record<string, string>,
	options: { timeoutMs?: number } = {},
): Promise<AiDoctorReport> {
	try {
		const checks: AiDoctorCheck[] = [];
		let config: AiConfigSummary | null = null;
		let indexes: AiIndexSummary | null = null;
		const connectionString = envValue(env, "DATABASE_URL");
		if (!connectionString) {
			checks.push({
				id: "ai_database",
				label: "AI 诊断数据库",
				critical: true,
				status: "fail",
				detail: "未配置 DATABASE_URL（根目录 .env 或进程环境）",
				fix: MISSING_DATABASE_URL_FIX,
			});
		} else {
			const outcome = await queryAiDatabase(
				connectionString,
				env,
				options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
			);
			if (outcome.ok) {
				config = outcome.config;
				indexes = outcome.indexes;
				checks.push(buildConfigCheck(outcome.config));
				checks.push(buildIndexCheck(outcome.indexes));
				checks.push(buildRecentFailuresCheck(outcome.indexes));
			} else {
				checks.push({
					id: "ai_database",
					label: "AI 诊断数据库",
					critical: true,
					status: "fail",
					detail: outcome.detail,
					fix: outcome.fix,
				});
			}
		}
		let recentEvaluation: AiRecentEvaluation | null = null;
		try {
			recentEvaluation = await scanRecentEvaluation(root);
		} catch {
			recentEvaluation = null;
		}
		checks.push(buildEvaluationCheck(recentEvaluation));
		return summarizeChecks(checks, { config, indexes, recentEvaluation });
	} catch {
		return summarizeChecks(
			[
				{
					id: "ai_diagnosis",
					label: "AI 诊断",
					critical: true,
					status: "fail",
					detail: "AI 诊断执行失败，请检查本地环境与数据库配置",
					fix: "确认根 .env 的 DATABASE_URL 可用后重试：bun run doctor -- --ai",
				},
			],
			{ config: null, indexes: null, recentEvaluation: null },
		);
	}
}
