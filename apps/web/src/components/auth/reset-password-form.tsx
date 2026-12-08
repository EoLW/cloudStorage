"use client";

import { Alert, Button, Input, Label, TextField } from "@heroui/react";
import { ArrowLeft, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";

import { AuthShell } from "@/components/auth/auth-shell";
import { PasswordField } from "@/components/auth/password-field";
import { api, errorMessage } from "@/lib/api";
import { href } from "@/lib/href";

export function ResetPasswordForm({
	initialEmail = "",
}: {
	initialEmail?: string;
}) {
	const [email, setEmail] = useState(initialEmail);
	const [code, setCode] = useState("");
	const [password, setPassword] = useState("");
	const [confirmPassword, setConfirmPassword] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [done, setDone] = useState(false);

	async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setError(null);
		if (!email.trim()) {
			setError("请输入管理员邮箱");
			return;
		}
		if (!/^\d{6}$/.test(code.trim())) {
			setError("请输入 6 位数字验证码");
			return;
		}
		if (password.length < 8) {
			setError("新密码至少 8 个字符");
			return;
		}
		if (password !== confirmPassword) {
			setError("两次输入的密码不一致");
			return;
		}
		setSubmitting(true);
		try {
			await api.auth.resetPassword({
				email: email.trim(),
				code: code.trim(),
				newPassword: password,
			});
			setDone(true);
			toast.success("密码已重置");
		} catch (submitError) {
			setError(errorMessage(submitError));
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<AuthShell
			title="重置密码"
			description="输入邮箱与 6 位数字验证码设置新密码。重置后其他设备会话将失效。"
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
						href={href("/forgot-password")}
					>
						重新发送验证码
					</Link>
				</div>
			}
		>
			{done ? (
				<div className="flex flex-col gap-4">
					<Alert status="success">
						<Alert.Indicator />
						<Alert.Content>
							<Alert.Title>密码已更新</Alert.Title>
							<Alert.Description>使用新密码登录管理中心。</Alert.Description>
						</Alert.Content>
					</Alert>
					<Link
						className="rounded-field bg-accent text-accent-foreground inline-flex h-10 w-full items-center justify-center gap-2 px-4 text-sm font-medium transition-opacity hover:opacity-90"
						href={href("/login")}
					>
						<ShieldCheck className="size-4" />
						前往登录
					</Link>
				</div>
			) : (
				<form className="flex flex-col gap-4" onSubmit={handleSubmit}>
					{error ? (
						<Alert status="danger">
							<Alert.Indicator />
							<Alert.Content>
								<Alert.Title>无法重置密码</Alert.Title>
								<Alert.Description>{error}</Alert.Description>
							</Alert.Content>
						</Alert>
					) : null}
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
					<TextField isRequired name="code" value={code} onChange={setCode}>
						<Label>6 位验证码</Label>
						<Input
							autoComplete="one-time-code"
							fullWidth
							inputMode="numeric"
							maxLength={6}
							placeholder="输入 6 位数字验证码"
						/>
					</TextField>
					<PasswordField
						label="新密码"
						name="password"
						onChange={setPassword}
						value={password}
					/>
					<PasswordField
						label="确认新密码"
						name="confirmPassword"
						onChange={setConfirmPassword}
						value={confirmPassword}
						placeholder="再次输入新密码"
					/>
					<Button fullWidth isPending={submitting} type="submit">
						{submitting ? "正在保存…" : "重置密码"}
					</Button>
				</form>
			)}
		</AuthShell>
	);
}
