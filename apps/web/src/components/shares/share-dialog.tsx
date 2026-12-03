"use client";

import {
	Alert,
	Button,
	Input,
	Label,
	ListBox,
	Modal,
	Select,
	TextField,
} from "@heroui/react";
import { Check, Copy, Link2, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { PasswordField } from "@/components/auth/password-field";
import { api, errorMessage, sharePageUrl } from "@/lib/api";
import type { FileNode, ShareExpiry } from "@/lib/api-types";
import { rememberShareLink } from "@/lib/share-link-store";

const EXPIRY_OPTIONS: { id: ShareExpiry | "custom"; label: string }[] = [
	{ id: "30m", label: "30 分钟" },
	{ id: "today", label: "今天 23:59" },
	{ id: "7d", label: "7 天" },
	{ id: "30d", label: "30 天" },
	{ id: "forever", label: "永久有效" },
	{ id: "custom", label: "自定义天数" },
];

export function ShareDialog({
	node,
	open,
	onOpenChange,
}: {
	node: FileNode | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const [password, setPassword] = useState("");
	const [expiryKey, setExpiryKey] = useState<ShareExpiry | "custom">("7d");
	const [customDays, setCustomDays] = useState("7");
	const [displayName, setDisplayName] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [result, setResult] = useState<{
		url: string;
		expiresAt: string | null;
		hasPassword: boolean;
	} | null>(null);
	const [copied, setCopied] = useState(false);

	useEffect(() => {
		if (open) {
			setPassword("");
			setExpiryKey("7d");
			setCustomDays("7");
			setDisplayName(node?.name ?? "");
			setError(null);
			setResult(null);
			setCopied(false);
		}
	}, [node?.name, open]);

	async function handleCreate() {
		if (!node) {
			return;
		}
		setError(null);
		if (password && password.length < 8) {
			setError("分享密码至少 8 个字符");
			return;
		}
		let expiresIn: ShareExpiry = "forever";
		if (expiryKey === "custom") {
			const days = Number(customDays);
			if (!Number.isInteger(days) || days < 1 || days > 3650) {
				setError("自定义有效期需为 1 到 3650 天之间的整数");
				return;
			}
			expiresIn = days;
		} else {
			expiresIn = expiryKey;
		}
		setSubmitting(true);
		try {
			const created = await api.shares.create({
				nodeId: node.id,
				password: password || null,
				expiresIn,
				displayName: displayName.trim() || undefined,
			});
			const url = created.url?.startsWith("http")
				? created.url
				: sharePageUrl(created.token);
			if (typeof window !== "undefined") {
				rememberShareLink(created.share.id, url);
			}
			setResult({
				url,
				expiresAt: created.share.expiresAt,
				hasPassword: created.share.hasPassword,
			});
			toast.success("分享链接已创建");
		} catch (createError) {
			setError(errorMessage(createError));
		} finally {
			setSubmitting(false);
		}
	}

	async function copyLink() {
		if (!result) {
			return;
		}
		try {
			await navigator.clipboard.writeText(result.url);
			setCopied(true);
			toast.success("链接已复制");
			setTimeout(() => setCopied(false), 2000);
		} catch {
			toast.error("复制失败，请手动选择链接复制");
		}
	}

	return (
		<Modal.Backdrop isOpen={open} onOpenChange={onOpenChange}>
			<Modal.Container>
				<Modal.Dialog className="sm:max-w-[520px]">
					<Modal.CloseTrigger />
					<Modal.Header>
						<Modal.Icon className="bg-accent-soft text-accent">
							<Link2 className="size-5" />
						</Modal.Icon>
						<Modal.Heading>分享「{node?.name ?? ""}」</Modal.Heading>
						<p className="text-muted text-sm">
							分享链接始终指向实时内容。撤销、删除或移入回收站后立即失效。
						</p>
					</Modal.Header>
					<Modal.Body className="flex flex-col gap-4">
						{error ? (
							<Alert status="danger">
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Title>无法创建分享</Alert.Title>
									<Alert.Description>{error}</Alert.Description>
								</Alert.Content>
							</Alert>
						) : null}

						{result ? (
							<div className="flex flex-col gap-3">
								<Alert status="success">
									<Alert.Indicator />
									<Alert.Content>
										<Alert.Title>链接已就绪</Alert.Title>
										<Alert.Description>
											{result.hasPassword
												? "访问者需要输入密码才能查看。"
												: "任何人持链接均可只读访问。"}
											{result.expiresAt
												? ` 有效期至 ${new Date(result.expiresAt).toLocaleString("zh-CN")}。`
												: " 永久有效。"}
										</Alert.Description>
									</Alert.Content>
								</Alert>
								<TextField isReadOnly aria-label="分享链接" value={result.url}>
									<Label>分享链接</Label>
									<Input fullWidth readOnly />
								</TextField>
								<Button
									fullWidth
									onPress={() => void copyLink()}
									variant="secondary"
								>
									{copied ? (
										<Check className="size-4" />
									) : (
										<Copy className="size-4" />
									)}
									{copied ? "已复制" : "复制链接"}
								</Button>
								<p className="text-muted flex items-center gap-1.5 text-xs">
									<ShieldCheck className="size-3.5" />
									分享页不会显示管理员邮箱、内部 ID 或物理存储信息。
								</p>
							</div>
						) : (
							<>
								<TextField
									name="displayName"
									value={displayName}
									onChange={setDisplayName}
								>
									<Label>分享展示名称（可选）</Label>
									<Input fullWidth placeholder={node?.name} />
								</TextField>
								<PasswordField
									autoComplete="new-password"
									description="可选。设置后访问者需要输入密码，解锁有效期 30 分钟。"
									isRequired={false}
									label="访问密码"
									name="sharePassword"
									onChange={setPassword}
									placeholder="留空表示不设密码"
									value={password}
								/>
								<Select
									className="w-full"
									selectedKey={String(expiryKey)}
									onSelectionChange={(key) => {
										if (key) {
											setExpiryKey(key as ShareExpiry | "custom");
										}
									}}
								>
									<Label>链接有效期</Label>
									<Select.Trigger>
										<Select.Value />
										<Select.Indicator />
									</Select.Trigger>
									<Select.Popover>
										<ListBox>
											{EXPIRY_OPTIONS.map((option) => (
												<ListBox.Item
													id={String(option.id)}
													key={option.id}
													textValue={option.label}
												>
													{option.label}
													<ListBox.ItemIndicator />
												</ListBox.Item>
											))}
										</ListBox>
									</Select.Popover>
								</Select>
								{expiryKey === "custom" ? (
									<TextField
										name="customDays"
										type="number"
										value={customDays}
										onChange={setCustomDays}
									>
										<Label>有效期天数</Label>
										<Input fullWidth min={1} max={3650} type="number" />
									</TextField>
								) : null}
							</>
						)}
					</Modal.Body>
					<Modal.Footer>
						{result ? (
							<Button slot="close">完成</Button>
						) : (
							<>
								<Button slot="close" variant="secondary">
									取消
								</Button>
								<Button
									isPending={submitting}
									onPress={() => void handleCreate()}
								>
									{submitting ? "正在创建…" : "创建分享链接"}
								</Button>
							</>
						)}
					</Modal.Footer>
				</Modal.Dialog>
			</Modal.Container>
		</Modal.Backdrop>
	);
}
