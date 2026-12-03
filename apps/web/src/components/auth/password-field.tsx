"use client";

import { Description, Input, Label, TextField } from "@heroui/react";
import { Eye, EyeOff } from "lucide-react";
import { useState } from "react";

export function PasswordField({
	label,
	value,
	onChange,
	autoComplete = "new-password",
	placeholder = "至少 8 个字符",
	isRequired = true,
	name,
	description,
}: {
	label: string;
	value: string;
	onChange: (value: string) => void;
	autoComplete?: string;
	placeholder?: string;
	isRequired?: boolean;
	name?: string;
	description?: string;
}) {
	const [visible, setVisible] = useState(false);

	return (
		<TextField
			isRequired={isRequired}
			name={name ?? label}
			value={value}
			onChange={onChange}
		>
			<Label>{label}</Label>
			<div className="relative">
				<Input
					autoComplete={autoComplete}
					fullWidth
					placeholder={placeholder}
					type={visible ? "text" : "password"}
				/>
				<button
					aria-label={visible ? "隐藏密码" : "显示密码"}
					className="text-muted hover:text-foreground absolute inset-y-0 right-0 grid w-10 place-items-center transition-colors"
					onClick={() => setVisible((current) => !current)}
					tabIndex={-1}
					type="button"
				>
					{visible ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
				</button>
			</div>
			{description ? <Description>{description}</Description> : null}
		</TextField>
	);
}
