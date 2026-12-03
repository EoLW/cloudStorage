import type { Metadata } from "next";

import { FileBrowser } from "@/components/drive/file-browser";

export const metadata: Metadata = {
	title: "最近使用",
};

export default function RecentPage() {
	return (
		<FileBrowser
			mode="recent"
			subtitle="仅自己可见的浏览与操作记录"
			title="最近使用"
		/>
	);
}
