import type { Metadata } from "next";

import { FileBrowser } from "@/components/drive/file-browser";

export const metadata: Metadata = {
	title: "收藏",
};

export default function FavoritesPage() {
	return <FileBrowser mode="favorites" title="收藏" />;
}
