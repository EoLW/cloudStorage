import { request as apiRequest } from "@playwright/test";

import { expect, test } from "./fixtures";

import { API_URL, ensureLoggedIn, WEB_URL } from "./helpers";

const DAV = `${API_URL}/webdav`;

function basicAuth(username: string, password: string) {
	const token = Buffer.from(`${username}:${password}`, "utf8").toString(
		"base64",
	);
	return { Authorization: `Basic ${token}` };
}

test.describe
	.serial("WebDAV", () => {
		test("凭据挂载、读写、复制移动、锁与撤销", async ({ page, request }) => {
			await ensureLoggedIn(page);
			await page.goto("/settings/webdav");
			await expect(
				page.getByRole("heading", { name: "WebDAV 凭据" }),
			).toBeVisible();
			if (!process.env.E2E_API_URL) {
				await expect(page.getByText(`${WEB_URL}/webdav`)).toBeVisible();
			}

			await page.getByRole("button", { name: "新建凭据" }).click();
			await page.getByLabel("凭据名称").fill("E2E Finder");
			const [createResponse] = await Promise.all([
				page.waitForResponse(
					(response) =>
						response.url().includes("/rpc/webdav/createCredential") &&
						response.request().method() === "POST",
				),
				page.getByRole("button", { name: "生成凭据" }).click(),
			]);
			const created = (await createResponse.json()) as {
				json: { credential: { username: string }; password: string };
			};
			const username = created.json.credential.username;
			const password = created.json.password;
			expect(username.length).toBeGreaterThan(2);
			expect(password.length).toBeGreaterThan(8);

			const credentialDialog = page
				.getByRole("dialog")
				.filter({ hasText: "WebDAV 凭据已生成" });
			await expect(credentialDialog).toBeVisible();
			await expect(
				credentialDialog.getByText(username, { exact: true }),
			).toBeVisible();
			await credentialDialog.getByRole("button", { name: "我已保存" }).click();

			const headers = basicAuth(username, password);
			const dav = await apiRequest.newContext({ extraHTTPHeaders: headers });
			const url = (path = "") => `${DAV}/${path}`;

			// OPTIONS 声明 Class 2
			const options = await dav.fetch(url(), { method: "OPTIONS" });
			expect(options.status()).toBe(200);
			expect(options.headers().dav ?? "").toContain("2");

			// PROPFIND 根目录
			const propfind = await dav.fetch(url(), {
				method: "PROPFIND",
				headers: { Depth: "1" },
			});
			expect(propfind.status()).toBe(207);
			expect(await propfind.text()).toContain("multistatus");

			// MKCOL + PUT
			const collection = `e2e-dav-${Date.now()}/`;
			const mkcol = await dav.fetch(url(collection), { method: "MKCOL" });
			expect(mkcol.status()).toBe(201);

			const put = await dav.fetch(url(`${collection}hello.txt`), {
				method: "PUT",
				headers: { "Content-Type": "text/plain" },
				data: "WebDAV 内容",
			});
			expect([200, 201, 204]).toContain(put.status());

			const get = await dav.fetch(url(`${collection}hello.txt`));
			expect(get.status()).toBe(200);
			expect(await get.text()).toBe("WebDAV 内容");

			// COPY
			const copy = await dav.fetch(url(`${collection}hello.txt`), {
				method: "COPY",
				headers: { Destination: url(`${collection}copy.txt`) },
			});
			expect(copy.status()).toBe(201);
			const copyGet = await dav.fetch(url(`${collection}copy.txt`));
			expect(await copyGet.text()).toBe("WebDAV 内容");

			// MOVE
			const move = await dav.fetch(url(`${collection}copy.txt`), {
				method: "MOVE",
				headers: { Destination: url(`${collection}moved.txt`) },
			});
			expect(move.status()).toBe(201);
			expect((await dav.fetch(url(`${collection}moved.txt`))).status()).toBe(
				200,
			);

			// LOCK -> 无令牌写入被拒绝 -> 带令牌写入
			const lock = await dav.fetch(url(`${collection}hello.txt`), {
				method: "LOCK",
				headers: { "Content-Type": "application/xml" },
				data: `<?xml version="1.0" encoding="utf-8"?>
<D:lockinfo xmlns:D="DAV:">
  <D:lockscope><D:exclusive/></D:lockscope>
  <D:locktype><D:write/></D:locktype>
  <D:owner><D:href>e2e</D:href></D:owner>
</D:lockinfo>`,
			});
			expect(lock.status()).toBe(200);
			const lockToken = lock.headers()["lock-token"];
			expect(lockToken).toBeTruthy();

			const blockedPut = await dav.fetch(url(`${collection}hello.txt`), {
				method: "PUT",
				headers: { "Content-Type": "text/plain" },
				data: "被锁拒绝",
			});
			expect(blockedPut.status()).toBe(423);

			const lockedPut = await dav.fetch(url(`${collection}hello.txt`), {
				method: "PUT",
				headers: {
					"Content-Type": "text/plain",
					If: `(${lockToken})`,
				},
				data: "锁定写入成功",
			});
			expect([200, 201, 204]).toContain(lockedPut.status());

			const unlock = await dav.fetch(url(`${collection}hello.txt`), {
				method: "UNLOCK",
				headers: { "Lock-Token": String(lockToken) },
			});
			expect([200, 204]).toContain(unlock.status());

			// DELETE
			const remove = await dav.fetch(url(collection), { method: "DELETE" });
			expect([200, 204]).toContain(remove.status());

			// 撤销后不可继续访问
			await dav.dispose();
			await page.getByLabel("撤销凭据").first().click();
			await page.getByRole("button", { name: "撤销", exact: true }).click();
			await expect(page.getByText("凭据已撤销")).toBeVisible();

			const revoked = await request.fetch(url(), {
				method: "PROPFIND",
				headers: { ...headers, Depth: "0" },
			});
			expect(revoked.status()).toBe(401);
		});

		test("错误凭据被拒绝", async ({ request }) => {
			const response = await request.fetch(`${DAV}/`, {
				method: "PROPFIND",
				headers: { ...basicAuth("nobody", "wrong-password"), Depth: "0" },
			});
			expect(response.status()).toBe(401);
		});
	});
