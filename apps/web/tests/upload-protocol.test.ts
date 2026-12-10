import { describe, expect, it } from "vitest";

import { parseUploadErrorBody } from "../src/lib/upload-protocol";

describe("parseUploadErrorBody", () => {
	it("识别上传模块的稳定错误码，并取服务端消息作为提示", () => {
		const cases: Array<[string, string]> = [
			["task_not_found", "上传任务不存在"],
			["forbidden", "无权操作该上传任务"],
			["status_not_allowed", "上传任务已暂停，不能写入分片"],
			["lease_lost", "租约已失效，请重新获取"],
			["offset_conflict", "上传偏移量与服务器记录不一致"],
			["temp_missing", "服务器临时分片已丢失，请重新开始上传"],
			["read_only", "同步进行中，暂不允许上传"],
			["quota_exceeded", "存储空间不足"],
			["invalid_part", "分片校验失败，请重试"],
		];
		for (const [code, message] of cases) {
			expect(
				parseUploadErrorBody(JSON.stringify({ error: code, message })),
			).toEqual({ code, message });
		}
	});

	it("不是 JSON 时返回 null，调用方退回原文", () => {
		expect(parseUploadErrorBody("服务器临时分片已丢失")).toBeNull();
		expect(parseUploadErrorBody("<html>gateway error</html>")).toBeNull();
		expect(parseUploadErrorBody("")).toBeNull();
	});

	it("错误码未知时返回 null，不把框架错误当成上传错误", () => {
		expect(
			parseUploadErrorBody(
				JSON.stringify({
					error: "CONFLICT",
					message: "上传偏移量与服务器记录不一致",
				}),
			),
		).toBeNull();
		expect(
			parseUploadErrorBody(JSON.stringify({ message: "只有消息没有错误码" })),
		).toBeNull();
	});

	it("结构不符时返回 null：数组、字符串与空值都不算错误体", () => {
		expect(parseUploadErrorBody("[]")).toBeNull();
		expect(parseUploadErrorBody('"lease_lost"')).toBeNull();
		expect(parseUploadErrorBody("null")).toBeNull();
	});

	it("已知码缺少可读消息时退回原文", () => {
		const raw = JSON.stringify({ error: "lease_lost" });
		expect(parseUploadErrorBody(raw)).toEqual({
			code: "lease_lost",
			message: raw,
		});
	});
});
