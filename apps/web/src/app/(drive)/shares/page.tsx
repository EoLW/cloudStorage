import type { Metadata } from "next";

import { SharesView } from "@/components/shares/shares-view";

export const metadata: Metadata = {
	title: "分享管理",
};

export default function SharesPage() {
	return <SharesView />;
}
