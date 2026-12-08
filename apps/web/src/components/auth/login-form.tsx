"use client";

import { Button, Input, Label, TextField } from "@heroui/react";
import { Eye, EyeOff, LogIn } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { AuthNotice } from "@/components/auth/auth-notice";
import { AuthShell } from "@/components/auth/auth-shell";
import { useSession } from "@/components/session-provider";
import { api, errorMessage } from "@/lib/api";
import { href } from "@/lib/href";

export function LoginForm({ nextPath }: { nextPath: string }) {
	const router = useRouter();
	const { user, mustChangePassword, isLoading, refresh } = useSession();
	const [identifier, setIdentifier] = useState("");
	const [password, setPassword] = useState("");
	const [showPassword, setShowPassword] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);

	useEffect(() => {
		if (isLoading || !user) {
			return;
		}
		router.replace(
			href(mustChangePassword ? "/change-password" : nextPath || "/files"),
		);
	}, [isLoading, mustChangePassword, nextPath, router, user]);

	async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setError(null);
		if (!identifier.trim() || !password) {
			setError("请输入用户名或邮箱以及密码");
			return;
		}
		setSubmitting(true);
		try {
			const result = await api.auth.login({
				identifier: identifier.trim(),
				password,
			});
			await refresh();
			toast.success("登录成功");
			router.replace(
				href(
					result.mustChangePassword ? "/change-password" : nextPath || "/files",
				),
			);
		} catch (submitError) {
			setError(errorMessage(submitError));
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<>
			<AuthNotice
				message={error}
				onDismiss={() => setError(null)}
				title="无法登录"
			/>
			<AuthShell
				title="登录管理中心"
				description="使用管理员用户名或已验证邮箱登录。仅限受邀请的管理员使用。"
				footer={
					<>
						<div className="flex flex-wrap items-center justify-between gap-2">
							<span>
								忘记密码？{" "}
								<Link
									className="text-accent font-medium hover:underline"
									href={href("/forgot-password")}
								>
									通过邮箱重置
								</Link>
							</span>
							<span>
								收到邀请？{" "}
								<Link
									className="text-accent font-medium hover:underline"
									href={href("/invite")}
								>
									激活账户
								</Link>
							</span>
						</div>
						<span>无法收到邮件时，请联系维护人员使用 CLI 重置密码。</span>
					</>
				}
			>
				<form className="flex flex-col gap-4" onSubmit={handleSubmit}>
					<TextField
						isRequired
						name="identifier"
						value={identifier}
						onChange={setIdentifier}
					>
						<Label>用户名或邮箱</Label>
						<Input
							autoComplete="username"
							autoFocus
							fullWidth
							placeholder="endmyworld 或 name@example.com"
						/>
					</TextField>

					<TextField
						isRequired
						name="password"
						value={password}
						onChange={setPassword}
					>
						<Label>密码</Label>
						<div className="relative">
							<Input
								autoComplete="current-password"
								fullWidth
								placeholder="输入密码"
								type={showPassword ? "text" : "password"}
							/>
							<button
								aria-label={showPassword ? "隐藏密码" : "显示密码"}
								className="text-muted hover:text-foreground absolute inset-y-0 right-0 grid w-10 place-items-center transition-colors"
								onClick={() => setShowPassword((current) => !current)}
								tabIndex={-1}
								type="button"
							>
								{showPassword ? (
									<EyeOff className="size-4" />
								) : (
									<Eye className="size-4" />
								)}
							</button>
						</div>
					</TextField>

					<Button fullWidth isPending={submitting} type="submit">
						{submitting ? null : <LogIn className="size-4" />}
						{submitting ? "正在登录…" : "登录"}
					</Button>
				</form>
			</AuthShell>
		</>
	);
}
