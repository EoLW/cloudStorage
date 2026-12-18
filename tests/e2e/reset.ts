import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";

import pg from "pg";

import { loadRootEnv, resolveStorageRoot } from "./root-env";

const FOUNDER_EMAIL = "cyx.emw@qq.com";

const root = process.cwd();
loadRootEnv(root);

if (!process.env.DATABASE_URL) {
	throw new Error("未在根目录 .env 或当前环境中找到 DATABASE_URL");
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

const founder = await client.query(
	"select id, username from \"user\" where role = 'founder' order by created_at asc limit 1",
);
const founderId = founder.rows[0]?.id as string | undefined;
const founderUsername = founder.rows[0]?.username as string | undefined;
if (!founderId || !founderUsername) {
	throw new Error("未找到创始人管理员，请先运行 bun run setup -- install");
}

await client.query("delete from session");
await client.query("delete from verification");
await client.query("delete from password_reset_tokens");
await client.query("delete from email_verification_tokens");
await client.query("delete from admin_invites");
await client.query("delete from webdav_credentials");
await client.query("delete from mcp_credentials");
await client.query("delete from admin_favorites");
await client.query("delete from admin_recent_items");
await client.query("delete from ai_chat_messages");
await client.query("delete from ai_chat_sessions");
await client.query("delete from ai_document_chunks");
await client.query("delete from ai_document_indexes");
await client.query("delete from share_links");
await client.query("delete from upload_parts");
await client.query("delete from upload_tasks");
await client.query("delete from sync_items");
await client.query("delete from sync_tasks");
await client.query("delete from archive_tasks");
await client.query("delete from object_placements");
await client.query("delete from drive_nodes");
await client.query("delete from storage_connections where is_default = false");
await client.query("delete from audit_logs");
await client.query("delete from app_settings");
await client.query(
	"delete from \"user\" where id <> $1 and role <> 'founder'",
	[founderId],
);
await client.query(
	'update "user" set email = $2, email_verified = true, must_change_password = false, updated_at = now() where id = $1',
	[founderId, FOUNDER_EMAIL],
);

const storageRoot = resolveStorageRoot(root);
rmSync(storageRoot, { recursive: true, force: true });
mkdirSync(storageRoot, { recursive: true });

await client.end();

execFileSync(
	"bun",
	[
		"run",
		"setup",
		"--",
		"admin:password",
		founderUsername,
		"--password",
		"E2eReset12345",
	],
	{ cwd: root, stdio: "inherit", shell: process.platform === "win32" },
);

console.log("[e2e] 已重置创始人账号、OTP/配置表、会话与文件空间");
