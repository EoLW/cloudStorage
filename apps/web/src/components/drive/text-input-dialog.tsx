"use client";

import { Alert, Button, Input, Label, Modal, TextField } from "@heroui/react";
import { useEffect, useState } from "react";

import { errorMessage } from "@/lib/api";

function hasControlCharacter(value: string) {
	return Array.from(value).some((character) => {
		const code = character.codePointAt(0) ?? 0;
		return code < 32 || code === 127;
	});
}

export function TextInputDialog({
	open,
	onOpenChange,
	title,
	description,
	label,
	placeholder,
	initialValue = "",
	confirmLabel = "确定",
	onSubmit,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description?: string;
	label: string;
	placeholder?: string;
	initialValue?: string;
	confirmLabel?: string;
	onSubmit: (value: string) => Promise<void>;
}) {
	const [value, setValue] = useState(initialValue);
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);

	useEffect(() => {
		if (open) {
			setValue(initialValue);
			setError(null);
		}
	}, [initialValue, open]);

	async function handleSubmit() {
		const trimmed = value.trim();
		if (!trimmed) {
			setError("名称不能为空");
			return;
		}
		if (/[\\/]/.test(trimmed) || hasControlCharacter(trimmed)) {
			setError("名称不能包含斜杠或控制字符");
			return;
		}
		setSubmitting(true);
		try {
			await onSubmit(trimmed);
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
				<Modal.Dialog className="sm:max-w-[420px]">
					<Modal.CloseTrigger />
					<Modal.Header>
						<Modal.Heading>{title}</Modal.Heading>
						{description ? (
							<p className="text-muted text-sm">{description}</p>
						) : null}
					</Modal.Header>
					<Modal.Body className="flex flex-col gap-3">
						{error ? (
							<Alert status="danger">
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Title>无法保存</Alert.Title>
									<Alert.Description>{error}</Alert.Description>
								</Alert.Content>
							</Alert>
						) : null}
						<TextField isRequired name="name" value={value} onChange={setValue}>
							<Label>{label}</Label>
							<Input autoFocus fullWidth placeholder={placeholder} />
						</TextField>
					</Modal.Body>
					<Modal.Footer>
						<Button slot="close" variant="secondary">
							取消
						</Button>
						<Button isPending={submitting} onPress={() => void handleSubmit()}>
							{submitting ? "正在保存…" : confirmLabel}
						</Button>
					</Modal.Footer>
				</Modal.Dialog>
			</Modal.Container>
		</Modal.Backdrop>
	);
}
