import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { PassThrough } from "node:stream";

import {
	AI_CONFIG_SETTING_KEY,
	AI_EMBEDDING_COLUMN_DIMENSIONS,
	createAiModule,
} from "@cloudstorage/api/ai";
import { createFileSpace } from "@cloudstorage/api/file-space";
import {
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
import { afterAll, afterEach, beforeAll, beforeEach } from "vitest";
import {
	createMemoryQueuePort,
	createMemoryStorageService,
	type MemoryQueuePort,
	type MemoryStorageService,
} from "./memory-ports";

export const TEST_ENCRYPTION_KEY = "test-ai-pdf-docx-encryption-key-32b!";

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
export function buildMinimalPdfBuffer(pages: string[][]): Buffer {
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
export async function buildMinimalDocxBuffer(
	paragraphs: string[],
): Promise<Buffer> {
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

export async function startLocalEmbeddingStub(): Promise<{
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

export function useDocumentWorkerFixture() {
	let db: Database;
	let originalAiSetting: unknown | undefined;
	let defaultConnection: StorageConnectionRow;
	let createdDefaultConnection = false;
	let storage: MemoryStorageService;
	let queue: MemoryQueuePort;
	let testRootId: string;
	let currentNow: Date;

	beforeAll(async () => {
		const { DATABASE_URL } = process.env;
		if (!DATABASE_URL) throw new Error("缺少 Vitest 测试库配置");
		db = createDb({ DATABASE_URL });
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

	return () => ({ db, storage, queue, enableAi, insertFileNode });
}
