import type { Metadata } from "next";

import { AiConfigView } from "@/components/admin/ai-config-view";
import { FounderGate } from "@/components/admin/founder-gate";

export const metadata: Metadata = {
	title: "AI 模型",
};

export default function AdminAiPage() {
	return (
		<FounderGate>
			<AiConfigView />
		</FounderGate>
	);
}
