"use client";

import { Check, Minus } from "lucide-react";
import { useEffect, useRef } from "react";

import styles from "./selection-checkbox.module.css";

export function SelectionCheckbox({
	ariaLabel,
	checked,
	indeterminate = false,
	disabled = false,
	onChange,
}: {
	ariaLabel: string;
	checked: boolean;
	indeterminate?: boolean;
	disabled?: boolean;
	onChange: (checked: boolean) => void;
}) {
	const inputRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (inputRef.current) {
			inputRef.current.indeterminate = indeterminate;
		}
	}, [indeterminate]);

	return (
		<span className={styles.wrap}>
			<input
				aria-label={ariaLabel}
				checked={checked}
				className={styles.input}
				disabled={disabled}
				onChange={(event) => onChange(event.target.checked)}
				ref={inputRef}
				type="checkbox"
			/>
			<span
				aria-hidden="true"
				className={`${styles.box} ${checked || indeterminate ? styles.boxActive : ""}`}
			>
				{indeterminate ? (
					<Minus className="size-3" strokeWidth={3} />
				) : checked ? (
					<Check className="size-3" strokeWidth={3} />
				) : null}
			</span>
		</span>
	);
}
