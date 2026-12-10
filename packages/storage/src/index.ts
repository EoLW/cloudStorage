import { LocalStorageAdapter } from "./local";
import { S3StorageAdapter } from "./s3";
import type { StorageAdapter, StorageConnectionConfig } from "./types";

export * from "./crypto";
export * from "./hash-file";
export * from "./keys";
export * from "./local";
export * from "./s3";
export * from "./secret-box";
export * from "./types";

export function createStorageAdapter(
	config: StorageConnectionConfig,
): StorageAdapter {
	if (config.type === "local") {
		if (!config.rootDir) throw new Error("本地存储缺少根目录配置");
		return new LocalStorageAdapter({ rootDir: config.rootDir });
	}
	return new S3StorageAdapter(config);
}

export function isCloudType(type: string): type is "s3" | "cos" | "oss" {
	return type === "s3" || type === "cos" || type === "oss";
}
