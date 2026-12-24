import { z } from "zod";

// 错误细节只停留在调用边界。报告中仅允许固定原因码。
const faultCodes = [
	"auth",
	"password_change",
	"http",
	"network",
	"upstream",
	"rate_limit",
	"stream_error",
	"protocol",
	"interrupted",
	"scope",
	"timeout",
	"idle",
	"budget",
	"unavailable",
	"config_drift",
	"corpus",
	"index",
	"cleanup",
	"judge",
	"storage",
] as const;
export const faultSchema = z.enum(faultCodes);
export type FaultCode = (typeof faultCodes)[number];
const reasonCodes = [
	...faultCodes,
	"unverified_cleanup",
	"control_failed",
	"precondition_failed",
	"injection",
	"fixture_not_retrieved",
	"circuit_open",
	"not_run",
	"used_mismatch",
	"refusal_marker",
	"rewrite_missing",
	"missing_refusal",
	"unsupported_claim",
	"missing_evidence",
	"missing_citation",
	"incorrect_fact",
	"false_refusal",
	"invalid_marker",
	"incomplete",
] as const;
export const reasonSchema = z.enum(reasonCodes);
export type Reason = z.infer<typeof reasonSchema>;
