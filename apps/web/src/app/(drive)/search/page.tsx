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
			title={query ? "搜索结果" : "搜索"}
		/>
	);
}
