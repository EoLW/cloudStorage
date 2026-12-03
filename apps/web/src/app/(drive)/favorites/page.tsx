import type { Metadata } from "next";

import { FileBrowser } from "@/components/drive/file-browser";

export const metadata: Metadata = {
	title: "收藏",
};

export default function FavoritesPage() {
	return (
		<FileBrowser
			mode="favorites"
			subtitle="每名管理员私有的收藏"
			title="收藏"
		/>
	);
}
