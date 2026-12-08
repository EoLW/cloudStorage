import { randomBytes } from "node:crypto";

import {
	generateNumericOtp,
	hashOtp,
	OTP_TTL_MS,
} from "@cloudstorage/api/lib/otp";
import {
	adminInvites,
	createDb,
	eq,
	passwordResetTokens,
	user,
} from "@cloudstorage/db";

import { ENV } from "../src/env.server";

const BASE = process.env.BASE_URL ?? "http://127.0.0.1:3000";
const FOUNDER_PASSWORD = process.env.FOUNDER_PASSWORD ?? "SmokeTest!2345";

type Client = {
	rpc: <T>(path: string, input: unknown) => Promise<T>;
	cookie: () => string;
};

function createClient(): Client {
	const cookies = new Map<string, string>();
	const cookie = () =>
		[...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
	return {
		cookie,
		async rpc<T>(path: string, input: unknown): Promise<T> {
			const response = await fetch(`${BASE}/rpc/${path}`, {
				method: "POST",
				headers: { "content-type": "application/json", cookie: cookie() },
				body: JSON.stringify({ json: input }),
			});
			const values =
				typeof response.headers.getSetCookie === "function"
					? response.headers.getSetCookie()
					: [];
			for (const value of values) {
				const [pair] = value.split(";");
				if (!pair) continue;
				const index = pair.indexOf("=");
				if (index <= 0) continue;
				const name = pair.slice(0, index);
				const valuePart = pair.slice(index + 1);
				if (valuePart) cookies.set(name, valuePart);
				else cookies.delete(name);
			}
			const text = await response.text();
			if (!response.ok) throw new Error(`${path} ${response.status}: ${text}`);
			return (JSON.parse(text) as { json: T }).json;
		},
	};
}

function step(message: string): void {
	console.log(`✓ ${message}`);
}

async function main(): Promise<void> {
	const founder = createClient();
	await founder.rpc("auth/login", {
		identifier: "endmyworld",
		password: FOUNDER_PASSWORD,
	});
	step("创始人登录");

	const inviteEmail = `invite-${Date.now()}@example.com`;
	const invite = await founder.rpc<{
		temporaryPassword?: string;
		inviteId: string;
	}>("admin/invite", { email: inviteEmail, name: "待转移管理员" });
	if (!invite.temporaryPassword)
		throw new Error("未配置 SMTP 时应返回临时密码");
	const admins = await founder.rpc<{
		items: { id: string; email: string; role: string }[];
	}>("admin/list", {});
	const created = admins.items.find((item) => item.email === inviteEmail);
	if (!created) throw new Error("邀请管理员未创建");
	step(`邀请创建临时密码管理员 ${created.id}`);

	const invitee = createClient();
	const inviteLogin = await invitee.rpc<{ mustChangePassword: boolean }>(
		"auth/login",
		{
			identifier: inviteEmail,
			password: invite.temporaryPassword,
		},
	);
	if (!inviteLogin.mustChangePassword) throw new Error("临时密码应要求改密");
	await invitee.rpc("auth/changePassword", {
		currentPassword: invite.temporaryPassword,
		newPassword: "TempAdmin!2345",
	});
	const inviteeClient = createClient();
	await inviteeClient.rpc("auth/login", {
		identifier: inviteEmail,
		password: "TempAdmin!2345",
	});
	step("临时密码登录、改密、重新登录");

	let forbidden = false;
	try {
		await inviteeClient.rpc("audit/list", { limit: 5 });
	} catch (error) {
		forbidden = String((error as Error).message).includes("403");
	}
	if (!forbidden) throw new Error("普通管理员不应能读取审计");
	step("普通管理员读取审计被拒绝");

	await founder.rpc("admin/transferFounder", {
		userId: created.id,
		password: FOUNDER_PASSWORD,
		confirm: true,
	});
	step("创始人身份转移成功");

	const newFounder = createClient();
	await newFounder.rpc("auth/login", {
		identifier: inviteEmail,
		password: "TempAdmin!2345",
	});
	const afterTransfer = await newFounder.rpc<{
		items: { id: string; role: string }[];
	}>("admin/list", {});
	const roles = new Map(
		afterTransfer.items.map((item) => [item.id, item.role]),
	);
	if (roles.get(created.id) !== "founder") throw new Error("新创始人角色错误");
	const originalFounder = afterTransfer.items.find(
		(item) => item.id !== created.id,
	);
	if (!originalFounder || originalFounder.role !== "admin") {
		throw new Error("原创始人未降级");
	}
	step("转移后角色正确，原创始人降级为普通管理员");

	await newFounder.rpc("admin/transferFounder", {
		userId: originalFounder.id,
		password: "TempAdmin!2345",
		confirm: true,
	});
	const restored = createClient();
	await restored.rpc("auth/login", {
		identifier: "endmyworld",
		password: FOUNDER_PASSWORD,
	});
	step("创始人身份转回原账号");

	const db = createDb({ DATABASE_URL: ENV.DATABASE_URL });
	try {
		const founderRow = await db
			.select()
			.from(user)
			.where(eq(user.username, "endmyworld"))
			.limit(1);
		const target = founderRow[0];
		if (!target) throw new Error("找不到创始人");
		const resetId = `prt_${randomBytes(8).toString("hex")}`;
		const resetCode = generateNumericOtp();
		const resetNow = new Date();
		await db.insert(passwordResetTokens).values({
			id: resetId,
			userId: target.id,
			email: target.email,
			tokenHash: hashOtp({
				secret: ENV.BETTER_AUTH_SECRET,
				purpose: "password_reset",
				email: target.email,
				recordId: resetId,
				code: resetCode,
			}),
			expiresAt: new Date(resetNow.getTime() + OTP_TTL_MS.password_reset),
			createdAt: resetNow,
		});
		const anonymous = createClient();
		await anonymous.rpc("auth/resetPassword", {
			email: target.email,
			code: resetCode,
			newPassword: "ResetFlow!2345",
		});
		await anonymous.rpc("auth/login", {
			identifier: "endmyworld",
			password: "ResetFlow!2345",
		});
		step("一次性重置验证码修改密码并重新登录");

		const reused = await anonymous
			.rpc("auth/resetPassword", {
				email: target.email,
				code: resetCode,
				newPassword: "Another!2345",
			})
			.then(() => false)
			.catch(() => true);
		if (!reused) throw new Error("重置验证码应只能使用一次");
		step("重置验证码不可重复使用");

		const inviteEmailAddr = `accept-${Date.now()}@example.com`;
		const inviteId = `invite_${randomBytes(8).toString("hex")}`;
		const inviteCode = generateNumericOtp();
		const inviteNow = new Date();
		await db.insert(adminInvites).values({
			id: inviteId,
			email: inviteEmailAddr,
			name: "邀请接受测试",
			tokenHash: hashOtp({
				secret: ENV.BETTER_AUTH_SECRET,
				purpose: "admin_invite",
				email: inviteEmailAddr,
				recordId: inviteId,
				code: inviteCode,
			}),
			expiresAt: new Date(inviteNow.getTime() + OTP_TTL_MS.admin_invite),
			createdById: target.id,
			createdAt: inviteNow,
		});
		const accepted = await anonymous.rpc<{ user: { username: string } }>(
			"auth/acceptInvite",
			{
				email: inviteEmailAddr,
				code: inviteCode,
				username: `accepted${Date.now().toString().slice(-5)}`,
				password: "Accepted!2345",
				name: "邀请接受测试",
			},
		);
		if (!accepted.user.username) throw new Error("接受邀请失败");
		step(`接受邀请创建管理员 ${accepted.user.username}`);

		// 恢复创始人初始密码状态，便于后续 e2e 使用默认凭据。
		await db
			.delete(passwordResetTokens)
			.where(eq(passwordResetTokens.userId, target.id));
	} finally {
		await (db.$client as { end?: () => Promise<void> })
			.end?.()
			.catch(() => undefined);
	}

	const openapi = await fetch(`${BASE}/api-reference`);
	if (!openapi.ok) throw new Error(`OpenAPI 页面不可用 ${openapi.status}`);
	step(`OpenAPI 页面 ${openapi.status}`);

	const health = await createClient().rpc<string>("health/healthCheck", {});
	if (health !== "OK") throw new Error("health.healthCheck 异常");
	step("oRPC health.healthCheck 返回 OK");

	console.log("\n认证与治理流程测试全部通过");
	console.log(
		"提示：创始人密码现在为 ResetFlow!2345，交付前会重新安装恢复默认凭据。",
	);
}

await main();
