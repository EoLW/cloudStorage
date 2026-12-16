import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { ZipArchive } from "archiver";

function escapePdfLiteral(text: string): string {
	return text
		.replace(/\\/g, "\\\\")
		.replace(/\(/g, "\\(")
		.replace(/\)/g, "\\)");
}

/**
 * 构造符合 PDF 1.4 规范的多页纯文本 PDF 字节，供 E2E 验证真实 PDF 提取与跳页定位。
 */
export function buildMultiPagePdfBuffer(pages: string[][]): Buffer {
	const objects: string[] = [];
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

	let body = "%PDF-1.4\n";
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
 * 使用 archiver 打包标准 OOXML `.docx` 文件字节，供 E2E 验证真实 DOCX 提取与安全清洗渲染。
 */
export async function buildDocxBuffer(paragraphs: string[]): Promise<Buffer> {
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

export interface AiRagFixtureFiles {
	dir: string;
	markdownPath: string;
	txtPath: string;
	pdfPath: string;
	docxPath: string;
	oversizedTxtPath: string;
	scopedDocPath: string;
	retryDocPath: string;
}

/**
 * 在 test-results/fixtures/ai-rag/<tag> 下生成四格式 + 超 2MB 文本 + 作用域/重试测试夹具。
 */
export async function generateAiRagFixtures(
	tag: string,
): Promise<AiRagFixtureFiles> {
	const dir = join(process.cwd(), "test-results", "fixtures", "ai-rag", tag);
	mkdirSync(dir, { recursive: true });

	// 1. Markdown：多级标题，便于验证标题锚点滚动定位
	const markdownContent = [
		"# 系统架构概览",
		"",
		"本文档介绍私人云盘的部署与检索设计。",
		"",
		...Array.from(
			{ length: 24 },
			(_, i) => `背景说明段落 ${i + 1}：常规运行参数与节点约束。`,
		),
		"",
		"## 混合检索与部署指南",
		"",
		"部署指南核心要求：开启两级门控混合检索（md_topic），向量余弦相似度与中文分词关键词双路独立过滤。",
		"严禁将余弦阈值套用于 RRF 融合分数。",
		"",
	].join("\n");
	const markdownPath = join(dir, "deploy-guide.md");
	writeFileSync(markdownPath, markdownContent, "utf8");

	// 2. TXT：多行日志，关键内容落在靠后行号，验证行范围高亮与滚动
	const txtLines = [
		...Array.from(
			{ length: 30 },
			(_, i) => `[INFO] line-${i + 1} routine service status normal`,
		),
		"[ALERT] HEARTBEAT_OK 运维日志巡检记录：节点心跳正常，告警阈值 85%（txt_topic）。",
		"[ALERT] 巡检结论：所有主队列与 AI 队列运行平稳。",
		...Array.from(
			{ length: 10 },
			(_, i) => `[INFO] tail-${i + 1} completed check`,
		),
	];
	const txtPath = join(dir, "ops-log.txt");
	writeFileSync(txtPath, txtLines.join("\n"), "utf8");

	// 3. PDF：2 页，第 1 页超过 650 字符确保独立成块，第 2 页包含 RevenueAlpha 关键指标，验证跳页至第 2 页
	const pdfPage1Lines = [
		"Quarterly Financial Overview Cover Page",
		...Array.from(
			{ length: 14 },
			(_, i) =>
				`Cover section paragraph ${i + 1}: General executive summary and archive compliance notice for internal document management.`,
		),
	];
	const pdfBuffer = buildMultiPagePdfBuffer([
		pdfPage1Lines,
		[
			...Array.from(
				{ length: 8 },
				(_, i) =>
					`Page two introductory note ${i + 1}: regional segment breakdown and quarterly audit preparation checklist.`,
			),
			"RevenueAlpha Quarterly Report Summary",
			"SecondPageBeacon: Q4 RevenueAlpha reached 98.4M USD with 24% YoY growth.",
			"pdf_topic verified on page 2.",
		],
	]);
	const pdfPath = join(dir, "quarterly-report.pdf");
	writeFileSync(pdfPath, pdfBuffer);

	// 4. DOCX：多段落文档，目标内容在第 8 段，验证安全清洗渲染与段落高亮滚动
	const docxParagraphs = [
		"安全合规手册总则：本文件定义内部审批与安全基线。",
		"第 2 段：常规账号权限最小化原则说明。",
		"第 3 段：审计日志留存周期不少于 180 天。",
		"第 4 段：密码与密钥严禁明文入库。",
		"第 5 段：浏览器端文档预览必须保持零脚本安全渲染。",
		"第 6 段：上传文件前须校验体积与扩展名。",
		"第 7 段：跨节点内容指纹一致时自动复用向量。",
		"第 8 段：安全规范审批流程（docx_topic）：所有生产配置变更需经创始人管理员双人复核并执行零脚本合规核查。",
	];
	const docxBuffer = await buildDocxBuffer(docxParagraphs);
	const docxPath = join(dir, "security-policy.docx");
	writeFileSync(docxPath, docxBuffer);

	// 5. 超 2MB 大文本（约 2.15MB），用于验证超过在线全文预览上限时的优雅降级摘录卡片 + 下载按钮
	const fillerLine = `${"0123456789abcdef".repeat(16)}\n`; // 257 bytes
	const fillerCount = Math.ceil((2.12 * 1024 * 1024) / fillerLine.length);
	const oversizedContent = [
		"OVER_2MB_TOKEN ARCHIVE_2026 超大日志大文本归档：本文件超过 2MB 在线全文预览阈值，用于验证优雅降级摘录卡片。",
		"",
		fillerLine.repeat(fillerCount),
	].join("\n");
	const oversizedTxtPath = join(dir, "huge-archive.txt");
	writeFileSync(oversizedTxtPath, oversizedContent, "utf8");

	// 6. 绑定文件夹作用域与回收站只读锁测试用文档
	const scopedDocContent = [
		"# PROJECT_ORION 猎户座计划",
		"",
		"子目录机密：PROJECT_ORION 猎户座计划核心指标为 P99 延迟低于 120ms，里程碑将于 Q3 交付。",
	].join("\n");
	const scopedDocPath = join(dir, "orion-plan.md");
	writeFileSync(scopedDocPath, scopedDocContent, "utf8");

	// 7. 单文件失败与手动重试测试用文档
	const retryDocContent =
		"RETRY_DOC_MARKER：首次向量化被桩拦截失败后，经手动点击重试应成功建立索引。";
	const retryDocPath = join(dir, "retry-target.txt");
	writeFileSync(retryDocPath, retryDocContent, "utf8");

	return {
		dir,
		markdownPath,
		txtPath,
		pdfPath,
		docxPath,
		oversizedTxtPath,
		scopedDocPath,
		retryDocPath,
	};
}
