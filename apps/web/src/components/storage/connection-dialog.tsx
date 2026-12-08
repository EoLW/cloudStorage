"use client";

import {
	Alert,
	Button,
	Input,
	Label,
	ListBox,
	Modal,
	Select,
	Switch,
	TextField,
} from "@heroui/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { api, errorMessage } from "@/lib/api";
import type {
	StorageConnectionInfo,
	StorageConnectionInput,
	StorageTestResult,
} from "@/lib/api-types";

const TYPE_OPTIONS = [
	{ id: "local", label: "本地存储" },
	{ id: "s3", label: "S3 兼容" },
	{ id: "cos", label: "腾讯云 COS" },
	{ id: "oss", label: "阿里云 OSS" },
] as const;

const GB = 1024 ** 3;

export function ConnectionDialog({
	open,
	onOpenChange,
	connection,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	connection: StorageConnectionInfo | null;
}) {
	const queryClient = useQueryClient();
	const editing = Boolean(connection);
	const [name, setName] = useState("");
	const [type, setType] = useState<StorageConnectionInput["type"]>("s3");
	const [basePath, setBasePath] = useState("/");
	const [bucket, setBucket] = useState("");
	const [region, setRegion] = useState("");
	const [endpoint, setEndpoint] = useState("");
	const [accessKeyId, setAccessKeyId] = useState("");
	const [secretAccessKey, setSecretAccessKey] = useState("");
	const [forcePathStyle, setForcePathStyle] = useState(false);
	const [quotaGb, setQuotaGb] = useState("");
	const [enabled, setEnabled] = useState(true);
	const [testResult, setTestResult] = useState<StorageTestResult | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [testing, setTesting] = useState(false);
	const [submitting, setSubmitting] = useState(false);

	useEffect(() => {
		if (!open) {
			return;
		}
		setError(null);
		setTestResult(null);
		if (connection) {
			setName(connection.name);
			setType(connection.type);
			setBasePath(connection.basePath || "/");
			setBucket(connection.bucket ?? "");
			setRegion(connection.region ?? "");
			setEndpoint(connection.endpoint ?? "");
			setAccessKeyId("");
			setSecretAccessKey("");
			setForcePathStyle(connection.forcePathStyle);
			setQuotaGb(
				connection.quotaBytes ? String(connection.quotaBytes / GB) : "",
			);
			setEnabled(connection.enabled);
		} else {
			setName("");
			setType("s3");
			setBasePath("/");
			setBucket("");
			setRegion("");
			setEndpoint("");
			setAccessKeyId("");
			setSecretAccessKey("");
			setForcePathStyle(false);
			setQuotaGb("");
			setEnabled(true);
		}
	}, [connection, open]);

	function buildInput(): StorageConnectionInput {
		const quota = quotaGb.trim() ? Math.round(Number(quotaGb) * GB) : null;
		return {
			name: name.trim(),
			type,
			basePath: basePath.trim() || "/",
			bucket: type === "local" ? undefined : bucket.trim() || undefined,
			region: type === "local" ? undefined : region.trim() || undefined,
			endpoint: type === "local" ? undefined : endpoint.trim() || undefined,
			accessKeyId:
				type === "local" ? undefined : accessKeyId.trim() || undefined,
			secretAccessKey:
				type === "local" ? undefined : secretAccessKey || undefined,
			forcePathStyle,
			quotaBytes: Number.isFinite(quota as number) ? quota : null,
			enabled,
		};
	}

	function validate() {
		if (!name.trim()) {
			setError("请填写连接名称");
			return false;
		}
		if (type !== "local") {
			if (!bucket.trim()) {
				setError("请填写 Bucket");
				return false;
			}
			if (!endpoint.trim()) {
				setError("请填写 Endpoint");
				return false;
			}
			if (!editing && (!accessKeyId.trim() || !secretAccessKey)) {
				setError("请填写 Access Key 与 Secret Key");
				return false;
			}
			if (
				editing &&
				(accessKeyId.trim() || secretAccessKey) &&
				(!accessKeyId.trim() || !secretAccessKey)
			) {
				setError("更新云凭据时必须同时填写 Access Key 和 Secret Key");
				return false;
			}
		}
		if (
			quotaGb.trim() &&
			(!Number.isFinite(Number(quotaGb)) || Number(quotaGb) < 0)
		) {
			setError("容量配额必须是非负数字");
			return false;
		}
		return true;
	}

	async function handleTest() {
		if (!validate()) {
			return;
		}
		setTesting(true);
		setError(null);
		setTestResult(null);
		try {
			const result = await api.storage.test(buildInput());
			setTestResult(result);
		} catch (testError) {
			setError(errorMessage(testError));
		} finally {
			setTesting(false);
		}
	}

	async function handleSubmit() {
		if (!validate()) {
			return;
		}
		setSubmitting(true);
		setError(null);
		try {
			const input = buildInput();
			if (connection) {
				await api.storage.update({
					id: connection.id,
					...input,
					secretAccessKey: secretAccessKey || undefined,
				});
				toast.success("连接配置已更新");
			} else {
				await api.storage.create(input);
				toast.success("存储连接已创建");
			}
			await queryClient.invalidateQueries({ queryKey: ["storage"] });
			onOpenChange(false);
		} catch (submitError) {
			setError(errorMessage(submitError));
		} finally {
			setSubmitting(false);
		}
	}

	const isLocal = type === "local";

	return (
		<Modal.Backdrop isOpen={open} onOpenChange={onOpenChange}>
			<Modal.Container scroll="inside">
				<Modal.Dialog className="sm:max-w-[600px]">
					<Modal.CloseTrigger />
					<Modal.Header>
						<Modal.Heading>
							{editing ? "编辑存储连接" : "新建存储连接"}
						</Modal.Heading>
						<p className="text-muted text-sm">
							凭据在服务端加密保存。云连接只能操作系统配置的基础路径。
						</p>
					</Modal.Header>
					<Modal.Body className="flex flex-col gap-4">
						{error ? (
							<Alert status="danger">
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Title>无法保存</Alert.Title>
									<Alert.Description>{error}</Alert.Description>
								</Alert.Content>
							</Alert>
						) : null}
						{testResult ? (
							<Alert status={testResult.ok ? "success" : "warning"}>
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Title>
										{testResult.ok ? "连接测试通过" : "连接测试存在问题"}
									</Alert.Title>
									<Alert.Description>
										{testResult.message}
										<span className="mt-1 block text-xs">
											读取 {testResult.read ? "✓" : "✗"} · 写入{" "}
											{testResult.write ? "✓" : "✗"} · 删除{" "}
											{testResult.delete ? "✓" : "✗"} · CORS{" "}
											{testResult.cors ? "✓" : "✗"}
										</span>
									</Alert.Description>
								</Alert.Content>
							</Alert>
						) : null}

						<div className="grid gap-3 sm:grid-cols-2">
							<TextField isRequired name="name" value={name} onChange={setName}>
								<Label>连接名称</Label>
								<Input fullWidth placeholder="例如：本地主存储" />
							</TextField>
							<Select
								isDisabled={editing && connection?.type === "local"}
								selectedKey={type}
								onSelectionChange={(key) => {
									if (key) {
										setType(key as StorageConnectionInput["type"]);
									}
								}}
							>
								<Label>类型</Label>
								<Select.Trigger>
									<Select.Value />
									<Select.Indicator />
								</Select.Trigger>
								<Select.Popover>
									<ListBox>
										{TYPE_OPTIONS.map((option) => (
											<ListBox.Item
												id={option.id}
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
						</div>

						{!isLocal ? (
							<>
								<div className="grid gap-3 sm:grid-cols-2">
									<TextField
										isRequired
										name="bucket"
										value={bucket}
										onChange={setBucket}
									>
										<Label>Bucket</Label>
										<Input fullWidth placeholder="my-bucket" />
									</TextField>
									<TextField name="region" value={region} onChange={setRegion}>
										<Label>Region</Label>
										<Input fullWidth placeholder="ap-guangzhou" />
									</TextField>
								</div>
								<TextField
									name="endpoint"
									value={endpoint}
									onChange={setEndpoint}
								>
									<Label>Endpoint</Label>
									<Input
										fullWidth
										placeholder="https://cos.ap-guangzhou.myqcloud.com"
									/>
								</TextField>
								<div className="grid gap-3 sm:grid-cols-2">
									<TextField
										name="accessKeyId"
										value={accessKeyId}
										onChange={setAccessKeyId}
									>
										<Label>Access Key ID</Label>
										<Input
											fullWidth
											placeholder={
												connection?.accessKeyMasked ??
												"仅保存掩码，编辑时留空表示不变"
											}
										/>
									</TextField>
									<TextField
										name="secretAccessKey"
										value={secretAccessKey}
										onChange={setSecretAccessKey}
									>
										<Label>Secret Access Key</Label>
										<Input
											fullWidth
											placeholder={editing ? "留空表示不修改" : "输入密钥"}
											type="password"
										/>
									</TextField>
								</div>
								<Switch
									isSelected={forcePathStyle}
									onChange={setForcePathStyle}
								>
									<Switch.Content>
										<Switch.Control>
											<Switch.Thumb />
										</Switch.Control>
										使用路径样式（Path Style）
									</Switch.Content>
								</Switch>
							</>
						) : null}

						<div className="grid gap-3 sm:grid-cols-2">
							<TextField
								name="basePath"
								value={basePath}
								onChange={setBasePath}
							>
								<Label>基础路径</Label>
								<Input fullWidth placeholder="/" />
							</TextField>
							<TextField
								name="quotaGb"
								type="number"
								value={quotaGb}
								onChange={setQuotaGb}
							>
								<Label>容量配额（GB，留空不限制）</Label>
								<Input
									fullWidth
									min={0}
									placeholder="例如：500"
									type="number"
								/>
							</TextField>
						</div>

						<Switch isSelected={enabled} onChange={setEnabled}>
							<Switch.Content>
								<Switch.Control>
									<Switch.Thumb />
								</Switch.Control>
								启用此连接
							</Switch.Content>
						</Switch>
					</Modal.Body>
					<Modal.Footer>
						<Button
							isPending={testing}
							onPress={() => void handleTest()}
							variant="tertiary"
						>
							{testing ? "正在测试…" : "测试连接"}
						</Button>
						<Button slot="close" variant="secondary">
							取消
						</Button>
						<Button isPending={submitting} onPress={() => void handleSubmit()}>
							{submitting ? "正在保存…" : editing ? "保存修改" : "创建连接"}
						</Button>
					</Modal.Footer>
				</Modal.Dialog>
			</Modal.Container>
		</Modal.Backdrop>
	);
}
