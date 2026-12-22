import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

import { type Database, driveNodes, eq } from "@cloudstorage/db";

import type { StorageService } from "../context";
import { readObjectByKey } from "./content";
import { findActivePlacement } from "./placement";

let sharpModule: Promise<typeof import("sharp")> | undefined;

async function loadSharp() {
	sharpModule ??= import("sharp").catch((cause) => {
		throw new Error(
			`无法加载缩略图依赖 sharp，请运行 bun install --frozen-lockfile 并检查当前平台的可选依赖 @img/sharp-${process.platform}-${process.arch}。`,
			{ cause },
		);
	});
	return (await sharpModule).default;
}

export type ThumbnailSkipReason =
	| "node_missing"
	| "deleted"
	| "not_file"
	| "not_image"
	| "svg"
	| "placement_missing";

export type ThumbnailResult =
	| { status: "generated"; path: string }
	| { status: "skipped"; reason: ThumbnailSkipReason };

/** 缩略图资格：仅非 SVG 的图片 MIME；文件空间的入队判断与缩略图生成共用这一份规则。 */
export function isThumbnailEligible(
	mimeType: string | null | undefined,
): boolean {
	return Boolean(
		mimeType?.startsWith("image/") && mimeType !== "image/svg+xml",
	);
}

/** 缩略图落盘路径：`<storage.rootDir>/.thumbnails/<nodeId>.webp`。 */
export function thumbnailPathFor(rootDir: string, nodeId: string): string {
	return join(rootDir, ".thumbnails", `${nodeId}.webp`);
}

/**
 * 后台缩略图生成：不存在/已删除/非文件/非图片/SVG/无活跃放置直接跳过且不抛错；
 * 源对象读取失败归为 object_read_failed；图片处理失败清理临时文件后抛出。
 */
export async function generateThumbnail(
	db: Database,
	storage: StorageService,
	nodeId: string,
): Promise<ThumbnailResult> {
	const rows = await db
		.select()
		.from(driveNodes)
		.where(eq(driveNodes.id, nodeId))
		.limit(1);
	const node = rows[0];
	if (!node) return { status: "skipped", reason: "node_missing" };
	if (node.deletedAt) return { status: "skipped", reason: "deleted" };
	if (node.type !== "file") return { status: "skipped", reason: "not_file" };
	const mimeType = node.mimeType;
	if (!mimeType?.startsWith("image/")) {
		return { status: "skipped", reason: "not_image" };
	}
	if (mimeType === "image/svg+xml") {
		return { status: "skipped", reason: "svg" };
	}
	const found = await findActivePlacement(db, nodeId);
	if (!found) return { status: "skipped", reason: "placement_missing" };

	const sharp = await loadSharp();
	const object = await readObjectByKey(
		db,
		storage,
		found.connection.id,
		found.placement.objectKey,
	);
	const thumbDir = join(storage.rootDir, ".thumbnails");
	await mkdir(thumbDir, { recursive: true });
	const target = thumbnailPathFor(storage.rootDir, nodeId);
	const temporary = `${target}.tmp-${randomUUID()}`;
	try {
		await pipeline(
			object.stream,
			sharp()
				.rotate()
				.resize({ width: 320, height: 320, fit: "inside" })
				.webp({ quality: 78 }),
			createWriteStream(temporary),
		);
		await rename(temporary, target);
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => undefined);
		throw error;
	}
	return { status: "generated", path: target };
}
