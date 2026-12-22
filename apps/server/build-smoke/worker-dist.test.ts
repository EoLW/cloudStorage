import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { promisify } from "node:util";

import { aiDocumentChunks, eq, objectPlacements } from "@cloudstorage/db";
import { describe, expect, it } from "vitest";
import {
	buildMinimalDocxBuffer,
	buildMinimalPdfBuffer,
	startLocalEmbeddingStub,
	TEST_ENCRYPTION_KEY,
	useDocumentWorkerFixture,
} from "../tests/helpers/ai-documents";

const execFileAsync = promisify(execFile);

describe("Worker 生产构建产物", () => {
	const fixture = useDocumentWorkerFixture();
	it("没有 sharp 时，真实 Node.js 运行时加载生产构建产物 dist/worker.mjs 解析样例 PDF 与 DOCX 并产出预期分块且无临时文件残留", async () => {
		const { db, enableAi, insertFileNode } = fixture();
		const stub = await startLocalEmbeddingStub();
		let tempDir: string | undefined;
		try {
			tempDir = await mkdtemp(resolve(tmpdir(), "cloudstorage-worker-dist-"));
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

			const { stdout } = await execFileAsync(
				"node",
				[resolve(import.meta.dirname, "run-worker.mjs")],
				{
					cwd: resolve(import.meta.dirname, "../../.."),
					env: {
						...process.env,
						TMP: tempDir,
						TEMP: tempDir,
						TMPDIR: tempDir,
						WORKER_VERIFY_PAYLOAD: JSON.stringify({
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

			expect(await readdir(tempDir)).toEqual([]);
		} finally {
			await Promise.all([
				stub.close(),
				// Windows 在子进程退出后可能短暂占用目录句柄。
				tempDir && rm(tempDir, { recursive: true, force: true, maxRetries: 5 }),
			]);
		}
	});
});
