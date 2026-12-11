import { readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";

import { REPO_ROOT } from "./harness";

/**
 * 工作流契约测试共用的 YAML 读取与断言辅助（仅测试使用）。
 *
 * 两个工作流测试文件都解析真实 YAML 并做结构断言；这里集中放类型与只读
 * helper，避免同一套 load/steps/run 逻辑重复维护。不导入 scripts/ 实现模块。
 */

export const WORKFLOWS_DIR = join(REPO_ROOT, ".github", "workflows");

export interface WorkflowStep {
	id?: string;
	name?: string;
	uses?: string;
	run?: string;
	shell?: string;
	if?: string;
	env?: Record<string, string>;
	with?: Record<string, unknown>;
	"continue-on-error"?: boolean;
}

export interface WorkflowService {
	image?: string;
	env?: Record<string, string>;
	ports?: string[];
	options?: string;
}

export interface WorkflowJob {
	name?: string;
	uses?: string;
	with?: Record<string, unknown>;
	if?: string;
	needs?: string[] | string;
	"runs-on"?: string;
	"timeout-minutes"?: number;
	"continue-on-error"?: boolean;
	permissions?: Record<string, string>;
	env?: Record<string, string>;
	concurrency?: { group?: string; "cancel-in-progress"?: boolean };
	services?: Record<string, WorkflowService>;
	steps?: WorkflowStep[];
}

export interface Workflow {
	name?: string;
	on?: Record<string, unknown>;
	permissions?: Record<string, string>;
	concurrency?: { group?: string; "cancel-in-progress"?: boolean };
	env?: Record<string, string>;
	jobs?: Record<string, WorkflowJob>;
}

export interface LoadedWorkflow {
	file: string;
	raw: string;
	workflow: Workflow;
}

/** 读取并解析一个工作流文件；路径相对 `.github/workflows`。 */
export function loadWorkflow(file: string): LoadedWorkflow {
	const raw = readFileSync(join(WORKFLOWS_DIR, file), "utf8");
	return { file, raw, workflow: parse(raw) as Workflow };
}

/** 取工作流的全部 job，缺失时直接报错。 */
export function jobsOf(loaded: LoadedWorkflow): Record<string, WorkflowJob> {
	const jobs = loaded.workflow.jobs;
	if (!jobs) {
		throw new Error(`${loaded.file} 没有 jobs`);
	}
	return jobs;
}

/** 取某个 job 的步骤，job 不存在时直接报错。 */
export function stepsOf(
	loaded: LoadedWorkflow,
	jobName: string,
): WorkflowStep[] {
	const job = jobsOf(loaded)[jobName];
	if (!job) {
		throw new Error(`${loaded.file} 缺少 job：${jobName}`);
	}
	return job.steps ?? [];
}

/** 取工作流全部 job 的全部步骤。 */
export function allSteps(loaded: LoadedWorkflow): WorkflowStep[] {
	return Object.values(jobsOf(loaded)).flatMap((job) => job.steps ?? []);
}

/** 一个步骤的可搜索文本：run 命令、uses 引用与 with 参数。 */
export function stepText(step: WorkflowStep): string {
	return [step.run, step.uses, JSON.stringify(step.with ?? {})]
		.filter(Boolean)
		.join("\n");
}

/** 找到第一个包含指定文本的步骤下标；找不到返回 -1。 */
export function indexOfStepContaining(
	steps: readonly WorkflowStep[],
	needle: string,
): number {
	return steps.findIndex((step) => stepText(step).includes(needle));
}

/** 按谓词查找第一个步骤。 */
export function findStep(
	steps: readonly WorkflowStep[],
	predicate: (step: WorkflowStep) => boolean,
): WorkflowStep | undefined {
	return steps.find(predicate);
}

/** 拼接一组步骤的所有 `run` 命令（保留换行）。 */
export function runCommands(steps: readonly WorkflowStep[]): string {
	return steps
		.map((step) => step.run ?? "")
		.filter(Boolean)
		.join("\n");
}

/** 拼接一个工作流全部步骤的 `run` 命令。 */
export function allRunCommands(loaded: LoadedWorkflow): string {
	return runCommands(allSteps(loaded));
}

/** 把 `needs` 规范化为数组。 */
export function needsList(job: WorkflowJob): string[] {
	const needs = job.needs;
	if (!needs) return [];
	return Array.isArray(needs) ? needs : [needs];
}

/** 取 `workflow_dispatch` / `workflow_call` 的输入定义。 */
export function inputSchemas(
	workflow: Workflow,
	trigger: "workflow_dispatch" | "workflow_call",
): Record<string, { required?: boolean; type?: string }> {
	const config = workflow.on?.[trigger] as
		| { inputs?: Record<string, { required?: boolean; type?: string }> }
		| undefined;
	return config?.inputs ?? {};
}
