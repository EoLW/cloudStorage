"use client";

import {
	Alert,
	Avatar,
	Button,
	Chip,
	Input,
	Label,
	TextField,
} from "@heroui/react";
import { KeyRound, MailCheck, Save, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { PasswordField } from "@/components/auth/password-field";
import { useSession } from "@/components/session-provider";
import { api, errorMessage } from "@/lib/api";
import { formatDateTime, initialsOf } from "@/lib/format";

import styles from "./settings.module.css";

export function ProfileView() {
	const { user, refresh } = useSession();
	const [name, setName] = useState("");
	const [username, setUsername] = useState("");
	const [email, setEmail] = useState("");
	const [currentPassword, setCurrentPassword] = useState("");
	const [profileError, setProfileError] = useState<string | null>(null);
	const [profileNotice, setProfileNotice] = useState<string | null>(null);
	const [savingProfile, setSavingProfile] = useState(false);

	const [oldPassword, setOldPassword] = useState("");
	const [newPassword, setNewPassword] = useState("");
	const [confirmPassword, setConfirmPassword] = useState("");
	const [passwordError, setPasswordError] = useState<string | null>(null);
	const [savingPassword, setSavingPassword] = useState(false);

	useEffect(() => {
		if (user) {
			setName(user.name ?? "");
			setUsername(user.username ?? "");
			setEmail(user.email);
		}
	}, [user]);

	if (!user) {
		return null;
	}

	async function saveProfile(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setProfileError(null);
		setProfileNotice(null);
		const identityChanged =
			username.trim() !== (user?.username ?? "") ||
			email.trim() !== user?.email;
		if (identityChanged && !currentPassword) {
			setProfileError("修改用户名或邮箱需要输入当前密码");
			return;
		}
		setSavingProfile(true);
		try {
			const result = await api.auth.updateProfile({
				name: name.trim() || undefined,
				username:
					username.trim() !== (user?.username ?? "")
						? username.trim()
						: undefined,
				email: email.trim() !== user?.email ? email.trim() : undefined,
				currentPassword: identityChanged ? currentPassword : undefined,
			});
			await refresh();
			setCurrentPassword("");
			if (result.emailVerificationRequired) {
				setProfileNotice(
					"验证邮件已发送到新邮箱。完成验证后，该邮箱才能用于登录和密码找回。",
				);
				toast.success("资料已保存，请查收验证邮件");
			} else {
				setProfileNotice("资料已保存");
				toast.success("资料已保存");
			}
		} catch (error) {
			setProfileError(errorMessage(error));
		} finally {
			setSavingProfile(false);
		}
	}

	async function savePassword(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		setPasswordError(null);
		if (newPassword.length < 8) {
			setPasswordError("新密码至少 8 个字符");
			return;
		}
		if (newPassword !== confirmPassword) {
			setPasswordError("两次输入的新密码不一致");
			return;
		}
		setSavingPassword(true);
		try {
			await api.auth.changePassword({
				currentPassword: oldPassword,
				newPassword,
			});
			await refresh();
			setOldPassword("");
			setNewPassword("");
			setConfirmPassword("");
			toast.success("密码已更新，其他会话已撤销");
		} catch (error) {
			setPasswordError(errorMessage(error));
		} finally {
			setSavingPassword(false);
		}
	}

	return (
		<section className={styles.page}>
			<header className={styles.header}>
				<div>
					<h1>个人资料</h1>
					<p>修改用户名、邮箱和密码。敏感修改需要当前密码确认。</p>
				</div>
			</header>

			<div className={styles.profileCard}>
				<Avatar size="lg">
					<Avatar.Fallback>
						{initialsOf(user.name || user.username)}
					</Avatar.Fallback>
				</Avatar>
				<div className={styles.profileIdentity}>
					<strong>{user.name || user.username}</strong>
					<span>{user.email}</span>
					<div className={styles.badges}>
						<Chip color="accent" size="sm" variant="soft">
							<ShieldCheck className="size-3" />
							{user.role === "founder" ? "创始人管理员" : "管理员"}
						</Chip>
						{user.emailVerified ? (
							<Chip color="success" size="sm" variant="soft">
								<MailCheck className="size-3" />
								邮箱已验证
							</Chip>
						) : (
							<Chip color="warning" size="sm" variant="soft">
								邮箱未验证
							</Chip>
						)}
						<span className={styles.meta}>
							加入于 {formatDateTime(user.createdAt)}
						</span>
					</div>
				</div>
			</div>

			<div className={styles.panel}>
				<div className={styles.panelHeader}>
					<h2>基本信息</h2>
					<p>用户名全局唯一；邮箱需验证后才能用于登录和找回密码。</p>
				</div>
				<form className={styles.form} onSubmit={saveProfile}>
					{profileError ? (
						<Alert status="danger">
							<Alert.Indicator />
							<Alert.Content>
								<Alert.Title>无法保存资料</Alert.Title>
								<Alert.Description>{profileError}</Alert.Description>
							</Alert.Content>
						</Alert>
					) : null}
					{profileNotice ? (
						<Alert status="success">
							<Alert.Indicator />
							<Alert.Content>
								<Alert.Description>{profileNotice}</Alert.Description>
							</Alert.Content>
						</Alert>
					) : null}
					<div className={styles.grid}>
						<TextField name="name" value={name} onChange={setName}>
							<Label>显示名称</Label>
							<Input fullWidth placeholder="用于界面展示" />
						</TextField>
						<TextField
							isRequired
							name="username"
							value={username}
							onChange={setUsername}
						>
							<Label>用户名</Label>
							<Input autoComplete="username" fullWidth />
						</TextField>
						<TextField
							isRequired
							name="email"
							type="email"
							value={email}
							onChange={setEmail}
						>
							<Label>邮箱</Label>
							<Input autoComplete="email" fullWidth />
						</TextField>
						<PasswordField
							autoComplete="current-password"
							description="修改用户名或邮箱时必须填写。"
							isRequired={false}
							label="当前密码"
							name="profileCurrentPassword"
							onChange={setCurrentPassword}
							placeholder="仅在修改用户名或邮箱时需要"
							value={currentPassword}
						/>
					</div>
					<div className={styles.formFooter}>
						<Button isPending={savingProfile} type="submit">
							<Save className="size-4" />
							{savingProfile ? "正在保存…" : "保存资料"}
						</Button>
					</div>
				</form>
			</div>

			<div className={styles.panel}>
				<div className={styles.panelHeader}>
					<h2>修改密码</h2>
					<p>修改成功后，其他设备上的登录会话会被撤销。</p>
				</div>
				<form className={styles.form} onSubmit={savePassword}>
					{passwordError ? (
						<Alert status="danger">
							<Alert.Indicator />
							<Alert.Content>
								<Alert.Title>无法修改密码</Alert.Title>
								<Alert.Description>{passwordError}</Alert.Description>
							</Alert.Content>
						</Alert>
					) : null}
					<div className={styles.grid}>
						<PasswordField
							autoComplete="current-password"
							label="当前密码"
							name="currentPassword"
							onChange={setOldPassword}
							value={oldPassword}
						/>
						<PasswordField
							label="新密码"
							name="newPassword"
							onChange={setNewPassword}
							value={newPassword}
						/>
						<PasswordField
							label="确认新密码"
							name="confirmNewPassword"
							onChange={setConfirmPassword}
							placeholder="再次输入新密码"
							value={confirmPassword}
						/>
					</div>
					<div className={styles.formFooter}>
						<Button
							isPending={savingPassword}
							type="submit"
							variant="secondary"
						>
							<KeyRound className="size-4" />
							{savingPassword ? "正在保存…" : "修改密码"}
						</Button>
					</div>
				</form>
			</div>
		</section>
	);
}
