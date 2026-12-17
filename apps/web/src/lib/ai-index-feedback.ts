import { toast } from "sonner";
import type { api } from "./api";
export function showIndexReceipt(
	result: Awaited<ReturnType<typeof api.ai.indexNode>>,
) {
	if (result.enqueued) toast.success("已加入文档索引队列");
	else if (result.status === "ready") toast.success("文档索引已就绪");
	else if (result.status === "failed") toast.error("文档索引提交失败，请重试");
	else toast.info("已有文档索引任务正在处理");
}
