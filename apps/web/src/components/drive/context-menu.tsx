"use client";

import { useEffect, useRef } from "react";

import styles from "./context-menu.module.css";

export type ContextMenuAction = {
	id: string;
	label: string;
	icon?: React.ComponentType<{ className?: string }>;
	danger?: boolean;
	disabled?: boolean;
	separatorBefore?: boolean;
	onSelect: () => void;
};

export function ContextMenu({
	x,
	y,
	actions,
	onClose,
}: {
	x: number;
	y: number;
	actions: ContextMenuAction[];
	onClose: () => void;
}) {
	const menuRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const handlePointer = (event: MouseEvent) => {
			if (!menuRef.current?.contains(event.target as Node)) {
				onClose();
			}
		};
		const handleKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				event.preventDefault();
				onClose();
			}
		};
		// 打开前已发生的滚动，其 scroll 事件可能在菜单挂载后的同一渲染帧才派发；
		// 等过了当前渲染帧再响应滚动关闭，避免这类过期事件立刻关掉刚打开的菜单。
		let scrollCloseArmed = false;
		const frame = requestAnimationFrame(() => {
			scrollCloseArmed = true;
		});
		const handleScroll = () => {
			if (scrollCloseArmed) {
				onClose();
			}
		};
		document.addEventListener("mousedown", handlePointer);
		document.addEventListener("keydown", handleKey);
		document.addEventListener("scroll", handleScroll, true);
		window.addEventListener("resize", onClose);

		const first = menuRef.current?.querySelector<HTMLButtonElement>(
			"button:not([disabled])",
		);
		first?.focus();

		return () => {
			cancelAnimationFrame(frame);
			document.removeEventListener("mousedown", handlePointer);
			document.removeEventListener("keydown", handleKey);
			document.removeEventListener("scroll", handleScroll, true);
			window.removeEventListener("resize", onClose);
		};
	}, [onClose]);

	const width = 208;
	const estimatedHeight = Math.min(actions.length * 36 + 16, 420);
	const left = Math.min(
		x,
		(typeof window === "undefined" ? x : window.innerWidth) - width - 8,
	);
	const top = Math.min(
		y,
		(typeof window === "undefined" ? y : window.innerHeight) -
			estimatedHeight -
			8,
	);

	function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
			return;
		}
		event.preventDefault();
		const buttons = Array.from(
			menuRef.current?.querySelectorAll<HTMLButtonElement>(
				"button:not([disabled])",
			) ?? [],
		);
		if (buttons.length === 0) {
			return;
		}
		const currentIndex = buttons.indexOf(
			document.activeElement as HTMLButtonElement,
		);
		const delta = event.key === "ArrowDown" ? 1 : -1;
		const nextIndex = (currentIndex + delta + buttons.length) % buttons.length;
		buttons[nextIndex]?.focus();
	}

	return (
		<div
			aria-label="文件操作"
			className={styles.menu}
			onKeyDown={handleKeyDown}
			ref={menuRef}
			role="menu"
			style={{ left: Math.max(8, left), top: Math.max(8, top), width }}
		>
			{actions.map((action) => {
				const Icon = action.icon;
				return (
					<div key={action.id}>
						{action.separatorBefore ? (
							<hr className={styles.separator} />
						) : null}
						<button
							className={`${styles.item} ${action.danger ? styles.danger : ""}`}
							disabled={action.disabled}
							onClick={() => {
								action.onSelect();
								onClose();
							}}
							role="menuitem"
							type="button"
						>
							{Icon ? <Icon className="size-4" /> : null}
							<span>{action.label}</span>
						</button>
					</div>
				);
			})}
		</div>
	);
}
