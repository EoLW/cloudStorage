"use client";

import { Button } from "@heroui/react";
import { ShieldAlert } from "lucide-react";
import { useRouter } from "next/navigation";

import { useSession } from "@/components/session-provider";
import { href } from "@/lib/href";

import styles from "./admin.module.css";

export function FounderGate({ children }: { children: React.ReactNode }) {
	const { user, isLoading } = useSession();
	const router = useRouter();

	if (isLoading) {
		return null;
	}

	if (user?.role !== "founder") {
		return (
			<div className={styles.denied}>
				<ShieldAlert className="text-muted size-8" />
				<h1>仅创始人管理员可访问</h1>
				<p>普通管理员不能查看或修改成员、SMTP、AI 模型与审计设置。</p>
				<Button
					onPress={() => router.replace(href("/files"))}
					variant="secondary"
				>
					返回文件
				</Button>
			</div>
		);
	}

	return children;
}
