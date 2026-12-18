"use client";

import { Button, Input, Label, Modal, TextField } from "@heroui/react";
import { FolderOpen } from "lucide-react";
import { useState } from "react";
import { FolderPickerDialog } from "@/components/drive/folder-picker-dialog";
import { api } from "@/lib/api";
import type { RouterInputs } from "@/lib/api-types";
import { CopyButton, clientConfig } from "./mcp-config";
import styles from "./settings.module.css";

const DAY_MS = 24 * 60 * 60 * 1000;
const expiryOptions = [7, 30, 90, null] as const;
type ExpiryDays = (typeof expiryOptions)[number];
type Permission = RouterInputs["mcp"]["createCredential"]["permission"];

export function CreateMcpDialog({
	endpoint,
	onClose,
	onCreated,
}: {
	endpoint: string;
	onClose: () => void;
	onCreated: () => void;
}) {
	const [name, setName] = useState("");
	const [permission, setPermission] = useState<Permission>("read");
	const [folder, setFolder] = useState<{ id: string; name: string } | null>(
		null,
	);
	const [picking, setPicking] = useState(false);
	const [days, setDays] = useState<ExpiryDays>(30);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [token, setToken] = useState<string | null>(null);

	async function create() {
		if (submitting || !name.trim()) return;
		setSubmitting(true);
		setError(null);
		try {
			const result = await api.mcp.createCredential({
				name: name.trim(),
				permission,
				rootNodeId: folder?.id ?? null,
				expiresAt:
					days === null
						? null
						: new Date(Date.now() + days * DAY_MS).toISOString(),
			});
			setToken(result.token);
			onCreated();
		} catch {
			setError("凭据生成失败，核对文件夹和有效期后重试。");
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<>
			<Modal.Backdrop
				isOpen
				onOpenChange={(open) => {
					if (!open && !submitting) onClose();
				}}
			>
				<Modal.Container>
					<Modal.Dialog className="sm:max-w-[480px]">
						{!submitting && <Modal.CloseTrigger />}
						<Modal.Header>
							<Modal.Heading>
								{token ? "MCP 凭据已生成" : "新建 MCP 凭据"}
							</Modal.Heading>
						</Modal.Header>
						{token ? (
							<>
								<Modal.Body className={styles.tokenCard}>
									<p className="text-sm">
										令牌仅显示一次，关闭后无法再次查看。
									</p>
									<code className={styles.tokenValue}>{token}</code>
									<div className="flex flex-wrap gap-2">
										<CopyButton value={token}>复制令牌</CopyButton>
										<CopyButton value={clientConfig(endpoint, token)}>
											复制含令牌的配置
										</CopyButton>
									</div>
								</Modal.Body>
								<Modal.Footer>
									<Button slot="close">我已保存</Button>
								</Modal.Footer>
							</>
						) : (
							<>
								<Modal.Body className="flex flex-col gap-4">
									<TextField
										isDisabled={submitting}
										isRequired
										name="name"
										value={name}
										onChange={setName}
									>
										<Label>凭据名称</Label>
										<Input
											autoFocus
											fullWidth
											maxLength={100}
											placeholder="例如桌面助手"
										/>
									</TextField>
									<fieldset disabled={submitting}>
										<legend className="mb-2 text-sm font-medium">权限</legend>
										<div className="flex gap-5">
											{(["read", "readWrite"] as const).map((value) => (
												<label
													className="flex items-center gap-1.5 text-sm"
													key={value}
												>
													<input
														type="radio"
														className="accent-accent"
														name="permission"
														checked={permission === value}
														onChange={() => setPermission(value)}
													/>
													{value === "read" ? "只读" : "读写"}
												</label>
											))}
										</div>
									</fieldset>
									<div>
										<p className="mb-1 text-sm font-medium">访问范围</p>
										<div className="flex flex-wrap items-center gap-2">
											<span className="flex-1 text-sm wrap-anywhere">
												{folder?.name ?? "全文件空间"}
											</span>
											{folder && (
												<Button
													isDisabled={submitting}
													size="sm"
													variant="ghost"
													onPress={() => setFolder(null)}
												>
													改为全文件空间
												</Button>
											)}
											<Button
												isDisabled={submitting}
												size="sm"
												variant="secondary"
												onPress={() => setPicking(true)}
											>
												<FolderOpen className="size-4" />
												{folder ? "更改文件夹" : "选择文件夹"}
											</Button>
										</div>
									</div>
									<fieldset disabled={submitting}>
										<legend className="mb-2 text-sm font-medium">有效期</legend>
										<div className="flex flex-wrap gap-4">
											{expiryOptions.map((value) => (
												<label
													className="flex items-center gap-1.5 text-sm"
													key={value ?? "never"}
												>
													<input
														type="radio"
														className="accent-accent"
														name="expiry"
														checked={days === value}
														onChange={() => setDays(value)}
													/>
													{value === null ? "永不过期" : `${value} 天`}
												</label>
											))}
										</div>
									</fieldset>
									{error && (
										<p role="alert" className="text-danger text-sm">
											{error}
										</p>
									)}
								</Modal.Body>
								<Modal.Footer>
									<Button
										isDisabled={submitting}
										variant="secondary"
										slot="close"
									>
										取消
									</Button>
									<Button
										isPending={submitting}
										isDisabled={submitting || !name.trim()}
										onPress={() => void create()}
									>
										生成凭据
									</Button>
								</Modal.Footer>
							</>
						)}
					</Modal.Dialog>
				</Modal.Container>
			</Modal.Backdrop>
			<FolderPickerDialog
				open={picking}
				onOpenChange={setPicking}
				title="选择访问范围"
				excludeIds={[null]}
				confirmLabel="选择此文件夹"
				onConfirm={async (id, name) => {
					if (!id) throw new Error("进入文件夹后再选择。");
					setFolder({ id, name });
				}}
			/>
		</>
	);
}
