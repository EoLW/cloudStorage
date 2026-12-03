"use client";

import { Alert, Button } from "@heroui/react";
import { ArrowLeft, ShieldCheck } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";

import { AuthShell } from "@/components/auth/auth-shell";
import { PasswordField } from "@/components/auth/password-field";
import { api, errorMessage } from "@/lib/api";
import { href } from "@/lib/href";

export function ResetPasswordForm({ token }: { token: string }) {
	const [password, setPassword] = useState("");
	const [confirmPassword, setConfirmPassword] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [done, setDone] = useState(false);

	async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setError(null);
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
			await api.auth.resetPassword({ token, newPassword: password });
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
			title="设置新密码"
			description="重置成功后，该账户在其他设备上的所有会话都会失效。"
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
			{!token ? (
				<Alert status="danger">
					<Alert.Indicator />
					<Alert.Content>
						<Alert.Title>链接无效</Alert.Title>
						<Alert.Description>
							缺少重置令牌，请重新发起找回密码请求。
						</Alert.Description>
					</Alert.Content>
				</Alert>
			) : done ? (
				<div className="flex flex-col gap-4">
					<Alert status="success">
						<Alert.Indicator />
						<Alert.Content>
							<Alert.Title>密码已更新</Alert.Title>
							<Alert.Description>请使用新密码登录管理中心。</Alert.Description>
						</Alert.Content>
					</Alert>
					<Button fullWidth onPress={() => (window.location.href = "/login")}>
						<ShieldCheck className="size-4" />
						前往登录
					</Button>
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
