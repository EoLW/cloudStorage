import type { Metadata } from "next";

import { FileBrowser } from "@/components/drive/file-browser";

export const metadata: Metadata = {
	title: "全部文件",
};

export default async function FilesPage({
	searchParams,
}: {
	searchParams: Promise<{ folder?: string | string[] }>;
}) {
	const params = await searchParams;
	const folderValue = Array.isArray(params.folder)
		? params.folder[0]
		: params.folder;

	return (
		<FileBrowser folderId={folderValue ?? null} mode="files" title="全部文件" />
	);
}
