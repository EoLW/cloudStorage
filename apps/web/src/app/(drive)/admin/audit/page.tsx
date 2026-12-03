import type { Metadata } from "next";

import { AuditView } from "@/components/admin/audit-view";
import { FounderGate } from "@/components/admin/founder-gate";

export const metadata: Metadata = {
	title: "审计日志",
};

export default function AdminAuditPage() {
	return (
		<FounderGate>
			<AuditView />
		</FounderGate>
	);
}
