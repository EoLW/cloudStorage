import type { Page } from "@playwright/test";

import { expect, test } from "./fixtures";
import {
	API_URL,
	confirmDialog,
	createFolder,
	ensureLoggedIn,
	menuAction,
	openContextMenu,
	openFolder,
	rpc,
	uploadFileViaInput,
	waitForHydration,
} from "./helpers";
import {
	type AiRagFixtureFiles,
	generateAiRagFixtures,
} from "./helpers/doc-fixtures";
import { OpenAiStubServer } from "./helpers/openai-stub";

const RUN_TAG = String(Date.now());

async function uploadAndClearQueue(page: Page, filePaths: string | string[]) {
	await uploadFileViaInput(page, filePaths);
	const panel = page.getByRole("region", { name: "上传队列" });
	await expect(
		panel.getByText("上传完成", { exact: true }).first(),
	).toBeVisible({
		timeout: 60_000,
	});
	// 等待队列内全部任务均完成（不再出现"上传中"或"等待上传"）
	await expect(panel.getByText(/上传中|等待上传|准备中/)).toHaveCount(0, {
		timeout: 60_000,
	});
	const clearBtn = panel.getByLabel("清除已完成");
	if (await clearBtn.isVisible().catch(() => false)) {
		await clearBtn.click();
	}
	await expect(panel).toHaveCount(0, { timeout: 15_000 });
}

function fileRow(page: Page, fileName: string) {
	return page
		.getByLabel("文件列表")
		.locator('[role="row"], tr, li, div')
		.filter({ hasText: fileName })
		.filter({ has: page.getByRole("button", { name: `${fileName} 的操作` }) })
		.last();
}

async function waitForFileIndexed(page: Page, fileName: string) {
	await expect
		.poll(
			async () => {
				const row = fileRow(page, fileName);
				const text = (await row.textContent().catch(() => "")) ?? "";
				if (text.includes("已索引")) return "ready";
				if (text.includes("失败")) return "failed";
				return "pending";
			},
			{
				timeout: 45_000,
				intervals: [500, 1000, 1500],
				message: `等待文件 ${fileName} 完成 AI 索引`,
			},
		)
		.toBe("ready");
}

async function openAiDrawer(page: Page) {
	const drawer = page.getByRole("dialog", { name: "AI 问答抽屉" });
	if (!(await drawer.isVisible().catch(() => false))) {
		await page.locator('button[aria-label="打开 AI 问答"]').click();
		await expect(drawer).toBeVisible({ timeout: 15_000 });
	}
	return drawer;
}

async function askAndWaitDone(page: Page, question: string) {
	const drawer = await openAiDrawer(page);
	const input = drawer.getByLabel("输入问题");
	await expect(input).toBeEnabled({ timeout: 15_000 });
	await input.fill(question);
	await drawer.getByRole("button", { name: "发送问题" }).click();
	// 等待发送完成：输入框重新可用且“停止生成”按钮消失
	await expect(drawer.getByRole("button", { name: "停止生成" })).toHaveCount(
		0,
		{
			timeout: 30_000,
		},
	);
	await expect(input).toBeEnabled({ timeout: 15_000 });
	return drawer;
}

test.describe
	.serial("Phase 1 AI 私有文档问答（RAG）全链路验收", () => {
		let stub: OpenAiStubServer;
		let fixtures: AiRagFixtureFiles;
		const fixtureFolderName = `RagFixtures_${RUN_TAG}`;
		let fixtureFolderId: string;
		const scopedFolderName = `OrionScope_${RUN_TAG}`;
		let scopedSessionId = "";

		test.beforeAll(async () => {
			stub = await OpenAiStubServer.start();
			fixtures = await generateAiRagFixtures(RUN_TAG);
		});

		test.afterAll(async () => {
			await stub?.close();
		});

		test("1. 创始人管理员配置本地桩服务、连通探活并保存启用", async ({
			page,
		}) => {
			await ensureLoggedIn(page);
			await page.goto("/admin/ai");
			await expect(
				page.getByRole("heading", { name: "AI 模型" }),
			).toBeVisible();
			await expect(page.getByText("开启即外发文档正文")).toBeVisible();

			// 填写对话模型
			await page.locator('input[name="chatBaseUrl"]').fill(stub.baseUrl);
			await page.locator('input[name="chatApiKey"]').fill("e2e-chat-secret");
			await page.locator('input[name="chatModel"]').fill("e2e-chat-model");

			// 填写向量化模型
			await page.locator('input[name="embeddingBaseUrl"]').fill(stub.baseUrl);
			await page
				.locator('input[name="embeddingApiKey"]')
				.fill("e2e-embed-secret");
			// 串行组重试时仍保留上一轮的索引，独立模型名避免相同内容直接复用向量。
			await page
				.locator('input[name="embeddingModel"]')
				.fill(`e2e-embed-1024-${RUN_TAG}`);
			await page.locator('input[name="embeddingDimensions"]').fill("1024");

			// 实时探活：对话模型与向量化模型（验证延迟与 1024 维）
			await page.getByRole("button", { name: "测试对话连接" }).click();
			await expect(page.getByText(/对话连通正常（\d+ ms）/)).toBeVisible({
				timeout: 15_000,
			});

			await page.getByRole("button", { name: "测试向量连接" }).click();
			await expect(
				page.getByText(/向量化连通正常（\d+ ms · 实测维度 1024）/),
			).toBeVisible({ timeout: 15_000 });

			// 开启总开关并保存
			const enableSwitch = page.getByRole("switch", {
				name: "启用 AI 文档问答与自动索引",
			});
			if (!(await enableSwitch.isChecked())) {
				await page.getByText("启用 AI 文档问答与自动索引").click();
			}
			await expect(enableSwitch).toBeChecked();
			await page.getByRole("button", { name: "保存设置" }).click();
			await expect(page.getByText("AI 模型配置已保存")).toBeVisible({
				timeout: 15_000,
			});
			await expect(page.getByText("已启用").first()).toBeVisible();
		});

		test("2. 上传四格式文档与超 2MB 大文本自动入队完成索引，并验证单文件失败重试", async ({
			page,
		}) => {
			await ensureLoggedIn(page);
			await page.goto("/files");
			await expect(
				page.getByRole("heading", { name: "全部文件" }),
			).toBeVisible();

			// 隔离其他段落和上次重试留下的同名文件，后续菜单操作也只在本轮目录中进行。
			await createFolder(page, fixtureFolderName);
			await openFolder(page, fixtureFolderName);
			const folderId = new URL(page.url()).searchParams.get("folder");
			if (!folderId) throw new Error("未获取到本轮文档目录 ID");
			fixtureFolderId = folderId;

			stub.clearRequests();
			await uploadAndClearQueue(page, [
				fixtures.markdownPath,
				fixtures.txtPath,
				fixtures.pdfPath,
				fixtures.docxPath,
				fixtures.oversizedTxtPath,
			]);

			for (const name of [
				"deploy-guide.md",
				"ops-log.txt",
				"quarterly-report.pdf",
				"security-policy.docx",
				"huge-archive.txt",
			]) {
				await waitForFileIndexed(page, name);
			}
			expect(stub.embeddingRequests.length).toBeGreaterThanOrEqual(5);

			// 验证单文件索引失败与手动重试
			stub.failNextEmbedding({ status: 400, matchText: "RETRY_DOC_MARKER" });
			await uploadAndClearQueue(page, fixtures.retryDocPath);

			await expect
				.poll(
					async () => {
						const text =
							(await fileRow(page, "retry-target.txt")
								.textContent()
								.catch(() => "")) ?? "";
						return text.includes("失败");
					},
					{ timeout: 30_000, intervals: [500, 1000] },
				)
				.toBe(true);

			const retryRow = fileRow(page, "retry-target.txt");
			await retryRow.locator('button[aria-label="重试文档索引"]').click();
			await waitForFileIndexed(page, "retry-target.txt");
		});

		test("3. 全局右侧 AI 抽屉：多轮带作用域问答、越界角标降级、切目录不中断与停止生成", async ({
			page,
		}) => {
			await ensureLoggedIn(page);
			await page.goto(`/files?folder=${fixtureFolderId}`);

			// 创建带作用域的子文件夹并上传文档
			await createFolder(page, scopedFolderName);
			await openFolder(page, scopedFolderName);
			await uploadAndClearQueue(page, fixtures.scopedDocPath);
			await waitForFileIndexed(page, "orion-plan.md");

			// 回到上级目录，通过文件夹操作菜单“在此范围提问”
			await page.goto(`/files?folder=${fixtureFolderId}`);
			await expect(
				page.getByText(scopedFolderName, { exact: true }),
			).toBeVisible();
			await openContextMenu(page, scopedFolderName);
			await menuAction(page, "在此范围提问");

			const drawer = page.getByRole("dialog", { name: "AI 问答抽屉" });
			await expect(drawer).toBeVisible();
			await expect(drawer.getByText(scopedFolderName).first()).toBeVisible();

			// 第 1 轮带作用域提问
			stub.clearRequests();
			stub.setDefaultChatScript({ mode: "normal" });
			await askAndWaitDone(page, "PROJECT_ORION 猎户座计划的核心指标是什么？");

			// 合法角标 [1] 渲染为按钮，越界角标 [99] 降级为普通文本
			await expect(
				drawer.getByRole("button", { name: /查看引用 1：orion-plan\.md/ }),
			).toBeVisible();
			await expect(
				drawer.getByRole("button", { name: /查看引用 99/ }),
			).toHaveCount(0);
			await expect(drawer.getByText(/\[99\]/)).toBeVisible();

			// 记录该作用域会话 ID 供后续只读锁测试使用
			const sessionList = await rpc<{
				items: Array<{ id: string; scopeNodeName: string | null }>;
			}>(page, "/ai/listSessions", { limit: 20 });
			const found = sessionList.items.find(
				(s) => s.scopeNodeName === scopedFolderName,
			);
			expect(found?.id).toBeTruthy();
			scopedSessionId = found?.id ?? "";

			// 第 2 轮多轮追问：验证触发查询改写（stream: false）
			stub.clearRequests();
			await askAndWaitDone(page, "它的交付里程碑是什么？");
			const rewriteCalls = stub.chatRequests.filter((r) => !r.stream);
			expect(rewriteCalls.length).toBeGreaterThanOrEqual(1);
			await expect(drawer.getByText("它的交付里程碑是什么？")).toBeVisible();

			// 切换目录不中断流式生成 + 点击停止生成保留中止内容
			await drawer.locator('button[aria-label="新建会话"]').click();
			stub.enqueueChatScript({
				mode: "slow",
				chunks: Array.from(
					{ length: 40 },
					(_, i) => `流式片段${i + 1}：部署指南内容持续输出中。`,
				),
				chunkDelayMs: 250,
			});

			const input = drawer.getByLabel("输入问题");
			await input.fill("部署指南中的混合检索要求是什么？");
			await drawer.getByRole("button", { name: "发送问题" }).click();

			// 等待前几片输出出现
			await expect(drawer.getByText(/流式片段1：/)).toBeVisible({
				timeout: 15_000,
			});
			await expect(
				drawer.getByRole("button", { name: "停止生成" }),
			).toBeVisible();

			// 验证非模态停靠抽屉不覆盖顶栏 Header
			const headerBox = await page.locator("header").first().boundingBox();
			const drawerBox = await drawer.boundingBox();
			expect(headerBox).toBeTruthy();
			expect(drawerBox).toBeTruthy();
			if (headerBox && drawerBox) {
				expect(drawerBox.y).toBeGreaterThanOrEqual(
					headerBox.y + headerBox.height - 1,
				);
			}

			// 抽屉保持展开时直接操作侧边栏切到 /favorites：无遮罩拦截、切页自动关闭、非全部文件页无入口
			await page
				.getByRole("navigation", { name: "主导航" })
				.getByRole("link", { name: "收藏" })
				.click();
			await page.waitForURL(/\/favorites/);
			await expect(
				page.getByRole("button", { name: "停止生成" }),
			).toBeVisible();
			await expect(drawer).toBeHidden({ timeout: 10_000 });
			await expect(
				page.locator('button[aria-label="打开 AI 问答"]'),
			).toHaveCount(0);

			// 切回全部文件页：抽屉默认保持关闭，按需重新展开后流式生成仍未中断
			await page
				.getByRole("navigation", { name: "主导航" })
				.getByRole("link", { name: "全部文件" })
				.click();
			await page.waitForURL(/\/files/);
			await expect(drawer).toBeHidden({ timeout: 10_000 });
			await openAiDrawer(page);
			await expect(
				drawer.getByRole("button", { name: "停止生成" }),
			).toBeVisible({
				timeout: 10_000,
			});

			// 点击停止生成并验证保留已生成的非空内容与“已中止”状态
			await drawer.getByRole("button", { name: "停止生成" }).click();
			await expect(
				drawer.getByRole("button", { name: "停止生成" }),
			).toHaveCount(0, { timeout: 15_000 });
			await expect(drawer.getByText("已中止").first()).toBeVisible({
				timeout: 15_000,
			});
			await expect(drawer.getByText(/流式片段1：/)).toBeVisible();

			await input.fill("下一问草稿");
			await expect(
				drawer.getByRole("button", { name: "发送问题" }),
			).toBeEnabled();
			await expect(input).toHaveValue("下一问草稿");
			// 确认关闭按钮随头部操作区排布，不遮挡相邻的历史会话按钮。
			const close = drawer.getByRole("button", {
				name: "关闭 AI 问答",
				exact: true,
			});
			await expect(close).toHaveCSS("position", "static");
			await drawer.getByLabel("历史会话", { exact: true }).click();
			await expect(drawer.getByText(scopedFolderName).first()).toBeVisible();
			await close.click();
			await expect(drawer).toBeHidden();
		});

		test("4. 验证短路拒答（不调用对话模型）与模型 [REFUSED] 拒答（不闪烁原始标记）", async ({
			page,
		}) => {
			await ensureLoggedIn(page);
			await page.goto("/files");
			const drawer = await openAiDrawer(page);

			// 4a. 短路拒答：两路零命中，绝不调用 /v1/chat/completions
			await drawer.locator('button[aria-label="新建会话"]').click();
			stub.clearRequests();
			await askAndWaitDone(page, "QUANTUM_NO_HIT_XYZ 不存在的外星暗号是什么？");
			await expect(drawer.getByText("依据不足").first()).toBeVisible();
			await expect(drawer.getByText(/未找到与问题相关的依据/)).toBeVisible();
			expect(stub.chatRequests).toHaveLength(0);

			// 4b. 模型 [REFUSED] 拒答：拆片输出 [REFUSED]，前端不闪烁也不残留该标记
			await drawer.locator('button[aria-label="新建会话"]').click();
			stub.clearRequests();
			stub.enqueueChatScript({
				mode: "refused",
				reason: "检索到的文档未包含该未公开细节，无法确认。",
				chunkDelayMs: 25,
			});
			await askAndWaitDone(page, "部署指南里提到的秘密口令是什么？");
			await expect(drawer.getByText("依据不足").first()).toBeVisible();
			await expect(
				drawer.getByText("检索到的文档未包含该未公开细节，无法确认。"),
			).toBeVisible();
			const drawerText = (await drawer.textContent()) ?? "";
			expect(drawerText).not.toContain("[REFUSED]");
		});

		test("5. 验证四格式引用跳转（PDF/MD/DOCX/TXT）与超 2MB 大文本优雅降级", async ({
			page,
		}) => {
			await ensureLoggedIn(page);
			await page.goto("/files");
			const drawer = await openAiDrawer(page);
			stub.setDefaultChatScript({ mode: "normal" });

			// 5a. PDF 页码跳转（命中第 2 页）
			await drawer.locator('button[aria-label="新建会话"]').click();
			await askAndWaitDone(
				page,
				"RevenueAlpha SecondPageBeacon 季度报表数据？",
			);
			await drawer
				.getByRole("button", { name: /查看引用 1：quarterly-report\.pdf/ })
				.first()
				.click();
			await expect(page.getByTestId("preview-citation-banner")).toBeVisible({
				timeout: 15_000,
			});
			const pdfFrame = page.locator('iframe[title="quarterly-report.pdf"]');
			await expect(pdfFrame).toBeVisible();
			await expect(pdfFrame).toHaveAttribute("data-target-page", "2");
			const pdfSrc = (await pdfFrame.getAttribute("src")) ?? "";
			expect(pdfSrc).toContain("#page=2");
			await page.getByRole("button", { name: "关闭预览" }).click();

			// 5b. Markdown 标题锚点滚动定位
			await drawer.locator('button[aria-label="新建会话"]').click();
			await askAndWaitDone(page, "部署指南中的混合检索要求是什么？");
			await drawer
				.getByRole("button", { name: /查看引用 1：deploy-guide\.md/ })
				.first()
				.click();
			await expect(page.getByTestId("preview-citation-banner")).toBeVisible({
				timeout: 15_000,
			});
			await expect(page.locator('[data-citation-active="true"]')).toBeVisible({
				timeout: 15_000,
			});
			await page.getByRole("button", { name: "关闭预览" }).click();

			// 5c. DOCX 安全清洗渲染（零脚本/零 iframe）+ 段落高亮滚动
			await drawer.locator('button[aria-label="新建会话"]').click();
			await askAndWaitDone(page, "安全规范审批流程 docx_topic 的要求是什么？");
			await drawer
				.getByRole("button", { name: /查看引用 1：security-policy\.docx/ })
				.first()
				.click();
			await expect(page.getByTestId("preview-citation-banner")).toBeVisible({
				timeout: 15_000,
			});
			const docxContainer = page.getByTestId("docx-preview-content");
			await expect(docxContainer).toBeVisible({ timeout: 15_000 });
			await expect(
				docxContainer.locator('[data-citation-hit="true"]').first(),
			).toBeVisible();
			await expect(
				docxContainer.locator('[data-citation-first="true"]'),
			).toHaveCount(1);
			await expect(docxContainer.locator("script, iframe")).toHaveCount(0);
			await page.getByRole("button", { name: "关闭预览" }).click();

			// 5d. TXT 行范围高亮与滚动
			await drawer.locator('button[aria-label="新建会话"]').click();
			await askAndWaitDone(page, "运维日志 HEARTBEAT_OK 巡检记录内容？");
			await drawer
				.getByRole("button", { name: /查看引用 1：ops-log\.txt/ })
				.first()
				.click();
			await expect(page.getByTestId("preview-citation-banner")).toBeVisible({
				timeout: 15_000,
			});
			const codeContainer = page.getByTestId("code-preview-content");
			await expect(codeContainer).toBeVisible({ timeout: 15_000 });
			await expect(
				codeContainer.locator('[data-citation-hit="true"]').first(),
			).toBeVisible();
			await expect(
				codeContainer.locator('[data-citation-first="true"]'),
			).toHaveCount(1);
			await page.getByRole("button", { name: "关闭预览" }).click();

			// 5e. 超 2MB 大文本优雅降级摘录卡片 + 下载按钮
			await drawer.locator('button[aria-label="新建会话"]').click();
			await askAndWaitDone(page, "OVER_2MB_TOKEN ARCHIVE_2026 超大日志内容？");
			await drawer
				.getByRole("button", { name: /查看引用 1：huge-archive\.txt/ })
				.first()
				.click();
			const oversizedCard = page.getByTestId("oversized-citation-fallback");
			await expect(oversizedCard).toBeVisible({ timeout: 15_000 });
			await expect(
				oversizedCard.getByText("文件超过 2 MB 在线全文预览上限"),
			).toBeVisible();
			await expect(
				oversizedCard.getByRole("button", { name: "下载完整文件" }),
			).toBeVisible();
			await page.getByRole("button", { name: "关闭预览" }).click();
		});

		test("6. 作用域目标移入回收站后，会话自动锁定为只读历史且不回退全空间", async ({
			page,
		}) => {
			await ensureLoggedIn(page);
			await page.goto(`/files?folder=${fixtureFolderId}`);

			// 将绑定作用域的文件夹移入回收站
			await openContextMenu(page, scopedFolderName);
			await menuAction(page, "删除");
			await confirmDialog(page, "移入回收站");
			await expect(
				page.getByText(scopedFolderName, { exact: true }),
			).toHaveCount(0, { timeout: 15_000 });

			// 打开抽屉并切换到该历史会话
			const drawer = await openAiDrawer(page);
			await drawer.locator('button[aria-label="历史会话"]').click();
			const historyBtn = drawer
				.locator("button")
				.filter({ hasText: scopedFolderName })
				.first();
			await expect(historyBtn).toBeVisible({ timeout: 15_000 });
			await expect(historyBtn.getByText("只读")).toBeVisible();
			await historyBtn.click();

			await expect(drawer.getByText("当前会话已锁定为只读")).toBeVisible({
				timeout: 15_000,
			});
			await expect(drawer.getByLabel("输入问题")).toBeDisabled();

			// 服务端强校验：直接向只读会话发流式请求返回 409，绝不回退全空间
			expect(scopedSessionId).toBeTruthy();
			const streamStatus = await page.evaluate(
				async ({ url, sessionId }) => {
					const res = await fetch(url, {
						method: "POST",
						credentials: "include",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							sessionId,
							question: "部署指南中的混合检索要求是什么？",
						}),
					});
					return res.status;
				},
				{ url: `${API_URL}/data/ai/chat/stream`, sessionId: scopedSessionId },
			);
			expect(streamStatus).toBe(409);
		});

		test("7. 权限隔离：普通管理员与匿名分享访问者边界验证", async ({
			page,
			browser,
		}) => {
			await ensureLoggedIn(page);

			// 7a. 创始人邀请一个普通管理员（无 SMTP 时走临时密码）
			const normalEmail = `ai-normal-${RUN_TAG}@example.com`;
			const normalPass = "AiNormalPass123!";
			const inviteRes = await rpc<{
				inviteId: string;
				temporaryPassword?: string;
			}>(page, "/admin/invite", {
				email: normalEmail,
				name: "普通管理员AI测试",
			});
			expect(inviteRes.temporaryPassword).toBeTruthy();

			// 获取一个已索引文件的 nodeId，并为其创建公开分享链接
			const filesList = await rpc<{
				items: Array<{ id: string; name: string }>;
			}>(page, "/files/list", { parentId: fixtureFolderId });
			const mdNode = filesList.items.find((f) => f.name === "deploy-guide.md");
			expect(mdNode?.id).toBeTruthy();

			const shareRes = await rpc<{ token: string; url: string }>(
				page,
				"/shares/create",
				{ nodeId: mdNode?.id, expiresIn: "7d" },
			);
			expect(shareRes.token).toBeTruthy();

			// 7b. 普通管理员登录并验证权限边界
			const adminContext = await browser.newContext();
			const adminPage = await adminContext.newPage();
			await adminPage.goto("/login");
			await waitForHydration(adminPage);
			await adminPage.getByLabel("用户名或邮箱").fill(normalEmail);
			await adminPage
				.getByLabel("密码", { exact: true })
				.fill(inviteRes.temporaryPassword ?? "");
			await adminPage
				.getByRole("button", { name: "登录", exact: true })
				.click();
			await adminPage.waitForURL("**/change-password", { timeout: 20_000 });
			await adminPage
				.getByLabel("当前密码")
				.fill(inviteRes.temporaryPassword ?? "");
			await adminPage.getByLabel("新密码", { exact: true }).fill(normalPass);
			await adminPage.getByLabel("确认新密码").fill(normalPass);
			await adminPage.getByRole("button", { name: "保存新密码" }).click();
			await adminPage.waitForURL("**/files", { timeout: 20_000 });

			// 无法访问 /admin/ai（被 FounderGate 拦截）
			await adminPage.goto("/admin/ai");
			await expect(
				adminPage.getByRole("heading", { name: "仅创始人管理员可访问" }),
			).toBeVisible();

			// 无法触发全空间重建（403）
			const rebuildStatus = await adminPage.evaluate(async (url) => {
				const res = await fetch(url, {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ json: { force: false } }),
				});
				return res.status;
			}, `${API_URL}/rpc/ai/rebuildWorkspace`);
			expect(rebuildStatus).toBe(403);

			// 允许对单文件触发索引/重试（200）
			const indexNodeStatus = await adminPage.evaluate(
				async ({ url, nodeId }) => {
					const res = await fetch(url, {
						method: "POST",
						credentials: "include",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ json: { nodeId } }),
					});
					return res.status;
				},
				{ url: `${API_URL}/rpc/ai/indexNode`, nodeId: mdNode?.id },
			);
			expect(indexNodeStatus).toBe(200);

			// 私有会话隔离：看不到创始人的会话，但可以发起自己的提问
			await adminPage.goto("/files");
			const adminDrawer = await openAiDrawer(adminPage);
			await adminDrawer.locator('button[aria-label="历史会话"]').click();
			await expect(adminDrawer.getByText("暂无历史会话")).toBeVisible({
				timeout: 15_000,
			});
			await adminDrawer.locator('button[aria-label="新建会话"]').click();
			await askAndWaitDone(adminPage, "部署指南中的混合检索要求是什么？");
			await expect(
				adminDrawer.getByRole("button", {
					name: /查看引用 1：deploy-guide\.md/,
				}),
			).toBeVisible();

			await adminContext.close();
			// 同一标签页登出再登录，不能复用前一位管理员的问答历史。
			await page.goto("/files");
			const founderDrawer = await openAiDrawer(page);
			await founderDrawer.getByLabel("历史会话").click();
			await expect(
				founderDrawer.getByText(scopedFolderName).first(),
			).toBeVisible();
			await page.getByRole("button", { name: "账户菜单" }).click();
			await page.getByRole("menuitem", { name: "退出登录" }).click();
			await page.waitForURL(/\/login/);
			await page.getByLabel("用户名或邮箱").fill(normalEmail);
			await page.getByLabel("密码", { exact: true }).fill(normalPass);
			await page.getByRole("button", { name: "登录", exact: true }).click();
			await page.waitForURL("**/files");
			const switched = await openAiDrawer(page);
			await switched.getByLabel("历史会话").click();
			await expect(switched.getByText(scopedFolderName)).toHaveCount(0);
			await expect(
				switched.getByText(/部署指南中的混合检索要求/).first(),
			).toBeVisible();
			await switched.getByRole("button", { name: /删除会话/ }).click();
			const confirm = page.getByRole("dialog", { name: "删除问答会话" });
			await expect(confirm.getByText(/无法恢复/)).toBeVisible();
			await confirm.getByRole("button", { name: "永久删除" }).click();
			await expect(switched.getByText("暂无历史会话")).toBeVisible();

			// 7c. 匿名分享访问者页面 /s/<token> 无任何 AI 入口且接口 401
			const anonContext = await browser.newContext();
			const anonPage = await anonContext.newPage();
			await anonPage.goto(`/s/${shareRes.token}`);
			await expect(anonPage.getByText("deploy-guide.md").first()).toBeVisible({
				timeout: 20_000,
			});
			await expect(
				anonPage.getByRole("button", { name: /AI 问答/ }),
			).toHaveCount(0);
			await expect(
				anonPage.getByRole("dialog", { name: "AI 问答抽屉" }),
			).toHaveCount(0);

			const anonStreamStatus = await anonPage.evaluate(async (url) => {
				const res = await fetch(url, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ question: "测试未登录访问" }),
				});
				return res.status;
			}, `${API_URL}/data/ai/chat/stream`);
			expect(anonStreamStatus).toBe(401);

			await anonContext.close();
		});
	});
