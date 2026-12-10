import { describe, expect, it } from "vitest";

import {
	parseUploadErrorBody,
	parseUploadErrorCode,
	readUploadErrorCode,
	UploadRequestError,
} from "../src/lib/upload-protocol";

describe("parseUploadErrorCode", () => {
	it("识别上传模块的稳定错误码", () => {
		const codes = [
			"task_not_found",
			"forbidden",
			"status_not_allowed",
			"lease_lost",
			"offset_conflict",
			"temp_missing",
			"read_only",
			"quota_exceeded",
			"invalid_part",
		];
		for (const code of codes) {
			expect(
				parseUploadErrorCode(
					JSON.stringify({ error: code, message: "可读的失败原因" }),
				),
			).toBe(code);
		}
	});

	it("不是 JSON 时返回 null，调用方退回原文", () => {
		expect(parseUploadErrorCode("服务器临时分片已丢失")).toBeNull();
		expect(parseUploadErrorCode("<html>gateway error</html>")).toBeNull();
		expect(parseUploadErrorCode("")).toBeNull();
	});

	it("错误码未知时返回 null，不把框架错误当成上传错误", () => {
		expect(
			parseUploadErrorCode(
				JSON.stringify({
					error: "CONFLICT",
					message: "上传偏移量与服务器记录不一致",
				}),
			),
		).toBeNull();
		expect(
			parseUploadErrorCode(JSON.stringify({ message: "只有消息没有错误码" })),
		).toBeNull();
	});

	it("结构不符时返回 null：数组、字符串与空值都不算错误体", () => {
		expect(parseUploadErrorCode("[]")).toBeNull();
		expect(parseUploadErrorCode('"lease_lost"')).toBeNull();
		expect(parseUploadErrorCode("null")).toBeNull();
	});
});

describe("parseUploadErrorBody", () => {
	it("同时取出稳定错误码与可读 message", () => {
		expect(
			parseUploadErrorBody(
				JSON.stringify({
					error: "read_only",
					message: "文件空间正在同步，暂时处于只读状态",
				}),
			),
		).toEqual({
			code: "read_only",
			message: "文件空间正在同步，暂时处于只读状态",
		});
	});

	it("message 缺失、非字符串或空白时只保留错误码", () => {
		expect(
			parseUploadErrorBody(JSON.stringify({ error: "lease_lost" })),
		).toEqual({ code: "lease_lost", message: null });
		expect(
			parseUploadErrorBody(
				JSON.stringify({ error: "lease_lost", message: "   " }),
			),
		).toEqual({ code: "lease_lost", message: null });
		expect(
			parseUploadErrorBody(
				JSON.stringify({ error: "lease_lost", message: 42 }),
			),
		).toEqual({ code: "lease_lost", message: null });
	});

	it("非 JSON、结构不符或码未知时返回 null，调用方退回原文", () => {
		expect(parseUploadErrorBody("服务器临时分片已丢失")).toBeNull();
		expect(parseUploadErrorBody("[]")).toBeNull();
		expect(
			parseUploadErrorBody(
				JSON.stringify({ error: "CONFLICT", message: "偏移量不一致" }),
			),
		).toBeNull();
	});
});

describe("readUploadErrorCode", () => {
	it("读取控制面错误 data.uploadCode 与数据面 UploadRequestError", () => {
		expect(
			readUploadErrorCode({ data: { uploadCode: "quota_exceeded" } }),
		).toBe("quota_exceeded");
		expect(
			readUploadErrorCode(new UploadRequestError("lease_lost", "租约失效")),
		).toBe("lease_lost");
	});

	it("未知码、缺失 data 或非对象错误返回 null", () => {
		expect(
			readUploadErrorCode({ data: { uploadCode: "not_a_code" } }),
		).toBeNull();
		expect(readUploadErrorCode({ data: null })).toBeNull();
		expect(readUploadErrorCode(new Error("boom"))).toBeNull();
		expect(readUploadErrorCode("quota_exceeded")).toBeNull();
	});
});
