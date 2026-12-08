import type { Metadata } from "next";

import { FileBrowser } from "@/components/drive/file-browser";

export const metadata: Metadata = {
	title: "最近使用",
};

export default function RecentPage() {
	return <FileBrowser mode="recent" title="最近使用" />;
}
