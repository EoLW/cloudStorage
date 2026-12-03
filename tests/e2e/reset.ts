import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import pg from "pg";

const root = process.cwd();
const envText = readFileSync(join(root, "apps/server/.env"), "utf8");
for (const line of envText.split(/\r?\n/)) {
	const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
	if (match?.[1] && !process.env[match[1]]) {
		process.env[match[1]] = match[2] ?? "";
	}
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

const founder = await client.query(
	"select id from \"user\" where role = 'founder' order by created_at asc limit 1",
);
const founderId = founder.rows[0]?.id as string | undefined;
if (!founderId) {
	throw new Error("未找到创始人管理员，请先运行 bun run setup -- install");
}

await client.query("delete from session");
await client.query("delete from admin_invites");
await client.query("delete from webdav_credentials");
await client.query("delete from admin_favorites");
await client.query("delete from admin_recent_items");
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
await client.query(
	"delete from \"user\" where id <> $1 and role <> 'founder'",
	[founderId],
);

const storageRoot = process.env.STORAGE_ROOT || join(root, "storage");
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
		"endmyworld",
		"--password",
		"E2eReset12345",
	],
	{ cwd: root, stdio: "inherit", shell: process.platform === "win32" },
);

console.log("[e2e] 已重置创始人密码、会话与文件空间");
