import type { Metadata } from "next";

import { FileBrowser } from "@/components/drive/file-browser";

export const metadata: Metadata = {
	title: "搜索",
};

export default async function SearchPage({
	searchParams,
}: {
	searchParams: Promise<{ q?: string | string[] }>;
}) {
	const params = await searchParams;
	const value = Array.isArray(params.q) ? params.q[0] : params.q;
	const query = value?.trim() ?? "";

	return (
		<FileBrowser
			mode="search"
			searchQuery={query}
			subtitle={query ? `关键词：${query}` : "搜索展示名与相对路径"}
			title={query ? "搜索结果" : "搜索"}
		/>
	);
}
