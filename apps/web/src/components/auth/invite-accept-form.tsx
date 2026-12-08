"use client";

import { Alert, Button, Input, Label, TextField } from "@heroui/react";
import { CheckCircle2, UserPlus } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";

import { AuthShell } from "@/components/auth/auth-shell";
import { PasswordField } from "@/components/auth/password-field";
import { api, errorMessage } from "@/lib/api";
import { href } from "@/lib/href";

export function InviteAcceptForm({
	initialEmail = "",
}: {
	initialEmail?: string;
}) {
	const [email, setEmail] = useState(initialEmail);
	const [code, setCode] = useState("");
	const [name, setName] = useState("");
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
	const [confirmPassword, setConfirmPassword] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [done, setDone] = useState(false);

	async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setError(null);
		if (!email.trim()) {
			setError("请输入受邀邮箱");
			return;
		}
		if (!/^\d{6}$/.test(code.trim())) {
			setError("请输入 6 位数字验证码");
			return;
		}
		if (!username.trim()) {
			setError("请输入用户名");
			return;
		}
		if (password.length < 8) {
			setError("密码至少 8 个字符");
			return;
		}
		if (password !== confirmPassword) {
			setError("两次输入的密码不一致");
			return;
		}
		setSubmitting(true);
		try {
			await api.auth.acceptInvite({
				email: email.trim(),
				code: code.trim(),
				username: username.trim(),
				password,
				name: name.trim() || undefined,
			});
			setDone(true);
			toast.success("管理员账户已创建");
		} catch (submitError) {
			setError(errorMessage(submitError));
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<AuthShell
			title="接受管理员邀请"
			description="输入受邀邮箱与 6 位数字验证码，设置用户名和密码后即可激活账户。"
			footer={
				<Link
					className="text-accent font-medium hover:underline"
					href={href("/login")}
				>
					已有账户？返回登录
				</Link>
			}
		>
			{done ? (
				<div className="flex flex-col gap-4">
					<Alert status="success">
						<Alert.Indicator />
						<Alert.Content>
							<Alert.Title>账户已创建</Alert.Title>
							<Alert.Description>
								使用刚设置的用户名和密码登录。首次登录需按提示修改初始密码。
							</Alert.Description>
						</Alert.Content>
					</Alert>
					<Link
						className="rounded-field bg-accent text-accent-foreground inline-flex h-10 w-full items-center justify-center gap-2 px-4 text-sm font-medium transition-opacity hover:opacity-90"
						href={href("/login")}
					>
						<CheckCircle2 className="size-4" />
						前往登录
					</Link>
				</div>
			) : (
				<form className="flex flex-col gap-4" onSubmit={handleSubmit}>
					{error ? (
						<Alert status="danger">
							<Alert.Indicator />
							<Alert.Content>
								<Alert.Title>无法接受邀请</Alert.Title>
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
						<Label>受邀邮箱</Label>
						<Input
							autoComplete="email"
							fullWidth
							placeholder="name@example.com"
						/>
					</TextField>
					<TextField isRequired name="code" value={code} onChange={setCode}>
						<Label>邀请验证码</Label>
						<Input
							autoComplete="one-time-code"
							fullWidth
							inputMode="numeric"
							maxLength={6}
							placeholder="输入 6 位数字验证码"
						/>
					</TextField>
					<TextField name="name" value={name} onChange={setName}>
						<Label>显示名称（可选）</Label>
						<Input autoComplete="name" fullWidth placeholder="例如：陈远" />
					</TextField>
					<TextField
						isRequired
						name="username"
						value={username}
						onChange={setUsername}
					>
						<Label>用户名</Label>
						<Input
							autoComplete="username"
							fullWidth
							placeholder="用于登录的唯一用户名"
						/>
					</TextField>
					<PasswordField
						label="密码"
						name="password"
						onChange={setPassword}
						value={password}
					/>
					<PasswordField
						label="确认密码"
						name="confirmPassword"
						onChange={setConfirmPassword}
						placeholder="再次输入密码"
						value={confirmPassword}
					/>
					<Button fullWidth isPending={submitting} type="submit">
						{submitting ? null : <UserPlus className="size-4" />}
						{submitting ? "正在创建…" : "创建管理员账户"}
					</Button>
				</form>
			)}
		</AuthShell>
	);
}
