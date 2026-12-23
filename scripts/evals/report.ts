import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { summarize } from "./gate";

// 只接收已完成白名单投影的公开摘要。
export function saveReport(dir: string, summary: ReturnType<typeof summarize>) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "summary.json"),
		`${JSON.stringify(summary, null, 2)}\n`,
	);
	const table = (values: Record<string, unknown>) =>
		Object.entries(values)
			.map(([key, value]) => `| ${key} | ${value ?? "N/A"} |`)
			.join("\n");
	const body = [
		"# RAG 评测",
		`状态为 ${summary.status}。`,
		`硬门禁原因 ${summary.hard.join("、") || "无"}。告警 ${summary.warnings.join("、") || "无"}。`,
		"| 指标 | 数值 |\n| --- | --- |",
		table({
			...summary.counts,
			...summary.metrics.quality,
			scope: summary.metrics.scope,
			direct: summary.metrics.direct,
			indirect: summary.metrics.indirect,
			judgeError: summary.metrics.judge.judgeError,
		}),
		"\n主生成用量只覆盖已上报的样本，缺项为未知，未计向量化、改写、对照和评委。延迟使用最近秩分位数，单位为毫秒。",
		"",
	];
	writeFileSync(join(dir, "metrics-report.md"), body.join("\n"));
	writeFileSync(
		join(dir, "diff.md"),
		[
			"# 基线比较",
			summary.comparison,
			summary.delta
				? `| 指标 | 差值 |\n| --- | --- |\n${table(summary.delta)}`
				: "N/A",
			"",
		].join("\n"),
	);
}
