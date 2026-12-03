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
		<FileBrowser
			folderId={folderValue ?? null}
			mode="files"
			subtitle="所有管理员共享的同一棵逻辑文件树"
			title="全部文件"
		/>
	);
}
