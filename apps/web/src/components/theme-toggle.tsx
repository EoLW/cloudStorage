"use client";

import { Button, Dropdown, Label } from "@heroui/react";
import { Monitor, Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import { useEffect, useState } from "react";

const OPTIONS = [
	{ id: "light", label: "浅色", icon: Sun },
	{ id: "dark", label: "深色", icon: Moon },
	{ id: "system", label: "跟随系统", icon: Monitor },
] as const;

export function ThemeToggle() {
	const { theme, setTheme, resolvedTheme } = useTheme();
	const [mounted, setMounted] = useState(false);

	useEffect(() => setMounted(true), []);

	const current = mounted ? (theme === "system" ? "system" : theme) : "system";
	const Icon = mounted && resolvedTheme === "dark" ? Moon : Sun;

	return (
		<Dropdown>
			<Button isIconOnly aria-label="切换主题" size="sm" variant="ghost">
				<Icon className="size-4" />
			</Button>
			<Dropdown.Popover placement="bottom end">
				<Dropdown.Menu onAction={(key) => setTheme(String(key))}>
					{OPTIONS.map((option) => {
						const OptionIcon = option.icon;
						return (
							<Dropdown.Item
								id={option.id}
								key={option.id}
								textValue={option.label}
							>
								<OptionIcon className="text-muted size-4" />
								<Label>{option.label}</Label>
								{current === option.id ? (
									<span className="text-accent ms-auto text-xs">当前</span>
								) : null}
							</Dropdown.Item>
						);
					})}
				</Dropdown.Menu>
			</Dropdown.Popover>
		</Dropdown>
	);
}
