import type { Metadata } from "next";
import { FounderGate } from "@/components/admin/founder-gate";
import { AdminUsersView } from "@/components/admin/users-view";

export const metadata: Metadata = {
	title: "成员管理",
};

export default function AdminUsersPage() {
	return (
		<FounderGate>
			<AdminUsersView />
		</FounderGate>
	);
}
