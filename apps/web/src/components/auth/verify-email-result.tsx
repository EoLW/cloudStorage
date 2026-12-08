"use client";

import { Alert } from "@heroui/react";
import { ArrowLeft, MailCheck } from "lucide-react";
import Link from "next/link";

import { AuthShell } from "@/components/auth/auth-shell";
import { href } from "@/lib/href";

export function VerifyEmailResult() {
	return (
		<AuthShell
			title="验证邮箱"
			description="邮箱验证已改为在个人资料设置页输入 6 位数字验证码。"
			footer={
				<Link
					className="text-accent inline-flex w-fit items-center gap-1.5 font-medium hover:underline"
					href={href("/login")}
				>
					<ArrowLeft className="size-3.5" />
					返回登录
				</Link>
			}
		>
			<div className="flex flex-col gap-4">
				<Alert status="accent">
					<Alert.Indicator />
					<Alert.Content>
						<Alert.Title>邮箱验证方式已更新</Alert.Title>
						<Alert.Description>
							旧邮箱验证链接已停用。前往个人资料设置页发起换绑并输入 6
							位数字验证码即可完成验证。
						</Alert.Description>
					</Alert.Content>
				</Alert>
				<Link
					className="rounded-field bg-accent text-accent-foreground inline-flex h-10 w-full items-center justify-center gap-2 px-4 text-sm font-medium transition-opacity hover:opacity-90"
					href={href("/settings/profile")}
				>
					<MailCheck className="size-4" />
					前往个人资料设置
				</Link>
			</div>
		</AuthShell>
	);
}
