import Link from "next/link";

import { href } from "@/lib/href";

export default function NotFound() {
	return (
		<div className="bg-background grid min-h-svh place-items-center px-6">
			<div className="flex max-w-md flex-col items-center gap-3 text-center">
				<span className="bg-surface-secondary text-muted grid size-14 place-items-center rounded-2xl text-2xl">
					404
				</span>
				<h1 className="text-lg font-semibold">页面不存在</h1>
				<p className="text-muted text-sm leading-6">
					链接可能已失效，或你访问了不存在的地址。
				</p>
				<Link
					className="rounded-field bg-accent text-accent-foreground mt-1 px-4 py-2 text-sm font-medium"
					href={href("/files")}
				>
					返回全部文件
				</Link>
			</div>
		</div>
	);
}
