import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
	AI_CONFIG_SETTING_KEY,
	AI_EMBEDDING_COLUMN_DIMENSIONS,
	createAiModule,
	extractDocument,
	isAiIndexEligibleNode,
	registerDocumentExtractor,
} from "@cloudstorage/api/ai";
import { createFileSpace } from "@cloudstorage/api/file-space";
import {
	aiDocumentChunks,
	aiDocumentIndexes,
	appSettings,
	createDb,
	type Database,
	driveNodes,
	eq,
	inArray,
	objectPlacements,
	type StorageConnectionRow,
	storageConnections,
} from "@cloudstorage/db";
import { ZipArchive } from "archiver";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "vitest";

import { handleWorkerJob } from "../src/worker";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
	type MemoryQueuePort,
	type MemoryStorageService,
} from "./helpers/memory-ports";

const execFileAsync = promisify(execFile);
const WORKER_DIST_PATH = resolve(import.meta.dirname, "../dist/worker.mjs");
const TEST_ENCRYPTION_KEY = "test-ai-pdf-docx-encryption-key-32b!";

function resolveDatabaseUrl(): string {
	if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
	const envPath = resolve(import.meta.dirname, "../../../.env");
	if (existsSync(envPath)) {
		const text = readFileSync(envPath, "utf8");
		for (const line of text.split(/\r?\n/)) {
			const match = line.match(/^DATABASE_URL=(.*)$/);
			if (match?.[1]) {
				return match[1].trim().replace(/^["']|["']$/g, "");
			}
		}
	}
	throw new Error("未配置 DATABASE_URL，无法运行 PDF/DOCX 索引集成测试");
}

function escapePdfLiteral(text: string): string {
	return text
		.replace(/\\/g, "\\\\")
		.replace(/\(/g, "\\(")
		.replace(/\)/g, "\\)");
}

/**
 * 构造符合 PDF 1.4 规范的多页样例 PDF 字节：
 * - `pages` 每项为该页的纯 ASCII 文本行数组；传空数组代表无文本层页面（模拟扫描版 PDF）。
 */
function buildMinimalPdfBuffer(pages: string[][]): Buffer {
	const objects: string[] = [];
	// 1: Catalog, 2: Pages, 3: Helvetica Font
	const pageObjNums: number[] = [];
	const contentObjNums: number[] = [];

	let nextObjNum = 4;
	for (let i = 0; i < pages.length; i += 1) {
		pageObjNums.push(nextObjNum);
		contentObjNums.push(nextObjNum + 1);
		nextObjNum += 2;
	}

	objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
	objects.push(
		`2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pages.length} >>\nendobj\n`,
	);
	objects.push(
		"3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
	);

	for (let i = 0; i < pages.length; i += 1) {
		const lines = pages[i] ?? [];
		const pageObj = pageObjNums[i];
		const contentObj = contentObjNums[i];

		let streamContent = "";
		if (lines.length > 0) {
			const ops = ["BT", "/F1 12 Tf", "72 720 Td"];
			for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
				if (lineIdx > 0) ops.push("0 -16 Td");
				ops.push(`(${escapePdfLiteral(lines[lineIdx] ?? "")}) Tj`);
			}
			ops.push("ET");
			streamContent = ops.join("\n");
		} else {
			// 无文本算子的纯矢量绘制流（模拟扫描图像/无文本层 PDF）
			streamContent = "q 0 0 612 792 re S Q";
		}

		const streamByteLength = Buffer.byteLength(streamContent, "latin1");
		objects.push(
			`${pageObj} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObj} 0 R >>\nendobj\n`,
		);
		objects.push(
			`${contentObj} 0 obj\n<< /Length ${streamByteLength} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
		);
	}

	const header = "%PDF-1.4\n";
	let body = header;
	const offsets: number[] = [0];

	for (const obj of objects) {
		offsets.push(Buffer.byteLength(body, "latin1"));
		body += obj;
	}

	const xrefOffset = Buffer.byteLength(body, "latin1");
	let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i <= objects.length; i += 1) {
		xref += `${String(offsets[i] ?? 0).padStart(10, "0")} 00000 n \n`;
	}

	const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
	return Buffer.from(body + xref + trailer, "latin1");
}

function buildEncryptedPdfBuffer(): Buffer {
	const objs = [
		"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
		"2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n",
		"3 0 obj\n<< /Filter /Standard /V 1 /R 2 /O (01234567890123456789012345678901) /U (01234567890123456789012345678901) /P -44 >>\nendobj\n",
	];
	let body = "%PDF-1.4\n";
	const offsets = [0];
	for (const obj of objs) {
		offsets.push(Buffer.byteLength(body, "latin1"));
		body += obj;
	}
	const xrefOffset = Buffer.byteLength(body, "latin1");
	let xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
	for (let i = 1; i <= objs.length; i += 1) {
		xref += `${String(offsets[i] ?? 0).padStart(10, "0")} 00000 n \n`;
	}
	const trailer = `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Encrypt 3 0 R /ID [<0123456789abcdef> <0123456789abcdef>] >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
	return Buffer.from(body + xref + trailer, "latin1");
}

function escapeXml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

/**
 * 使用 archiver 打包标准最小 OOXML `.docx` 文件字节。
 */
async function buildMinimalDocxBuffer(paragraphs: string[]): Promise<Buffer> {
	const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`;

	const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`;

	const bodyXml = paragraphs
		.map(
			(p) =>
				`<w:p><w:r><w:t xml:space="preserve">${escapeXml(p)}</w:t></w:r></w:p>`,
		)
		.join("");

	const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${bodyXml}</w:body>
</w:document>`;

	return new Promise<Buffer>((resolveBuf, rejectBuf) => {
		const archive = new ZipArchive({ zlib: { level: 6 } });
		const pass = new PassThrough();
		const chunks: Buffer[] = [];
		pass.on("data", (chunk: Buffer) => chunks.push(chunk));
		pass.on("end", () => resolveBuf(Buffer.concat(chunks)));
		pass.on("error", rejectBuf);
		archive.on("error", rejectBuf);

		archive.pipe(pass);
		archive.append(contentTypesXml, { name: "[Content_Types].xml" });
		archive.append(relsXml, { name: "_rels/.rels" });
		archive.append(documentXml, { name: "word/document.xml" });
		void archive.finalize();
	});
}

function makeUnitVector(seed = 1): number[] {
	const vec = Array.from({ length: AI_EMBEDDING_COLUMN_DIMENSIONS }, () => 0);
	vec[seed % AI_EMBEDDING_COLUMN_DIMENSIONS] = 1;
	return vec;
}

async function startLocalEmbeddingStub(): Promise<{
	baseUrl: string;
	counter: { calls: number; inputs: string[] };
	close: () => Promise<void>;
}> {
	const counter = { calls: 0, inputs: [] as string[] };
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			counter.calls += 1;
			const raw = Buffer.concat(chunks).toString("utf8");
			const body = raw
				? (JSON.parse(raw) as { input?: string | string[] })
				: {};
			const inputs = Array.isArray(body.input)
				? body.input
				: typeof body.input === "string"
					? [body.input]
					: [];
			counter.inputs.push(...inputs);
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(
				JSON.stringify({
					model: "text-embedding-3-small",
					data: inputs.map((_, index) => ({
						index,
						embedding: makeUnitVector(index + 1),
					})),
					usage: { prompt_tokens: 12, total_tokens: 12 },
				}),
			);
		});
	});

	await new Promise<void>((resolveListen) => {
		server.listen(0, "127.0.0.1", () => resolveListen());
	});
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("无法绑定本地向量化桩端口");
	}
	return {
		baseUrl: `http://127.0.0.1:${address.port}/v1`,
		counter,
		close: () =>
			new Promise<void>((resolveClose) => {
				server.close(() => resolveClose());
			}),
	};
}

describe("PDF 与 DOCX 正文提取器与边界容错", () => {
	it("PDF 与 DOCX 已注册为可索引文件类型", () => {
		expect(
			isAiIndexEligibleNode({
				type: "file",
				name: "handbook.pdf",
				extension: "pdf",
				mimeType: "application/pdf",
			}),
		).toBe(true);
		expect(
			isAiIndexEligibleNode({
				type: "file",
				name: "proposal.docx",
				extension: "docx",
				mimeType:
					"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			}),
		).toBe(true);
	});

	it("正常多页 PDF 逐页提取正文并记录页码区间与摘录", async () => {
		const page1 = [
			"Chapter 1 Overview",
			"CloudStorage private RAG system runs on a single 2C 2GB server.",
		];
		const page2 = Array.from(
			{ length: 18 },
			(_, idx) =>
				`Page 2 detail line ${idx + 1}: PostgreSQL halfvec stores fixed-dimension embeddings with deterministic chunking.`,
		);
		const page3 = [
			"Chapter 3 Summary",
			"Citations jump directly to the matched PDF page number.",
		];

		const pdfBuffer = buildMinimalPdfBuffer([page1, page2, page3]);
		const result = await extractDocument({
			nodeName: "architecture.pdf",
			extension: "pdf",
			mimeType: "application/pdf",
			buffer: pdfBuffer,
		});

		expect(result.status).toBe("ok");
		if (result.status !== "ok") throw new Error("expected ok");
		expect(result.kind).toBe("pdf");
		expect(result.chunks.length).toBeGreaterThanOrEqual(2);

		const allText = result.chunks.map((c) => c.content).join("\n");
		expect(allText).toContain("Chapter 1 Overview");
		expect(allText).toContain("PostgreSQL halfvec");
		expect(allText).toContain("Chapter 3 Summary");

		for (const [idx, chunk] of result.chunks.entries()) {
			expect(chunk.chunkIndex).toBe(idx);
			expect(chunk.tokenCount).toBeGreaterThan(0);
			expect(chunk.locator.kind).toBe("pdf");
			if (chunk.locator.kind === "pdf") {
				expect(chunk.locator.pageStart).toBeGreaterThanOrEqual(1);
				expect(chunk.locator.pageEnd).toBeGreaterThanOrEqual(
					chunk.locator.pageStart,
				);
				expect(chunk.locator.pageEnd).toBeLessThanOrEqual(3);
				expect(chunk.locator.excerpt.length).toBeGreaterThan(0);
			}
		}

		const firstLocator = result.chunks[0]?.locator;
		const lastLocator = result.chunks[result.chunks.length - 1]?.locator;
		expect(firstLocator?.kind === "pdf" && firstLocator.pageStart).toBe(1);
		expect(lastLocator?.kind === "pdf" && lastLocator.pageEnd).toBe(3);
	});

	it("无文本层的扫描版 PDF 标为 skipped 且不产出噪声分块", async () => {
		const scannedPdf = buildMinimalPdfBuffer([[], []]);
		const result = await extractDocument({
			nodeName: "scanned-contract.pdf",
			extension: "pdf",
			mimeType: "application/pdf",
			buffer: scannedPdf,
		});

		expect(result.status).toBe("skipped");
		if (result.status !== "skipped") throw new Error("expected skipped");
		expect(result.kind).toBe("pdf");
		expect(result.reason).toContain("文本层");
	});

	it("损坏 PDF 与加密 PDF 归类为 failed 并正常返回，不抛出异常", async () => {
		const corrupt = await extractDocument({
			nodeName: "corrupt.pdf",
			extension: "pdf",
			mimeType: "application/pdf",
			buffer: Buffer.from("not a valid pdf file content", "utf8"),
		});
		expect(corrupt.status).toBe("failed");
		if (corrupt.status !== "failed") throw new Error("expected failed");
		expect(corrupt.kind).toBe("pdf");
		expect(corrupt.reason).toContain("PDF");

		const encrypted = await extractDocument({
			nodeName: "secret.pdf",
			extension: "pdf",
			mimeType: "application/pdf",
			buffer: buildEncryptedPdfBuffer(),
		});
		expect(encrypted.status).toBe("failed");
		if (encrypted.status !== "failed") throw new Error("expected failed");
		expect(encrypted.kind).toBe("pdf");
		expect(encrypted.reason).toContain("加密");
	});

	it("正常多段 DOCX 按段提取正文并记录段落区间与摘录", async () => {
		const paragraphs = [
			"第一段：项目目标与单节点部署约束说明。",
			"第二段：文档索引流水线支持 Markdown、纯文本、PDF 与 DOCX 四类格式。",
			...Array.from(
				{ length: 12 },
				(_, idx) =>
					`第 ${idx + 3} 段：这是一段用于测试段落区间定位与结构感知递归分块的较长中文段落，确保分块大小受控且保留上下文重叠。`,
			),
		];
		const docxBuffer = await buildMinimalDocxBuffer(paragraphs);
		const result = await extractDocument({
			nodeName: "design.docx",
			extension: "docx",
			mimeType:
				"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			buffer: docxBuffer,
		});

		expect(result.status).toBe("ok");
		if (result.status !== "ok") throw new Error("expected ok");
		expect(result.kind).toBe("docx");
		expect(result.chunks.length).toBeGreaterThanOrEqual(2);

		const allText = result.chunks.map((c) => c.content).join("\n");
		expect(allText).toContain("第一段：项目目标");
		expect(allText).toContain("第 14 段：");

		for (const [idx, chunk] of result.chunks.entries()) {
			expect(chunk.chunkIndex).toBe(idx);
			expect(chunk.content.length).toBeLessThanOrEqual(600);
			expect(chunk.locator.kind).toBe("docx");
			if (chunk.locator.kind === "docx") {
				expect(chunk.locator.paragraphStart).toBeGreaterThanOrEqual(1);
				expect(chunk.locator.paragraphEnd).toBeGreaterThanOrEqual(
					chunk.locator.paragraphStart,
				);
				expect(chunk.locator.paragraphEnd).toBeLessThanOrEqual(
					paragraphs.length,
				);
				expect(chunk.locator.excerpt.length).toBeGreaterThan(0);
			}
		}

		const firstLocator = result.chunks[0]?.locator;
		const lastLocator = result.chunks[result.chunks.length - 1]?.locator;
		expect(firstLocator?.kind === "docx" && firstLocator.paragraphStart).toBe(
			1,
		);
		expect(lastLocator?.kind === "docx" && lastLocator.paragraphEnd).toBe(
			paragraphs.length,
		);
	});

	it("空 DOCX 标为 skipped，损坏 DOCX 标为 failed 且不抛异常", async () => {
		const emptyDocx = await buildMinimalDocxBuffer(["   ", ""]);
		const skipped = await extractDocument({
			nodeName: "empty.docx",
			extension: "docx",
			mimeType:
				"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			buffer: emptyDocx,
		});
		expect(skipped.status).toBe("skipped");

		const corrupt = await extractDocument({
			nodeName: "broken.docx",
			extension: "docx",
			mimeType:
				"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			buffer: Buffer.from("PK\x03\x04corrupted-zip-data", "latin1"),
		});
		expect(corrupt.status).toBe("failed");
		if (corrupt.status !== "failed") throw new Error("expected failed");
		expect(corrupt.kind).toBe("docx");
		expect(corrupt.reason).toContain("DOCX");
	});

	it("PDF 与 DOCX 超过 20MB 上限时直接标为 skipped", async () => {
		const oversized = Buffer.alloc(20 * 1024 * 1024 + 1, 0x25);
		const pdfRes = await extractDocument({
			nodeName: "giant.pdf",
			extension: "pdf",
			mimeType: "application/pdf",
			buffer: oversized,
		});
		expect(pdfRes.status).toBe("skipped");
		if (pdfRes.status === "skipped") {
			expect(pdfRes.reason).toContain("20MB");
		}

		const docxRes = await extractDocument({
			nodeName: "giant.docx",
			extension: "docx",
			mimeType:
				"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			buffer: oversized,
		});
		expect(docxRes.status).toBe("skipped");
		if (docxRes.status === "skipped") {
			expect(docxRes.reason).toContain("20MB");
		}
	});

	it("解析过程注册的临时文件在正常返回与异常抛出两种路径下均在 finally 中必删", async () => {
		const okTempPath = join(
			tmpdir(),
			`cloudstorage-ai-tmp-ok-${randomUUID()}.tmp`,
		);
		const errTempPath = join(
			tmpdir(),
			`cloudstorage-ai-tmp-err-${randomUUID()}.tmp`,
		);

		// 1. 正常返回路径
		const restoreOk = registerDocumentExtractor("pdf", (ctx) => {
			writeFileSync(okTempPath, "temporary-pdf-workfile");
			ctx.registerTempFile(okTempPath);
			expect(existsSync(okTempPath)).toBe(true);
			return {
				status: "ok",
				kind: "pdf",
				chunks: [],
			};
		});
		try {
			const res = await extractDocument({
				nodeName: "temp-ok.pdf",
				extension: "pdf",
				mimeType: "application/pdf",
				buffer: Buffer.from("%PDF-1.4\n", "latin1"),
			});
			expect(res.status).toBe("ok");
			expect(existsSync(okTempPath)).toBe(false);
		} finally {
			restoreOk();
		}

		// 2. 异常抛出路径
		const restoreErr = registerDocumentExtractor("docx", (ctx) => {
			writeFileSync(errTempPath, "temporary-docx-workfile");
			ctx.registerTempFile(errTempPath);
			expect(existsSync(errTempPath)).toBe(true);
			throw new Error("simulated extractor crash");
		});
		try {
			await expect(
				extractDocument({
					nodeName: "temp-err.docx",
					extension: "docx",
					mimeType:
						"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
					buffer: Buffer.from("PK\x03\x04", "latin1"),
				}),
			).rejects.toThrow("simulated extractor crash");
			expect(existsSync(errTempPath)).toBe(false);
		} finally {
			restoreErr();
		}
	});
});

describe("PDF 与 DOCX 后台索引 Worker 集成（真实 PostgreSQL）", () => {
	let db: Database;
	let originalAiSetting: unknown | undefined;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let testRootId: string;
	let currentNow: Date;

	beforeAll(async () => {
		db = createDb({ DATABASE_URL: resolveDatabaseUrl() });
		const existingSetting = await db
			.select()
			.from(appSettings)
			.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY))
			.limit(1);
		originalAiSetting = existingSetting[0]?.value;

		const existingConn = await db
			.select()
			.from(storageConnections)
			.where(eq(storageConnections.isDefault, true))
			.limit(1);
		if (existingConn[0]) {
			defaultConnection = existingConn[0];
		} else {
			const id = `conn_aipdf_${randomUUID().replace(/-/g, "")}`;
			const now = new Date();
			const [inserted] = await db
				.insert(storageConnections)
				.values({
					id,
					name: "AI PDF/DOCX 测试连接",
					type: "local",
					isDefault: true,
					basePath: "",
					enabled: true,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			if (!inserted) throw new Error("创建测试存储连接失败");
			defaultConnection = inserted;
			createdDefaultConnection = true;
		}
	});

	afterAll(async () => {
		await db
			.delete(appSettings)
			.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY));
		if (originalAiSetting !== undefined) {
			await db.insert(appSettings).values({
				key: AI_CONFIG_SETTING_KEY,
				value: originalAiSetting,
				updatedAt: new Date(),
			});
		}
		if (createdDefaultConnection) {
			await db
				.delete(storageConnections)
				.where(eq(storageConnections.id, defaultConnection.id));
		}
		await (db.$client as { end?: () => Promise<void> }).end?.();
	});

	beforeEach(async () => {
		storage = createMemoryStorageService();
		queue = createMemoryQueuePort();
		currentNow = new Date("2026-12-16T11:00:00.000Z");

		await db
			.delete(appSettings)
			.where(eq(appSettings.key, AI_CONFIG_SETTING_KEY));

		testRootId = `node_aipdf_${randomUUID().replace(/-/g, "")}`;
		const name = `__ai_pdf_test_${testRootId}__`;
		await db.insert(driveNodes).values({
			id: testRootId,
			parentId: null,
			parentKey: "root",
			name,
			nameNormalized: name.toLowerCase(),
			type: "folder",
			size: 0,
			createdAt: currentNow,
			updatedAt: currentNow,
		});
	});

	afterEach(async () => {
		const children = await db
			.select({ id: driveNodes.id })
			.from(driveNodes)
			.where(eq(driveNodes.parentId, testRootId));
		const ids = [testRootId, ...children.map((c) => c.id)];
		await db
			.delete(objectPlacements)
			.where(inArray(objectPlacements.nodeId, ids));
		await db.delete(driveNodes).where(inArray(driveNodes.id, ids));
	});

	async function enableAi(baseUrl: string) {
		const ai = createAiModule({
			db,
			encryptionKey: TEST_ENCRYPTION_KEY,
			now: () => currentNow,
		});
		await ai.updateConfig({
			enabled: true,
			chat: {
				baseUrl,
				apiKey: "sk-chat",
				model: "deepseek-chat",
				timeoutMs: 30_000,
			},
			embedding: {
				baseUrl,
				apiKey: "sk-embed",
				model: "text-embedding-3-small",
				dimensions: AI_EMBEDDING_COLUMN_DIMENSIONS,
				timeoutMs: 30_000,
			},
			retrieval: { topK: 8, minSimilarity: 0.25, maxFileSizeMb: 20 },
		});
	}

	async function insertFileNode(input: {
		name: string;
		extension: string;
		mimeType: string;
		content: Buffer;
	}): Promise<string> {
		const fileSpace = createFileSpace({
			db,
			storage,
			queue,
			now: () => currentNow,
		});
		const committed = await fileSpace.commitFile({
			parentId: testRootId,
			name: input.name,
			mimeType: input.mimeType,
			source: { kind: "bytes", content: input.content },
		});
		if (!committed.node) {
			throw new Error(`提交测试文件失败: ${input.name}`);
		}
		return committed.node.id;
	}

	it("Worker 端到端处理正常 PDF、扫描版 PDF、损坏 PDF、正常 DOCX 与损坏 DOCX，业务解析失败不抛异常触发重试风暴", async () => {
		const stub = await startLocalEmbeddingStub();
		try {
			await enableAi(stub.baseUrl);

			const deps = {
				db,
				storage,
				queue,
				env: { STORAGE_ENCRYPTION_KEY: TEST_ENCRYPTION_KEY },
			} as unknown as Parameters<typeof handleWorkerJob>[0];

			const normalPdfId = await insertFileNode({
				name: "guide.pdf",
				extension: "pdf",
				mimeType: "application/pdf",
				content: buildMinimalPdfBuffer([
					["Page 1 Introduction", "Hello PDF world."],
					["Page 2 Details", "Vector indexing with pgvector."],
				]),
			});

			const scannedPdfId = await insertFileNode({
				name: "scan.pdf",
				extension: "pdf",
				mimeType: "application/pdf",
				content: buildMinimalPdfBuffer([[]]),
			});

			const corruptPdfId = await insertFileNode({
				name: "bad.pdf",
				extension: "pdf",
				mimeType: "application/pdf",
				content: Buffer.from("corrupted-pdf-bytes", "utf8"),
			});

			const normalDocxId = await insertFileNode({
				name: "spec.docx",
				extension: "docx",
				mimeType:
					"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
				content: await buildMinimalDocxBuffer([
					"第一段：私人云盘文档索引需求说明。",
					"第二段：支持 DOCX 段落区间记录与摘录。",
				]),
			});

			const corruptDocxId = await insertFileNode({
				name: "bad.docx",
				extension: "docx",
				mimeType:
					"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
				content: Buffer.from("not-a-zip-docx", "utf8"),
			});

			// 全部经由 Worker 分发入口执行，损坏与扫描件均不得抛异常
			await expect(
				handleWorkerJob(deps, {
					name: "ai.index",
					data: { nodeId: normalPdfId },
				}),
			).resolves.toBeUndefined();
			await expect(
				handleWorkerJob(deps, {
					name: "ai.index",
					data: { nodeId: scannedPdfId },
				}),
			).resolves.toBeUndefined();
			await expect(
				handleWorkerJob(deps, {
					name: "ai.index",
					data: { nodeId: corruptPdfId },
				}),
			).resolves.toBeUndefined();
			await expect(
				handleWorkerJob(deps, {
					name: "ai.index",
					data: { nodeId: normalDocxId },
				}),
			).resolves.toBeUndefined();
			await expect(
				handleWorkerJob(deps, {
					name: "ai.index",
					data: { nodeId: corruptDocxId },
				}),
			).resolves.toBeUndefined();

			const indexes = await db
				.select()
				.from(aiDocumentIndexes)
				.where(
					inArray(aiDocumentIndexes.nodeId, [
						normalPdfId,
						scannedPdfId,
						corruptPdfId,
						normalDocxId,
						corruptDocxId,
					]),
				);
			const byNode = new Map(indexes.map((row) => [row.nodeId, row]));

			expect(byNode.get(normalPdfId)?.status).toBe("ready");
			expect(byNode.get(normalPdfId)?.chunkCount).toBeGreaterThan(0);

			expect(byNode.get(scannedPdfId)?.status).toBe("skipped");
			expect(byNode.get(scannedPdfId)?.chunkCount).toBe(0);
			expect(byNode.get(scannedPdfId)?.error).toContain("文本层");

			expect(byNode.get(corruptPdfId)?.status).toBe("failed");
			expect(byNode.get(corruptPdfId)?.chunkCount).toBe(0);
			expect(byNode.get(corruptPdfId)?.error).toContain("PDF");

			expect(byNode.get(normalDocxId)?.status).toBe("ready");
			expect(byNode.get(normalDocxId)?.chunkCount).toBeGreaterThan(0);

			expect(byNode.get(corruptDocxId)?.status).toBe("failed");
			expect(byNode.get(corruptDocxId)?.chunkCount).toBe(0);
			expect(byNode.get(corruptDocxId)?.error).toContain("DOCX");

			const pdfChunks = await db
				.select()
				.from(aiDocumentChunks)
				.where(eq(aiDocumentChunks.nodeId, normalPdfId));
			expect(pdfChunks.length).toBeGreaterThan(0);
			expect(pdfChunks[0]?.locator).toMatchObject({
				kind: "pdf",
				pageStart: 1,
			});

			const docxChunks = await db
				.select()
				.from(aiDocumentChunks)
				.where(eq(aiDocumentChunks.nodeId, normalDocxId));
			expect(docxChunks.length).toBeGreaterThan(0);
			expect(docxChunks[0]?.locator).toMatchObject({
				kind: "docx",
				paragraphStart: 1,
			});

			const scannedChunks = await db
				.select()
				.from(aiDocumentChunks)
				.where(eq(aiDocumentChunks.nodeId, scannedPdfId));
			expect(scannedChunks).toHaveLength(0);
		} finally {
			await stub.close();
		}
	});

	it.skipIf(!existsSync(WORKER_DIST_PATH))(
		"真实 Node.js 运行时加载生产构建产物 dist/worker.mjs 解析样例 PDF 与 DOCX 并产出预期分块且无临时文件残留",
		async () => {
			const stub = await startLocalEmbeddingStub();
			const tempDirBefore = new Set(readdirSync(tmpdir()));
			try {
				await enableAi(stub.baseUrl);

				const pdfBuffer = buildMinimalPdfBuffer([
					["Bundled Worker Page 1", "Node.js ESM production artifact check."],
					["Bundled Worker Page 2", "Second page PDF extraction verified."],
				]);
				const docxBuffer = await buildMinimalDocxBuffer([
					"第一段：生产构建产物 Node.js 运行时 DOCX 提取验证。",
					"第二段：确认 mammoth 在外部化后能正常提取段落并产出分块。",
				]);

				const pdfNodeId = await insertFileNode({
					name: "dist-verify.pdf",
					extension: "pdf",
					mimeType: "application/pdf",
					content: pdfBuffer,
				});
				const docxNodeId = await insertFileNode({
					name: "dist-verify.docx",
					extension: "docx",
					mimeType:
						"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
					content: docxBuffer,
				});

				const [pdfPlacement] = await db
					.select()
					.from(objectPlacements)
					.where(eq(objectPlacements.nodeId, pdfNodeId))
					.limit(1);
				const [docxPlacement] = await db
					.select()
					.from(objectPlacements)
					.where(eq(objectPlacements.nodeId, docxNodeId))
					.limit(1);
				if (!pdfPlacement || !docxPlacement) {
					throw new Error("缺少测试对象位置记录");
				}

				const dbPkgRequire = createRequire(
					resolve(import.meta.dirname, "../../../packages/db/package.json"),
				);
				const drizzleNodePgUrl = pathToFileURL(
					dbPkgRequire.resolve("drizzle-orm/node-postgres"),
				).href;
				const workerDistUrl = pathToFileURL(WORKER_DIST_PATH).href;
				const nodeScript = `
					import { Readable } from "node:stream";
					import { drizzle } from ${JSON.stringify(drizzleNodePgUrl)};
					import { handleWorkerJob } from ${JSON.stringify(workerDistUrl)};

					const payload = JSON.parse(process.env.WORKER_VERIFY_PAYLOAD);
					const objects = new Map([
						[payload.pdfKey, Buffer.from(payload.pdfBase64, "base64")],
						[payload.docxKey, Buffer.from(payload.docxBase64, "base64")],
					]);
					const db = drizzle(payload.databaseUrl);
					const storage = {
						rootDir: "/memory",
						adapterFor() {
							return {
								async getObject(key) {
									const buf = objects.get(key);
									if (!buf) throw new Error("missing key: " + key);
									return {
										stream: Readable.from([Buffer.from(buf)]),
										size: buf.length,
										contentLength: buf.length,
									};
								},
							};
						},
						async removeThumbnail() {},
					};
					const deps = {
						db,
						storage,
						queue: { async enqueue() {}, async health() { return true; } },
						env: { STORAGE_ENCRYPTION_KEY: payload.encryptionKey },
					};
					try {
						await handleWorkerJob(deps, { name: "ai.index", data: { nodeId: payload.pdfNodeId } });
						await handleWorkerJob(deps, { name: "ai.index", data: { nodeId: payload.docxNodeId } });
						console.log("NODE_WORKER_DIST_OK:" + process.version);
					} finally {
						await db.$client?.end?.();
					}
				`;

				const { stdout } = await execFileAsync(
					process.execPath.toLowerCase().endsWith("node.exe") ||
						process.execPath.toLowerCase().endsWith("/node")
						? process.execPath
						: "node",
					["--input-type=module", "-e", nodeScript],
					{
						cwd: resolve(import.meta.dirname, "../../.."),
						env: {
							...process.env,
							WORKER_VERIFY_PAYLOAD: JSON.stringify({
								databaseUrl: resolveDatabaseUrl(),
								encryptionKey: TEST_ENCRYPTION_KEY,
								pdfNodeId,
								docxNodeId,
								pdfKey: pdfPlacement.objectKey,
								docxKey: docxPlacement.objectKey,
								pdfBase64: pdfBuffer.toString("base64"),
								docxBase64: docxBuffer.toString("base64"),
							}),
						},
						timeout: 30_000,
					},
				);

				expect(stdout).toContain("NODE_WORKER_DIST_OK:v");

				const pdfChunks = await db
					.select()
					.from(aiDocumentChunks)
					.where(eq(aiDocumentChunks.nodeId, pdfNodeId));
				expect(pdfChunks.length).toBeGreaterThan(0);
				expect(pdfChunks[0]?.content).toContain("Bundled Worker Page 1");
				expect(pdfChunks[0]?.locator).toMatchObject({
					kind: "pdf",
					pageStart: 1,
				});

				const docxChunks = await db
					.select()
					.from(aiDocumentChunks)
					.where(eq(aiDocumentChunks.nodeId, docxNodeId));
				expect(docxChunks.length).toBeGreaterThan(0);
				expect(docxChunks[0]?.content).toContain("生产构建产物 Node.js 运行时");
				expect(docxChunks[0]?.locator).toMatchObject({
					kind: "docx",
					paragraphStart: 1,
				});

				const tempDirAfter = readdirSync(tmpdir()).filter(
					(entry) =>
						!tempDirBefore.has(entry) && entry.includes("cloudstorage"),
				);
				expect(tempDirAfter).toHaveLength(0);
			} finally {
				await stub.close();
			}
		},
	);
});
