import { randomUUID } from "node:crypto";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	extractDocument,
	isAiIndexEligibleNode,
	registerDocumentExtractor,
} from "@cloudstorage/api/ai";
import {
	aiDocumentChunks,
	aiDocumentIndexes,
	eq,
	inArray,
} from "@cloudstorage/db";
import { describe, expect, it } from "vitest";

import { handleWorkerJob } from "../src/worker";
import {
	buildMinimalDocxBuffer,
	buildMinimalPdfBuffer,
	startLocalEmbeddingStub,
	TEST_ENCRYPTION_KEY,
	useDocumentWorkerFixture,
} from "./helpers/ai-documents";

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
			rmSync(okTempPath, { force: true });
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
			rmSync(errTempPath, { force: true });
		}
	});
});

describe("PDF 与 DOCX 后台索引 Worker 集成（真实 PostgreSQL）", () => {
	const fixture = useDocumentWorkerFixture();

	it("Worker 端到端处理正常 PDF、扫描版 PDF、损坏 PDF、正常 DOCX 与损坏 DOCX，业务解析失败不抛异常触发重试风暴", async () => {
		const { db, storage, queue, enableAi, insertFileNode } = fixture();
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
});
