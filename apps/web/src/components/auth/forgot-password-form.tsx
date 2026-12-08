"use client";

import { Alert, Button, Input, Label, TextField } from "@heroui/react";
import { ArrowLeft, ArrowRight, MailCheck, Send } from "lucide-react";
import Link from "next/link";
import { useState } from "react";

import { AuthNotice } from "@/components/auth/auth-notice";
import { AuthShell } from "@/components/auth/auth-shell";
import { api, errorMessage } from "@/lib/api";
import { href } from "@/lib/href";

export function ForgotPasswordForm() {
	const [email, setEmail] = useState("");
	const [sent, setSent] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);

	async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setError(null);
		if (!email.trim()) {
			setError("请输入已验证邮箱");
			return;
		}
		setSubmitting(true);
		try {
			await api.auth.requestPasswordReset({ email: email.trim() });
			setSent(true);
		} catch (submitError) {
			setError(errorMessage(submitError));
		} finally {
			setSubmitting(false);
		}
	}

	const resetTarget = `/reset-password?email=${encodeURIComponent(email.trim())}`;

	return (
		<>
			<AuthNotice
				message={error}
				onDismiss={() => setError(null)}
				title="无法发送验证码"
			/>
			<AuthShell
				title="找回密码"
				description="输入已验证的管理员邮箱，发送 10 分钟内有效的 6 位数字验证码。"
				footer={
					<div className="flex flex-wrap items-center justify-between gap-2">
						<Link
							className="text-accent inline-flex w-fit items-center gap-1.5 font-medium hover:underline"
							href={href("/login")}
						>
							<ArrowLeft className="size-3.5" />
							返回登录
						</Link>
						<Link
							className="text-accent font-medium hover:underline"
							href={href("/reset-password")}
						>
							已有验证码？重置密码
						</Link>
					</div>
				}
			>
				{sent ? (
					<div className="flex flex-col gap-4">
						<Alert status="success">
							<Alert.Indicator />
							<Alert.Content>
								<Alert.Title>验证码已发送</Alert.Title>
								<Alert.Description>
									如果该邮箱属于已验证的管理员，6
									位数字验证码将在几分钟内送达（10
									分钟内有效）。为保护账户安全，我们不会提示邮箱是否存在。
								</Alert.Description>
							</Alert.Content>
						</Alert>
						<Link
							className="rounded-field bg-accent text-accent-foreground inline-flex h-10 w-full items-center justify-center gap-2 px-4 text-sm font-medium transition-opacity hover:opacity-90"
							href={href(resetTarget)}
						>
							前往输入验证码
							<ArrowRight className="size-4" />
						</Link>
						<Button
							fullWidth
							onPress={() => setSent(false)}
							variant="secondary"
						>
							<MailCheck className="size-4" />
							重新发送
						</Button>
					</div>
				) : (
					<form className="flex flex-col gap-4" onSubmit={handleSubmit}>
						<TextField
							isRequired
							name="email"
							type="email"
							value={email}
							onChange={setEmail}
						>
							<Label>管理员邮箱</Label>
							<Input
								autoComplete="email"
								fullWidth
								placeholder="name@example.com"
							/>
						</TextField>
						<Button fullWidth isPending={submitting} type="submit">
							{submitting ? null : <Send className="size-4" />}
							{submitting ? "正在发送…" : "发送验证码"}
						</Button>
						<p className="text-muted text-xs leading-6">
							如果 SMTP 尚未配置，请联系系统维护人员通过 CLI 重置密码。
						</p>
					</form>
				)}
			</AuthShell>
		</>
	);
}
