import type { Metadata } from "next";

import { McpView } from "@/components/settings/mcp-view";

export const metadata: Metadata = {
	title: "MCP 接入",
};

export default function McpSettingsPage() {
	return <McpView />;
}
