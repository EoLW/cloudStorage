import {
	AI_EMBEDDING_COLUMN_DIMENSIONS,
	type AiChunkLocator,
	aiDocumentChunks,
	aiDocumentIndexes,
	and,
	asc,
	type Database,
	desc,
	driveNodes,
	eq,
	isNull,
	type SQL,
	sql,
} from "@cloudstorage/db";

import type { OpenAiCompatibleClient } from "./client";
import { readAiConfigStored, resolveRetrievalConfig } from "./config";
import { AI_ERROR_CODES, AiError } from "./errors";
import type {
	AiConfigResolved,
	AiRetrievalHit,
	AiRetrievalScope,
	AiRetrieveInput,
	AiRetrieveResult,
} from "./types";

const RRF_K = 60;
const MAX_QUERY_TERMS = 16;
const MIN_KEYWORD_SCORE = 1.0;

const CJK_SINGLE_CHAR_RE = /^[\u4e00-\u9fff]$/;

const ZH_STOPWORDS = new Set([
	"的",
	"了",
	"在",
	"是",
	"我",
	"你",
	"他",
	"她",
	"它",
	"们",
	"有",
	"和",
	"与",
	"及",
	"或",
	"就",
	"都",
	"而",
	"且",
	"也",
	"很",
	"到",
	"说",
	"要",
	"去",
	"会",
	"着",
	"没",
	"没有",
	"看",
	"好",
	"这",
	"那",
	"里",
	"中",
	"上",
	"下",
	"为",
	"以",
	"对",
	"把",
	"被",
	"从",
	"向",
	"关于",
	"请问",
	"一下",
	"什么",
	"怎么",
	"怎样",
	"如何",
	"为什么",
	"哪里",
	"哪儿",
	"哪些",
	"哪个",
	"多少",
	"是否",
	"可以",
	"能否",
	"吗",
	"呢",
	"吧",
	"啊",
	"哦",
	"呀",
	"样",
	"年",
	"月",
	"日",
]);

const EN_STOPWORDS = new Set([
	"a",
	"an",
	"the",
	"is",
	"are",
	"was",
	"were",
	"be",
	"been",
	"being",
	"in",
	"on",
	"at",
	"to",
	"for",
	"of",
	"with",
	"by",
	"from",
	"as",
	"and",
	"or",
	"but",
	"not",
	"what",
	"which",
	"who",
	"where",
	"when",
	"why",
	"how",
	"can",
	"could",
	"do",
	"does",
	"did",
	"this",
	"that",
	"it",
	"they",
	"we",
	"you",
]);

const zhWordSegmenter = new Intl.Segmenter("zh", { granularity: "word" });

function isStopword(token: string): boolean {
	return ZH_STOPWORDS.has(token) || EN_STOPWORDS.has(token);
}

/**
 * 使用 Node.js 内置 Intl.Segmenter("zh") 拆分中英文检索词项：
 * 合并相邻非停用单字汉字片段（如「文」「档」→「文档」）并过滤停用词，避免单字噪音。
 */
export function segmentQueryKeywords(query: string): string[] {
	const rawSegments = [...zhWordSegmenter.segment(query)].filter(
		(part) => part.isWordLike,
	);

	const mergedTokens: string[] = [];
	let pendingCjkRun = "";

	const flushCjkRun = () => {
		if (!pendingCjkRun) return;
		mergedTokens.push(pendingCjkRun);
		pendingCjkRun = "";
	};

	for (const part of rawSegments) {
		const token = part.segment.trim().toLowerCase();
		if (!token || isStopword(token)) {
			flushCjkRun();
			continue;
		}
		if (CJK_SINGLE_CHAR_RE.test(token)) {
			pendingCjkRun += token;
			continue;
		}
		flushCjkRun();
		mergedTokens.push(token);
	}
	flushCjkRun();

	const deduped: string[] = [];
	const seen = new Set<string>();
	for (const token of mergedTokens) {
		if (seen.has(token)) continue;
		seen.add(token);
		deduped.push(token);
	}

	const multiChar = deduped.filter((token) => token.length >= 2);
	const selected = multiChar.length > 0 ? multiChar : deduped;
	return selected.slice(0, MAX_QUERY_TERMS);
}

export type AiRetrieverDeps = {
	db: Database;
	encryptionKey: string;
	client: OpenAiCompatibleClient;
};

type CandidateRow = {
	chunkId: string;
	nodeId: string;
	nodeName: string;
	mimeType: string | null;
	extension: string | null;
	size: number;
	chunkIndex: number;
	content: string;
	locator: AiChunkLocator;
	score: number;
};

export function assertAiReadyForRetrieval(
	resolved: Pick<AiConfigResolved, "enabled" | "embedding">,
): void {
	if (!resolved.enabled) {
		throw new AiError(AI_ERROR_CODES.AI_DISABLED, "AI 功能尚未启用");
	}
	if (!resolved.embedding.baseUrl.trim() || !resolved.embedding.model.trim()) {
		throw new AiError(
			AI_ERROR_CODES.AI_NOT_CONFIGURED,
			"请先配置向量化模型的接口地址与模型标识",
		);
	}
	if (resolved.embedding.dimensions !== AI_EMBEDDING_COLUMN_DIMENSIONS) {
		throw new AiError(
			AI_ERROR_CODES.AI_DIMENSION_MISMATCH,
			`向量维度配置（${resolved.embedding.dimensions}）与数据库向量列（${AI_EMBEDDING_COLUMN_DIMENSIONS}）不一致`,
		);
	}
}

export function buildScopeFilterCondition(scope: AiRetrievalScope): SQL {
	if (scope.scopeType === "workspace") {
		return sql`true`;
	}
	if (scope.scopeType === "file") {
		if (!scope.scopeNodeId) {
			return sql`false`;
		}
		return eq(driveNodes.id, scope.scopeNodeId);
	}
	if (!scope.scopeNodeId) {
		return sql`false`;
	}
	const folderId = scope.scopeNodeId;
	return sql`${driveNodes.id} IN (
		WITH RECURSIVE scope_tree(id, depth) AS (
			SELECT dn.id, 0
			FROM drive_nodes dn
			WHERE dn.id = ${folderId}
				AND dn.type = 'folder'
				AND dn.deleted_at IS NULL
			UNION ALL
			SELECT child.id, st.depth + 1
			FROM drive_nodes child
			INNER JOIN scope_tree st ON child.parent_id = st.id
			WHERE child.deleted_at IS NULL
				AND st.depth < 200
		)
		SELECT id FROM scope_tree
	)`;
}

function buildBaseConditions(
	{ scope, withinFolderId }: AiRetrieveInput,
	embeddingModel: string,
): SQL {
	const condition = and(
		eq(driveNodes.type, "file"),
		isNull(driveNodes.deletedAt),
		eq(aiDocumentIndexes.status, "ready"),
		eq(aiDocumentIndexes.embeddingModel, embeddingModel),
		eq(aiDocumentIndexes.embeddingDimensions, AI_EMBEDDING_COLUMN_DIMENSIONS),
		buildScopeFilterCondition(scope),
		withinFolderId === undefined
			? undefined
			: buildScopeFilterCondition({
					scopeType: "folder",
					scopeNodeId: withinFolderId,
				}),
	);
	if (!condition) {
		throw new Error("无法构建检索过滤条件");
	}
	return condition;
}

async function hasReadyChunksInScope(
	db: Database,
	baseWhere: SQL,
): Promise<boolean> {
	const rows = await db
		.select({ id: aiDocumentChunks.id })
		.from(aiDocumentChunks)
		.innerJoin(
			aiDocumentIndexes,
			eq(aiDocumentChunks.nodeId, aiDocumentIndexes.nodeId),
		)
		.innerJoin(driveNodes, eq(aiDocumentChunks.nodeId, driveNodes.id))
		.where(baseWhere)
		.limit(1);
	return rows.length > 0;
}

async function queryVectorCandidates(
	db: Database,
	baseWhere: SQL,
	queryEmbedding: number[],
	minSimilarity: number,
	limit: number,
): Promise<CandidateRow[]> {
	const vectorLiteral = JSON.stringify(queryEmbedding);
	const distanceExpr = sql`(${aiDocumentChunks.embedding} <=> ${vectorLiteral}::halfvec(${sql.raw(String(AI_EMBEDDING_COLUMN_DIMENSIONS))}))`;
	const similarityExpr = sql<number>`CASE WHEN ${distanceExpr} = 'NaN'::float8 THEN 0.0 ELSE 1.0 - ${distanceExpr} END`;

	const rows = await db
		.select({
			chunkId: aiDocumentChunks.id,
			nodeId: aiDocumentChunks.nodeId,
			nodeName: driveNodes.name,
			mimeType: driveNodes.mimeType,
			extension: driveNodes.extension,
			size: driveNodes.size,
			chunkIndex: aiDocumentChunks.chunkIndex,
			content: aiDocumentChunks.content,
			locator: aiDocumentChunks.locator,
			score: similarityExpr,
		})
		.from(aiDocumentChunks)
		.innerJoin(
			aiDocumentIndexes,
			eq(aiDocumentChunks.nodeId, aiDocumentIndexes.nodeId),
		)
		.innerJoin(driveNodes, eq(aiDocumentChunks.nodeId, driveNodes.id))
		.where(and(baseWhere, sql`${similarityExpr} >= ${minSimilarity}`))
		.orderBy(desc(similarityExpr), asc(aiDocumentChunks.chunkIndex))
		.limit(limit);

	return rows
		.map((row) => ({
			...row,
			size: Number(row.size),
			score: Number(row.score),
		}))
		.filter((row) => Number.isFinite(row.score) && row.score >= minSimilarity);
}

async function queryKeywordCandidates(
	db: Database,
	baseWhere: SQL,
	query: string,
	limit: number,
): Promise<CandidateRow[]> {
	const terms = segmentQueryKeywords(query);
	const normalizedQuery = query.trim().toLowerCase();
	if (terms.length === 0 && normalizedQuery.length < 2) {
		return [];
	}

	const termScoreParts: SQL[] = terms.map(
		(term) =>
			sql`(CASE WHEN strpos(lower(${driveNodes.name}), ${term}) > 0 THEN 3.0 ELSE 0.0 END + CASE WHEN strpos(lower(${aiDocumentChunks.content}), ${term}) > 0 THEN 1.0 ELSE 0.0 END)`,
	);

	if (normalizedQuery.length >= 2) {
		const trgmExpr = sql`similarity(lower(${driveNodes.name}), ${normalizedQuery})`;
		termScoreParts.push(
			sql`(CASE WHEN ${trgmExpr} >= 0.45 THEN (${trgmExpr})::float8 * 2.5 ELSE 0.0 END)`,
		);
	}

	const keywordScoreExpr = sql<number>`(${sql.join(termScoreParts, sql` + `)})`;

	const rows = await db
		.select({
			chunkId: aiDocumentChunks.id,
			nodeId: aiDocumentChunks.nodeId,
			nodeName: driveNodes.name,
			mimeType: driveNodes.mimeType,
			extension: driveNodes.extension,
			size: driveNodes.size,
			chunkIndex: aiDocumentChunks.chunkIndex,
			content: aiDocumentChunks.content,
			locator: aiDocumentChunks.locator,
			score: keywordScoreExpr,
		})
		.from(aiDocumentChunks)
		.innerJoin(
			aiDocumentIndexes,
			eq(aiDocumentChunks.nodeId, aiDocumentIndexes.nodeId),
		)
		.innerJoin(driveNodes, eq(aiDocumentChunks.nodeId, driveNodes.id))
		.where(and(baseWhere, sql`${keywordScoreExpr} >= ${MIN_KEYWORD_SCORE}`))
		.orderBy(desc(keywordScoreExpr), asc(aiDocumentChunks.chunkIndex))
		.limit(limit);

	return rows
		.map((row) => ({
			...row,
			size: Number(row.size),
			score: Number(row.score),
		}))
		.filter(
			(row) => Number.isFinite(row.score) && row.score >= MIN_KEYWORD_SCORE,
		);
}

/**
 * 两级门控混合检索：
 * 1. 第一级在向量路（余弦相似度 >= 阈值）与关键词路（中文分词 + 展示名高权重 + 正文匹配）独立过滤；
 * 2. 第二级若两路均空则直接短路返回，否则仅对达标候选执行 RRF 融合排序取 Top K（绝不将余弦阈值套用于 RRF 分数）。
 */
export async function retrieveRelevantChunks(
	deps: AiRetrieverDeps,
	input: AiRetrieveInput,
): Promise<AiRetrieveResult> {
	const query = input.query.trim();
	if (!query) {
		return {
			hits: [],
			shortCircuited: true,
			vectorCandidateCount: 0,
			keywordCandidateCount: 0,
		};
	}

	const stored = await readAiConfigStored(deps.db);
	const resolved = resolveRetrievalConfig(stored, deps.encryptionKey);
	assertAiReadyForRetrieval(resolved);

	const embeddingModel = resolved.embedding.model.trim();
	const topK = input.topK ?? resolved.retrieval.topK;
	const minSimilarity = input.minSimilarity ?? resolved.retrieval.minSimilarity;
	const candidateLimit = Math.min(Math.max(topK * 4, 24), 100);
	const baseWhere = buildBaseConditions(input, embeddingModel);

	const hasChunks = await hasReadyChunksInScope(deps.db, baseWhere);
	if (!hasChunks) {
		return {
			hits: [],
			shortCircuited: true,
			vectorCandidateCount: 0,
			keywordCandidateCount: 0,
		};
	}

	const embedResponse = await deps.client.createEmbeddings({
		baseUrl: resolved.embedding.baseUrl,
		apiKey: resolved.embedding.apiKey,
		model: embeddingModel,
		input: query,
		dimensions: resolved.embedding.sendDimensions
			? AI_EMBEDDING_COLUMN_DIMENSIONS
			: undefined,
		timeoutMs: resolved.embedding.timeoutMs,
		signal: input.signal,
	});

	if (embedResponse.detectedDim !== AI_EMBEDDING_COLUMN_DIMENSIONS) {
		throw new AiError(
			AI_ERROR_CODES.AI_DIMENSION_MISMATCH,
			`向量化模型返回维度（${embedResponse.detectedDim}）与数据库向量列维度（${AI_EMBEDDING_COLUMN_DIMENSIONS}）不一致`,
		);
	}
	const queryVector = embedResponse.embeddings[0];
	if (!queryVector) {
		throw new AiError(
			AI_ERROR_CODES.AI_UPSTREAM_ERROR,
			"向量化模型未返回有效查询向量",
		);
	}

	const [vectorCandidates, keywordCandidates] = await Promise.all([
		queryVectorCandidates(
			deps.db,
			baseWhere,
			queryVector,
			minSimilarity,
			candidateLimit,
		),
		queryKeywordCandidates(deps.db, baseWhere, query, candidateLimit),
	]);

	if (vectorCandidates.length === 0 && keywordCandidates.length === 0) {
		return {
			hits: [],
			shortCircuited: true,
			vectorCandidateCount: 0,
			keywordCandidateCount: 0,
		};
	}

	const merged = new Map<
		string,
		{
			base: Omit<CandidateRow, "score">;
			rrfScore: number;
			vectorScore: number | null;
			keywordScore: number | null;
		}
	>();

	for (const [idx, item] of vectorCandidates.entries()) {
		const rankScore = 1 / (RRF_K + idx + 1);
		merged.set(item.chunkId, {
			base: {
				chunkId: item.chunkId,
				nodeId: item.nodeId,
				nodeName: item.nodeName,
				mimeType: item.mimeType,
				extension: item.extension,
				size: item.size,
				chunkIndex: item.chunkIndex,
				content: item.content,
				locator: item.locator,
			},
			rrfScore: rankScore,
			vectorScore: item.score,
			keywordScore: null,
		});
	}

	for (const [idx, item] of keywordCandidates.entries()) {
		const rankScore = 1 / (RRF_K + idx + 1);
		const existing = merged.get(item.chunkId);
		if (existing) {
			existing.rrfScore += rankScore;
			existing.keywordScore = item.score;
		} else {
			merged.set(item.chunkId, {
				base: {
					chunkId: item.chunkId,
					nodeId: item.nodeId,
					nodeName: item.nodeName,
					mimeType: item.mimeType,
					extension: item.extension,
					size: item.size,
					chunkIndex: item.chunkIndex,
					content: item.content,
					locator: item.locator,
				},
				rrfScore: rankScore,
				vectorScore: null,
				keywordScore: item.score,
			});
		}
	}

	const hits: AiRetrievalHit[] = [...merged.values()]
		.sort((a, b) => {
			if (b.rrfScore !== a.rrfScore) return b.rrfScore - a.rrfScore;
			const vecDiff = (b.vectorScore ?? 0) - (a.vectorScore ?? 0);
			if (vecDiff !== 0) return vecDiff;
			const kwDiff = (b.keywordScore ?? 0) - (a.keywordScore ?? 0);
			if (kwDiff !== 0) return kwDiff;
			if (a.base.nodeName !== b.base.nodeName) {
				return a.base.nodeName.localeCompare(b.base.nodeName);
			}
			return a.base.chunkIndex - b.base.chunkIndex;
		})
		.slice(0, topK)
		.map((entry) => ({
			...entry.base,
			score: entry.rrfScore,
			vectorScore: entry.vectorScore,
			keywordScore: entry.keywordScore,
		}));

	return {
		hits,
		shortCircuited: false,
		vectorCandidateCount: vectorCandidates.length,
		keywordCandidateCount: keywordCandidates.length,
	};
}
