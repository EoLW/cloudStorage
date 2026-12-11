"use client";

import {
	File,
	FileArchive,
	FileAudio,
	FileCode2,
	FileImage,
	FileSpreadsheet,
	FileText,
	FileType2,
	FileVideo,
	Folder,
	Presentation,
} from "lucide-react";
import { useState } from "react";

import { thumbnailUrl } from "@/lib/api";
import type { FileNode } from "@/lib/api-types";
import { type FileKind, getFileKind, isThumbnailable } from "@/lib/file-kinds";

const KIND_STYLE: Record<
	FileKind,
	{ icon: React.ComponentType<{ className?: string }>; className: string }
> = {
	folder: { icon: Folder, className: "text-amber-500" },
	image: { icon: FileImage, className: "text-emerald-500" },
	pdf: { icon: FileType2, className: "text-rose-500" },
	video: { icon: FileVideo, className: "text-violet-500" },
	audio: { icon: FileAudio, className: "text-sky-500" },
	markdown: { icon: FileText, className: "text-teal-500" },
	code: { icon: FileCode2, className: "text-cyan-500" },
	text: { icon: FileText, className: "text-slate-500" },
	docx: { icon: FileText, className: "text-blue-500" },
	xlsx: { icon: FileSpreadsheet, className: "text-green-600" },
	archive: { icon: FileArchive, className: "text-orange-500" },
	other: { icon: File, className: "text-stone-500" },
};

export function FileKindIcon({
	node,
	className,
}: {
	node: Pick<FileNode, "name" | "extension" | "type" | "mimeType">;
	className?: string;
}) {
	const kind = getFileKind(node);
	const style = KIND_STYLE[kind];
	const Icon = style.icon;
	return <Icon className={`${style.className} ${className ?? ""}`} />;
}

export function FileGlyph({
	node,
	size = "md",
	thumbnail = true,
}: {
	node: Pick<FileNode, "id" | "name" | "extension" | "type" | "mimeType">;
	size?: "sm" | "md" | "lg";
	thumbnail?: boolean;
}) {
	const [failed, setFailed] = useState(false);
	const box = size === "lg" ? "size-12" : size === "sm" ? "size-7" : "size-9";
	const icon = size === "lg" ? "size-6" : size === "sm" ? "size-4" : "size-5";
	const showThumb =
		thumbnail && !failed && isThumbnailable(node) && node.type === "file";

	return (
		<span
			className={`relative grid ${box} border-border/70 bg-surface-secondary shrink-0 place-items-center overflow-hidden rounded-lg border`}
		>
			{showThumb ? (
				// biome-ignore lint/performance/noImgElement: 缩略图来自跨源且依赖会话 Cookie 的数据面接口，next/image 优化器无法携带凭据获取
				<img
					alt=""
					className="size-full object-cover"
					loading="lazy"
					onError={() => setFailed(true)}
					src={thumbnailUrl(node.id)}
				/>
			) : (
				<FileKindIcon className={icon} node={node} />
			)}
		</span>
	);
}

export function PresentationIcon({ className }: { className?: string }) {
	return <Presentation className={className} />;
}
