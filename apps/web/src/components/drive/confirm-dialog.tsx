"use client";

import { Alert, Button, Modal } from "@heroui/react";
import { AlertTriangle } from "lucide-react";
import { useEffect, useState } from "react";

import { errorMessage } from "@/lib/api";

export function ConfirmDialog({
	open,
	onOpenChange,
	title,
	description,
	confirmLabel = "确认",
	danger = false,
	onConfirm,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description: string;
	confirmLabel?: string;
	danger?: boolean;
	onConfirm: () => Promise<void>;
}) {
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);

	useEffect(() => {
		if (open) {
			setError(null);
			setSubmitting(false);
		}
	}, [open]);

	async function handleConfirm() {
		setSubmitting(true);
		setError(null);
		try {
			await onConfirm();
			onOpenChange(false);
		} catch (confirmError) {
			setError(errorMessage(confirmError));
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
						<Modal.Icon
							className={danger ? "bg-danger-soft text-danger" : undefined}
						>
							<AlertTriangle className="size-5" />
						</Modal.Icon>
						<Modal.Heading>{title}</Modal.Heading>
					</Modal.Header>
					<Modal.Body className="flex flex-col gap-3">
						<p className="text-muted text-sm leading-6">{description}</p>
						{error ? (
							<Alert status="danger">
								<Alert.Indicator />
								<Alert.Content>
									<Alert.Description>{error}</Alert.Description>
								</Alert.Content>
							</Alert>
						) : null}
					</Modal.Body>
					<Modal.Footer>
						<Button slot="close" variant="secondary">
							取消
						</Button>
						<Button
							isPending={submitting}
							onPress={() => void handleConfirm()}
							variant={danger ? "danger" : "primary"}
						>
							{submitting ? "正在处理…" : confirmLabel}
						</Button>
					</Modal.Footer>
				</Modal.Dialog>
			</Modal.Container>
		</Modal.Backdrop>
	);
}
