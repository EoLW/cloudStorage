import type { Metadata } from "next";

import { FounderGate } from "@/components/admin/founder-gate";
import { SmtpView } from "@/components/admin/smtp-view";

export const metadata: Metadata = {
	title: "SMTP 设置",
};

export default function AdminSmtpPage() {
	return (
		<FounderGate>
			<SmtpView />
		</FounderGate>
	);
}
