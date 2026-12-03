"use client";

import { Alert, Button } from "@heroui/react";
import { KeyRound, LogOut } from "lucide-react";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { AuthShell } from "@/components/auth/auth-shell";
import { PasswordField } from "@/components/auth/password-field";
import { useSession } from "@/components/session-provider";
import { api, errorMessage } from "@/lib/api";
import { href } from "@/lib/href";

export function ChangePasswordForm() {
	const router = useRouter();
	const { user, mustChangePassword, isLoading, refresh, logout } = useSession();
	const [currentPassword, setCurrentPassword] = useState("");
	const [newPassword, setNewPassword] = useState("");
	const [confirmPassword, setConfirmPassword] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);

	useEffect(() => {
		if (!isLoading && !user) {
			router.replace(href("/login"));
		}
	}, [isLoading, router, user]);

	async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setError(null);
		if (!currentPassword) {
			setError("请输入当前密码");
			return;
		}
		if (newPassword.length < 8) {
			setError("新密码至少 8 个字符");
			return;
		}
		if (newPassword !== confirmPassword) {
			setError("两次输入的新密码不一致");
			return;
		}
		setSubmitting(true);
		try {
			await api.auth.changePassword({ currentPassword, newPassword });
			await refresh();
			toast.success("密码已更新");
			router.replace(href("/files"));
		} catch (submitError) {
			setError(errorMessage(submitError));
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<AuthShell
			title={mustChangePassword ? "请先修改初始密码" : "修改密码"}
			description={
				mustChangePassword
					? "初始密码仅用于首次登录。修改成功后才能进入管理中心。"
					: "修改成功后，其他设备上的会话将被撤销。"
			}
			footer={
				<button
					className="text-accent inline-flex w-fit items-center gap-1.5 font-medium hover:underline"
					onClick={() => void logout()}
					type="button"
				>
					<LogOut className="size-3.5" />
					退出登录
				</button>
			}
		>
			<form className="flex flex-col gap-4" onSubmit={handleSubmit}>
				{mustChangePassword ? (
					<Alert status="warning">
						<Alert.Indicator />
						<Alert.Content>
							<Alert.Title>需要修改初始密码</Alert.Title>
							<Alert.Description>
								为保护文件空间，默认凭据不能长期使用。请设置至少 8 位的新密码。
							</Alert.Description>
						</Alert.Content>
					</Alert>
				) : null}

				{error ? (
					<Alert status="danger">
						<Alert.Indicator />
						<Alert.Content>
							<Alert.Title>无法修改密码</Alert.Title>
							<Alert.Description>{error}</Alert.Description>
						</Alert.Content>
					</Alert>
				) : null}

				<PasswordField
					autoComplete="current-password"
					label="当前密码"
					name="currentPassword"
					onChange={setCurrentPassword}
					placeholder="输入当前密码"
					value={currentPassword}
				/>
				<PasswordField
					label="新密码"
					name="newPassword"
					onChange={setNewPassword}
					value={newPassword}
				/>
				<PasswordField
					label="确认新密码"
					name="confirmPassword"
					onChange={setConfirmPassword}
					placeholder="再次输入新密码"
					value={confirmPassword}
				/>

				<Button fullWidth isPending={submitting} type="submit">
					{submitting ? null : <KeyRound className="size-4" />}
					{submitting ? "正在保存…" : "保存新密码"}
				</Button>
			</form>
		</AuthShell>
	);
}
