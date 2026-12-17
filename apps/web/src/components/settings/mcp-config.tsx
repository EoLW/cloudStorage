import { Button } from "@heroui/react";
import { Copy } from "lucide-react";
import { toast } from "sonner";

export function clientConfig(url: string, token = "<MCP_TOKEN>") {
	return JSON.stringify(
		{
			mcpServers: {
				cloudstorage: { url, headers: { Authorization: `Bearer ${token}` } },
			},
		},
		null,
		2,
	);
}

async function copy(value: string) {
	try {
		if (navigator.clipboard) {
			await navigator.clipboard.writeText(value);
		} else {
			// 纯 HTTP 的局域网 IP 访问没有 Clipboard API。
			const field = document.createElement("textarea");
			field.className = "fixed top-0 left-0 opacity-0 pointer-events-none";
			field.readOnly = true;
			field.value = value;
			const focused = document.activeElement;
			(focused?.closest("[role=dialog]") ?? document.body).append(field);
			try {
				field.select();
				if (!document.execCommand("copy")) throw new Error();
			} finally {
				field.remove();
				if (focused instanceof HTMLElement) focused.focus();
			}
		}
		toast.success("已复制");
	} catch {
		toast.error("复制失败，可手动复制");
	}
}

export function CopyButton({
	value,
	children,
}: {
	value: string;
	children: string;
}) {
	return (
		<Button size="sm" variant="secondary" onPress={() => void copy(value)}>
			<Copy className="size-3.5" />
			{children}
		</Button>
	);
}
