"use client";

import {
	Alert,
	Button,
	Input,
	Label,
	Modal,
	TextArea,
	TextField,
} from "@heroui/react";
import { useEffect, useState } from "react";

import { errorMessage } from "@/lib/api";

export function NewTextFileDialog({
	open,
	onOpenChange,
	onSubmit,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onSubmit: (name: string, content: string) => Promise<void>;
}) {
	const [name, setName] = useState("未命名.txt");
	const [content, setContent] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);

	useEffect(() => {
		if (open) {
			setName("未命名.txt");
			setContent("");
			setError(null);
		}
	}, [open]);

	async function handleSubmit() {
		const trimmed = name.trim();
		if (!trimmed) {
			setError("文件名不能为空");
			return;
		}
		if (/[\\/]/.test(trimmed)) {
			setError("文件名不能包含斜杠");
			return;
		}
		setSubmitting(true);
		try {
			await onSubmit(trimmed, content);
			onOpenChange(false);
		} catch (submitError) {
			setError(errorMessage(submitError));
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<Modal.Backdrop isOpen={open} onOpenChange={onOpenChange}>
			<Modal.Container>
				<Modal.Dialog className="sm:max-w-[520px]">
					<Modal.CloseTrigger />
					<Modal.Header>
						<Modal.Heading>新建文本文件</Modal.Heading>
						<p className="text-muted text-sm">
							可先写入初始内容，创建后仍可下载编辑。
						</p>
					</Modal.Header>
					<Modal.Body className="flex flex-col gap-3">
						{error ? (
							<Alert status="danger">
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Title>无法创建</Alert.Title>
									<Alert.Description>{error}</Alert.Description>
								</Alert.Content>
							</Alert>
						) : null}
						<TextField isRequired name="name" value={name} onChange={setName}>
							<Label>文件名</Label>
							<Input autoFocus fullWidth />
						</TextField>
						<TextField name="content" value={content} onChange={setContent}>
							<Label>初始内容（可选）</Label>
							<TextArea
								className="min-h-32 font-mono"
								placeholder="在此输入文本…"
								rows={6}
							/>
						</TextField>
					</Modal.Body>
					<Modal.Footer>
						<Button slot="close" variant="secondary">
							取消
						</Button>
						<Button isPending={submitting} onPress={() => void handleSubmit()}>
							{submitting ? "正在创建…" : "创建文件"}
						</Button>
					</Modal.Footer>
				</Modal.Dialog>
			</Modal.Container>
		</Modal.Backdrop>
	);
}
