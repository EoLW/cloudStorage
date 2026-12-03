"use client";

import {
	Alert,
	Button,
	Chip,
	Input,
	Label,
	Skeleton,
	Switch,
	TextField,
} from "@heroui/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MailCheck, Save, Send } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { api, errorMessage } from "@/lib/api";

import styles from "./admin.module.css";

export function SmtpView() {
	const queryClient = useQueryClient();
	const [host, setHost] = useState("");
	const [port, setPort] = useState("587");
	const [secure, setSecure] = useState(false);
	const [user, setUser] = useState("");
	const [password, setPassword] = useState("");
	const [fromEmail, setFromEmail] = useState("");
	const [fromName, setFromName] = useState("");
	const [testTo, setTestTo] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [testResult, setTestResult] = useState<{
		ok: boolean;
		message: string;
	} | null>(null);
	const [saving, setSaving] = useState(false);
	const [testing, setTesting] = useState(false);

	const settingsQuery = useQuery({
		queryKey: ["settings"],
		queryFn: () => api.settings.get(),
	});

	useEffect(() => {
		const smtp = settingsQuery.data?.smtp;
		if (!smtp) {
			return;
		}
		setHost(smtp.host ?? "");
		setPort(String(smtp.port || 587));
		setSecure(smtp.secure);
		setUser(smtp.user ?? "");
		setFromEmail(smtp.fromEmail ?? "");
		setFromName(smtp.fromName ?? "");
		setPassword("");
	}, [settingsQuery.data]);

	const smtp = settingsQuery.data?.smtp;

	async function save() {
		setError(null);
		if (!host.trim() || !fromEmail.trim()) {
			setError("请填写 SMTP 主机与发件邮箱");
			return;
		}
		setSaving(true);
		try {
			await api.settings.updateSmtp({
				host: host.trim(),
				port: Number(port) || 587,
				secure,
				user: user.trim(),
				password: password || undefined,
				fromEmail: fromEmail.trim(),
				fromName: fromName.trim(),
			});
			setPassword("");
			toast.success("SMTP 设置已保存");
			await queryClient.invalidateQueries({ queryKey: ["settings"] });
		} catch (saveError) {
			setError(errorMessage(saveError));
		} finally {
			setSaving(false);
		}
	}

	async function test() {
		setTesting(true);
		setTestResult(null);
		try {
			const result = await api.settings.testSmtp({
				to: testTo.trim() || undefined,
			});
			setTestResult(result);
			if (result.ok) {
				toast.success("测试邮件已发送");
			}
		} catch (testError) {
			setTestResult({ ok: false, message: errorMessage(testError) });
		} finally {
			setTesting(false);
		}
	}

	return (
		<section className={styles.page}>
			<header className={styles.header}>
				<div>
					<h1>SMTP 设置</h1>
					<p>
						邀请、邮箱验证和密码找回邮件通过 BullMQ 异步发送。密码不会回显。
					</p>
				</div>
				{smtp?.configured ? (
					<Chip color="success" size="sm" variant="soft">
						<MailCheck className="size-3" />
						已配置
					</Chip>
				) : (
					<Chip color="warning" size="sm" variant="soft">
						未配置
					</Chip>
				)}
			</header>

			<div className={styles.mobileNotice}>
				SMTP 属于高风险设置，请在桌面端修改。
			</div>

			<div className={styles.panel}>
				<div>
					<h2 className="text-sm font-semibold">当前配置</h2>
					<p className="text-muted mt-1 text-xs">
						{smtp?.configured
							? `${smtp.host}:${smtp.port} · 发件人 ${smtp.fromName || smtp.fromEmail} <${smtp.fromEmail}> · ${smtp.secure ? "TLS" : "STARTTLS"}`
							: "尚未配置 SMTP。邀请将改为生成一次性临时密码。"}
					</p>
				</div>

				{settingsQuery.isLoading ? (
					<Skeleton className="h-40 rounded-xl" />
				) : (
					<div className={`${styles.desktopOnly} flex flex-col gap-4`}>
						{error ? (
							<Alert status="danger">
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Title>无法保存 SMTP</Alert.Title>
									<Alert.Description>{error}</Alert.Description>
								</Alert.Content>
							</Alert>
						) : null}
						{testResult ? (
							<Alert status={testResult.ok ? "success" : "danger"}>
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Title>
										{testResult.ok ? "测试邮件已发送" : "测试失败"}
									</Alert.Title>
									<Alert.Description>{testResult.message}</Alert.Description>
								</Alert.Content>
							</Alert>
						) : null}

						<div className={styles.smtpGrid}>
							<TextField isRequired name="host" value={host} onChange={setHost}>
								<Label>SMTP 主机</Label>
								<Input fullWidth placeholder="smtp.example.com" />
							</TextField>
							<TextField
								isRequired
								name="port"
								type="number"
								value={port}
								onChange={setPort}
							>
								<Label>端口</Label>
								<Input fullWidth min={1} max={65535} type="number" />
							</TextField>
							<TextField name="user" value={user} onChange={setUser}>
								<Label>用户名</Label>
								<Input autoComplete="username" fullWidth />
							</TextField>
							<TextField
								name="password"
								type="password"
								value={password}
								onChange={setPassword}
							>
								<Label>密码</Label>
								<Input
									autoComplete="new-password"
									fullWidth
									placeholder={
										smtp?.configured ? "留空表示不修改" : "输入 SMTP 密码"
									}
									type="password"
								/>
							</TextField>
							<TextField
								isRequired
								name="fromEmail"
								type="email"
								value={fromEmail}
								onChange={setFromEmail}
							>
								<Label>发件邮箱</Label>
								<Input fullWidth placeholder="noreply@example.com" />
							</TextField>
							<TextField
								name="fromName"
								value={fromName}
								onChange={setFromName}
							>
								<Label>发件名称</Label>
								<Input fullWidth placeholder="私人云盘" />
							</TextField>
						</div>

						<Switch isSelected={secure} onChange={setSecure}>
							<Switch.Content>
								<Switch.Control>
									<Switch.Thumb />
								</Switch.Control>
								使用 SSL/TLS（否则使用 STARTTLS）
							</Switch.Content>
						</Switch>

						<div className={styles.panelFooter}>
							<TextField
								name="testTo"
								type="email"
								value={testTo}
								onChange={setTestTo}
							>
								<Label>测试收件邮箱（可选）</Label>
								<Input
									fullWidth
									placeholder="默认发送给 SMTP 用户名或发件邮箱"
								/>
							</TextField>
							<Button
								isPending={testing}
								onPress={() => void test()}
								variant="tertiary"
							>
								<Send className="size-4" />
								{testing ? "正在发送…" : "发送测试邮件"}
							</Button>
							<Button isPending={saving} onPress={() => void save()}>
								<Save className="size-4" />
								{saving ? "正在保存…" : "保存设置"}
							</Button>
						</div>
					</div>
				)}
			</div>
		</section>
	);
}
