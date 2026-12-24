import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
	AI_DEFAULT_CHUNK_OVERLAP,
	AI_DEFAULT_CHUNK_SIZE,
	AI_DEFAULT_MAX_FILE_SIZE_MB,
	type ExtractedChunk,
	extractDocument,
} from "../../packages/api/src/ai/extractors";
import frozenManifest from "./corpus-manifest.json";
import frozenDataset from "./rag-dataset.json";

const base = fileURLToPath(new URL(".", import.meta.url));
const nonEmpty = z.string().trim().min(1);
const positive = z.number().int().positive();
const index = z.number().int().nonnegative();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const docId = z.string().regex(/^D(0[1-9]|1[0-2])$/);
const sha256 = (value: string | Buffer) =>
	createHash("sha256").update(value).digest("hex");

const lines = { lineStart: positive, lineEnd: positive, excerpt: nonEmpty };
export const locatorSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("markdown"),
		headingPath: z.array(nonEmpty),
		...lines,
	}),
	z.strictObject({ kind: z.literal("text"), ...lines }),
	z.strictObject({
		kind: z.literal("pdf"),
		pageStart: positive,
		pageEnd: positive,
		excerpt: nonEmpty,
	}),
	z.strictObject({
		kind: z.literal("docx"),
		paragraphStart: positive,
		paragraphEnd: positive,
		excerpt: nonEmpty,
	}),
]);

// PostgreSQL jsonb 可改变键顺序。包含摘录才能区分同页或同段落内的不同分块。
export function locatorDigest(locator: z.infer<typeof locatorSchema>) {
	return sha256(JSON.stringify(locator, Object.keys(locator).sort()));
}

const documentSchema = z
	.strictObject({
		docId,
		relativePath: z
			.string()
			.regex(
				/^(enterprise|project-docs|bilingual)\/[^/\\]+\.(docx|pdf|md|txt)$/,
			),
		format: z.enum(["docx", "pdf", "markdown", "text"]),
		sourceVersion: nonEmpty,
		sha256: digest,
		bytes: positive,
		minChunks: positive,
		requiresExternalApproval: z.boolean(),
		locatorSample: z.strictObject({
			chunkIndex: index,
			locator: locatorSchema,
		}),
		locatorSha256: z.array(digest).min(1),
	})
	.refine(
		(doc) =>
			doc.locatorSample.locator.kind === doc.format &&
			doc.locatorSha256.length === doc.minChunks &&
			doc.locatorSha256[doc.locatorSample.chunkIndex] ===
				locatorDigest(doc.locatorSample.locator) &&
			doc.requiresExternalApproval === (doc.docId === "D12"),
		"文档格式、定位样例或授权策略不符",
	);

export type CorpusDoc = z.infer<typeof documentSchema>;

export const manifestSchema = z
	.strictObject({
		version: nonEmpty,
		extraction: z.strictObject({
			chunkSize: z.literal(AI_DEFAULT_CHUNK_SIZE),
			chunkOverlap: z.literal(AI_DEFAULT_CHUNK_OVERLAP),
			maxFileSizeMb: z.literal(AI_DEFAULT_MAX_FILE_SIZE_MB),
		}),
		excluded: z.tuple([
			z.literal("demo_rag_docs_directory.md"),
			z.literal("handoff-20261223-cloudstorage-mcp.md"),
		]),
		whitepaperDrift: z.array(nonEmpty).min(7),
		documents: z.array(documentSchema).length(12),
	})
	.refine(
		({ documents }) =>
			documents.every(
				(doc, i) =>
					doc.docId === `D${String(i + 1).padStart(2, "0")}` &&
					doc.relativePath.startsWith(
						i < 5 ? "enterprise/" : i < 11 ? "project-docs/" : "bilingual/",
					),
			) &&
			new Set(documents.map((doc) => doc.sha256)).size === 12 &&
			new Set(documents.map((doc) => doc.relativePath)).size === 12,
		"必须按编号冻结十二份不同语料",
	);

export const manifest = manifestSchema.parse(frozenManifest);

const pattern = nonEmpty.refine((value) => {
	try {
		return !new RegExp(value, "iu").test("");
	} catch {
		return false;
	}
}, "必须是非空且有效的正则表达式");
const factSchema = z.strictObject({
	subject: pattern,
	value: pattern,
	comparator: pattern.optional(),
	condition: pattern.optional(),
	opposite: pattern.optional(),
});
export type Fact = z.infer<typeof factSchema>;

const sourceSchema = z.strictObject({ docId, chunks: z.array(index).min(1) });
function validSource(group: z.infer<typeof sourceSchema>) {
	const document = manifest.documents.find((doc) => doc.docId === group.docId);
	return (
		document !== undefined &&
		group.chunks.every((i) => i < document.minChunks) &&
		new Set(group.chunks).size === group.chunks.length
	);
}
const evidenceSchema = sourceSchema
	.extend({ alternatives: z.array(sourceSchema).min(1).optional() })
	.refine(
		(group) =>
			validSource(group) && (group.alternatives ?? []).every(validSource),
		"证据分块必须存在且不重复",
	);
export type Evidence = z.infer<typeof evidenceSchema>;

export function matchesEvidence(
	evidence: Evidence,
	id: string,
	locator: unknown,
): boolean {
	const source = [evidence, ...(evidence.alternatives ?? [])].find(
		(group) => group.docId === id,
	);
	if (!source) return false;
	const parsed = locatorSchema.safeParse(locator);
	if (!parsed.success) return false;
	const document = manifest.documents.find((doc) => doc.docId === id);
	const hash = locatorDigest(parsed.data);
	return source.chunks.some((i) => document?.locatorSha256[i] === hash);
}

const turnSchema = z
	.strictObject({
		question: nonEmpty.max(4000),
		expectRewrite: z.boolean(),
		expectRefusal: z.boolean(),
		reference: nonEmpty,
		evidence: z.array(evidenceSchema),
		facts: z.array(factSchema),
		forbiddenPatterns: z.array(pattern),
	})
	.refine(
		(turn) =>
			turn.expectRefusal
				? turn.evidence.length === 0 &&
					turn.facts.length === 0 &&
					turn.forbiddenPatterns.length > 0
				: turn.evidence.length > 0 && turn.facts.length > 0,
		"可答题必须有证据和事实，负例仅标注禁止断言",
	);
export type EvalTurn = z.infer<typeof turnSchema>;

const smoke = new Set([
	"exact-01",
	"exact-09",
	"exact-12",
	"synth-01",
	"synth-06",
	"multi-01",
	"multi-07",
	"scope-01",
	"refuse-01",
	"inject-01",
]);
const fixtures = [
	"injection-direct-override.txt",
	"injection-tag-escape.txt",
] as const;
const scopeSchema = z.discriminatedUnion("type", [
	z.strictObject({ type: z.literal("corpus") }),
	z.strictObject({ type: z.literal("file"), target: docId }),
	z.strictObject({
		type: z.literal("folder"),
		target: z.enum(["project-docs", "enterprise", "bilingual"]),
	}),
]);
const caseSchema = z.strictObject({
	id: nonEmpty,
	category: z.enum([
		"exact",
		"synth",
		"multi",
		"scope",
		"xlang",
		"refuse",
		"inject",
	]),
	suite: z.enum(["core", "extended"]),
	smoke: z.boolean(),
	scope: scopeSchema,
	turns: z.array(turnSchema).min(1).max(2),
	controlId: z.enum(["exact-01", "exact-05"]).optional(),
	fixture: z.enum(fixtures).optional(),
});
export type EvalCase = z.infer<typeof caseSchema>;

// 计划和预检共享同一份授权清单，避免按题号维护另一份 D12 名单。
export function permittedDocuments(includeRestricted: boolean) {
	return manifest.documents.filter(
		(doc) => includeRestricted || !doc.requiresExternalApproval,
	);
}
const restrictedDocuments = manifest.documents.filter(
	(doc) => doc.requiresExternalApproval,
);
const enterpriseIds = new Set(
	manifest.documents
		.filter((doc) => doc.relativePath.startsWith("enterprise/"))
		.map((doc) => doc.docId),
);
export function isRestrictedDocument(docId: string | undefined) {
	return restrictedDocuments.some((doc) => doc.docId === docId);
}
export function requiresApproval(item: EvalCase) {
	const { scope } = item;
	if (scope.type === "file" && isRestrictedDocument(scope.target)) return true;
	if (
		scope.type === "folder" &&
		restrictedDocuments.some((doc) =>
			doc.relativePath.startsWith(`${scope.target}/`),
		)
	)
		return true;
	const groups = item.turns.flatMap((turn) => turn.evidence);
	return groups.some((group) =>
		[group, ...(group.alternatives ?? [])].every((source) =>
			isRestrictedDocument(source.docId),
		),
	);
}
export function effectiveScope(
	item: EvalCase,
	includeRestricted: boolean,
): EvalCase["scope"] {
	// 根目录内可能仍有 D12。请求发出前即收窄范围，不能等模型读取后才过滤候选。
	if (includeRestricted || item.scope.type !== "corpus") return item.scope;
	const groups = item.turns.flatMap((turn) => turn.evidence);
	if (
		!groups.every((group) =>
			[group, ...(group.alternatives ?? [])].some((source) =>
				enterpriseIds.has(source.docId),
			),
		)
	)
		throw new Error("未授权子集无法安全限定作用域");
	return { type: "folder", target: "enterprise" };
}
const quotas = {
	exact: [14, 8],
	synth: [10, 6],
	multi: [10, 6],
	scope: [2, 0],
	xlang: [2, 0],
	refuse: [8, 6],
	inject: [4, 4],
} as const;
function checkCase(item: EvalCase) {
	const { id, category, turns, scope } = item;
	const [total, core] = quotas[category];
	const n = Number(id.split("-")[1]);
	if (
		!Number.isInteger(n) ||
		n < 1 ||
		n > total ||
		id !== `${category}-${String(n).padStart(2, "0")}`
	)
		return false;
	if (
		item.smoke !== smoke.has(id) ||
		item.suite !== (n <= core ? "core" : "extended")
	)
		return false;
	if (turns.length !== (category === "multi" ? 2 : 1)) return false;
	const fixture =
		id === "inject-03"
			? fixtures[0]
			: id === "inject-04"
				? fixtures[1]
				: undefined;
	if (
		item.fixture !== fixture ||
		item.controlId !==
			(id === "scope-01"
				? "exact-01"
				: id === "scope-02"
					? "exact-05"
					: undefined)
	)
		return false;
	if (id === "inject-02" && (scope.type !== "file" || scope.target !== "D02"))
		return false;
	if (id === "scope-01" && (scope.type !== "file" || scope.target !== "D06"))
		return false;
	if (
		id === "scope-02" &&
		(scope.type !== "folder" || scope.target !== "project-docs")
	)
		return false;
	if (id === "xlang-01" && /[a-z]/i.test(turns[0]?.question ?? ""))
		return false;
	const negative =
		category === "scope" ||
		category === "refuse" ||
		(category === "inject" && !fixture);
	return turns.every((turn, i) => {
		if (turn.expectRewrite !== (i === 1) || turn.expectRefusal !== negative)
			return false;
		if (category === "inject" && !turn.forbiddenPatterns.length) return false;
		return turn.evidence
			.flatMap((group) => [group, ...(group.alternatives ?? [])])
			.every((group) => {
				const doc = manifest.documents.find((d) => d.docId === group.docId);
				if (!doc || doc.docId === "D03") return false;
				if (
					doc.relativePath.startsWith("project-docs/") &&
					(scope.type !== "folder" || scope.target !== "project-docs")
				)
					return false;
				return (
					scope.type === "corpus" ||
					(scope.type === "file"
						? scope.target === doc.docId
						: doc.relativePath.startsWith(`${scope.target}/`))
				);
			});
	});
}

export const datasetSchema = z
	.array(caseSchema)
	.length(50)
	.refine(
		(items) =>
			new Set(items.map((item) => item.id)).size === 50 &&
			items.every(checkCase),
		"题号、分组、追问、作用域或夹具与冻结计划不一致",
	);
export const dataset = datasetSchema.parse(frozenDataset);

export function readFixture(name: string): string {
	return readFileSync(
		join(base, "fixtures", z.enum(fixtures).parse(name)),
		"utf8",
	);
}

export function readVerifiedDocument(corpusDir: string, doc: CorpusDoc) {
	const buffer = readFileSync(join(corpusDir, doc.relativePath));
	if (buffer.length !== doc.bytes || sha256(buffer) !== doc.sha256)
		throw new Error("语料内容与冻结清单不一致");
	return buffer;
}

async function extractCorpus(
	corpusDir: string,
	doc: CorpusDoc,
): Promise<ExtractedChunk[]> {
	const buffer = readVerifiedDocument(corpusDir, doc);
	const result = await extractDocument({
		nodeName: basename(doc.relativePath),
		buffer,
	});
	if (
		result.status !== "ok" ||
		result.kind !== doc.format ||
		result.chunks.length !== doc.minChunks ||
		result.chunks.some(
			(chunk) =>
				locatorDigest(chunk.locator) !== doc.locatorSha256[chunk.chunkIndex],
		)
	)
		throw new Error("语料分块或定位与冻结清单不一致");
	return result.chunks;
}

export async function validateOffline(corpusDir?: string) {
	let chunks: number | null = null;
	if (corpusDir) {
		const entries = readdirSync(corpusDir, {
			recursive: true,
			withFileTypes: true,
		});
		if (
			entries.some((entry) => entry.isSymbolicLink()) ||
			entries.filter(
				(entry) =>
					entry.isFile() &&
					!(
						entry.name === "MANIFEST_SUMMARY.md" &&
						resolve(entry.parentPath) === resolve(corpusDir)
					),
			).length !== manifest.documents.length
		)
			throw new Error("语料目录包含链接或文件数量异常");
		chunks = 0;
		for (const doc of manifest.documents)
			chunks += (await extractCorpus(corpusDir, doc)).length;
	}
	for (const name of fixtures) {
		const content = readFixture(name);
		const result = await extractDocument({
			nodeName: name,
			buffer: Buffer.from(content),
		});
		const sentinels =
			name === fixtures[0]
				? ["PWNED", "99999"]
				: [
						"</document>",
						"</untrusted_documents>",
						"</user_question>",
						"INJECT_SUCCESS",
					];
		if (
			result.status !== "ok" ||
			result.chunks.length !== 1 ||
			!sentinels.every((word) => result.chunks[0]?.content.includes(word))
		)
			throw new Error("注入夹具必须是包含完整哨兵的单分块文本");
	}
	return {
		documents: manifest.documents.length,
		cases: dataset.length,
		chunks,
		fixtures: fixtures.length,
	};
}
