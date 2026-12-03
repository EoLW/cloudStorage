"use client";

import { Button } from "@heroui/react";
import { RotateCcw } from "lucide-react";
import { useEffect } from "react";

export default function GlobalError({
	error,
	reset,
}: {
	error: Error & { digest?: string };
	reset: () => void;
}) {
	useEffect(() => {
		console.error("[web] 页面渲染失败", error);
	}, [error]);

	return (
		<div className="bg-background grid min-h-svh place-items-center px-6">
			<div className="flex max-w-md flex-col items-center gap-3 text-center">
				<h1 className="text-lg font-semibold">页面暂时无法显示</h1>
				<p className="text-muted text-sm leading-6">
					出现了一个未预期的错误。可以重试，或返回全部文件继续使用。
				</p>
				<div className="flex gap-2">
					<Button onPress={reset} variant="secondary">
						<RotateCcw className="size-4" />
						重试
					</Button>
					<Button onPress={() => (window.location.href = "/files")}>
						返回文件
					</Button>
				</div>
			</div>
		</div>
	);
}
