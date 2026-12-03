import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, rm, stat } from "node:fs/promises";
import { resolve } from "node:path";

import { driveNodes, inArray } from "@cloudstorage/db";

import type { Context } from "../context";
import { collectSubtreeIds, getChildren } from "./nodes";
import { revokeSharesForNodes } from "./objects";

export function uploadsDir(rootDir: string): string {
	return resolve(rootDir, ".uploads");
}

export function tempUploadPath(rootDir: string, taskId: string): string {
	const dir = uploadsDir(rootDir);
	const target = resolve(dir, `${taskId}.part`);
	if (!target.startsWith(dir)) throw new Error("上传临时路径越界");
	return target;
}

export async function ensureUploadsDir(rootDir: string): Promise<void> {
	await mkdir(uploadsDir(rootDir), { recursive: true });
}

export async function removeTempUpload(
	rootDir: string,
	taskId: string,
): Promise<void> {
	await rm(tempUploadPath(rootDir, taskId), { force: true }).catch(
		() => undefined,
	);
}

export async function fileSize(path: string): Promise<number> {
	try {
		const info = await stat(path);
		return info.size;
	} catch {
		return 0;
	}
}

export async function sha256File(path: string): Promise<string> {
	const hash = createHash("sha256");
	await new Promise<void>((resolvePromise, reject) => {
		const stream = createReadStream(path);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("end", () => resolvePromise());
		stream.on("error", reject);
	});
	return hash.digest("hex");
}

export async function softDeleteNode(
	context: Context,
	nodeId: string,
): Promise<void> {
	const subtree = await collectSubtreeIds(context.db, [nodeId]);
	const now = new Date();
	await context.db
		.update(driveNodes)
		.set({
			deletedAt: now,
			trashBatchId: `overwrite_${now.getTime()}`,
			updatedAt: now,
		})
		.where(inArray(driveNodes.id, subtree));
	await revokeSharesForNodes(context.db, subtree);
}

export async function findSiblingByName(
	context: Context,
	parentId: string | null,
	normalized: string,
) {
	const siblings = await getChildren(context.db, parentId);
	return siblings.find((row) => row.nameNormalized === normalized) ?? null;
}
