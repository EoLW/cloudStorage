"use client";

import { CircleAlert, X } from "lucide-react";
import { useEffect, useState } from "react";

import styles from "./auth-notice.module.css";

/**
 * 认证页的临时提示：固定悬浮在视口顶部，不占用卡片布局，并在数秒后自动消失。
 * 仅用于一次性的操作错误；页面结果状态（如“请检查邮箱”）仍保留在卡片内。
 */
export function AuthNotice({
	message,
	title = "操作未完成",
	onDismiss,
	duration = 6000,
}: {
	message: string | null;
	title?: string;
	onDismiss?: () => void;
	duration?: number;
}) {
	const [visible, setVisible] = useState(false);
	const [text, setText] = useState<string | null>(null);

	// biome-ignore lint/correctness/useExhaustiveDependencies: 仅在提示内容变化时重新计时，回调身份变化不应重置倒计时
	useEffect(() => {
		if (!message) {
			setVisible(false);
			return;
		}
		setText(message);
		setVisible(true);
		const timer = setTimeout(() => {
			setVisible(false);
			onDismiss?.();
		}, duration);
		return () => clearTimeout(timer);
	}, [message, duration]);

	if (!visible || !text) {
		return null;
	}

	return (
		<div aria-live="assertive" className={styles.notice} role="alert">
			<span aria-hidden="true" className={styles.icon}>
				<CircleAlert className="size-4" />
			</span>
			<div className={styles.body}>
				<strong>{title}</strong>
				<p>{text}</p>
			</div>
			<button
				aria-label="关闭提示"
				className={styles.close}
				onClick={() => {
					setVisible(false);
					onDismiss?.();
				}}
				type="button"
			>
				<X className="size-4" />
			</button>
		</div>
	);
}
