"use client";

import {
	Avatar,
	Button,
	Drawer,
	Dropdown,
	Label,
	SearchField,
	Separator,
	Tooltip,
} from "@heroui/react";
import { useQuery } from "@tanstack/react-query";
import {
	CloudUpload,
	LogOut,
	Menu,
	Search,
	ShieldCheck,
	Sparkles,
	UserRound,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";

import { AiChatDrawer } from "@/components/ai/ai-chat-drawer";
import { useAiChat } from "@/components/ai/ai-chat-provider";
import { useSession } from "@/components/session-provider";
import { ThemeToggle } from "@/components/theme-toggle";
import { useUploads } from "@/components/upload/upload-provider";
import { api } from "@/lib/api";
import { formatBytes, initialsOf } from "@/lib/format";
import { href } from "@/lib/href";
import styles from "./app-shell.module.css";
import { NAV_GROUPS, type NavItem, SECTION_LABELS } from "./nav";

function isActive(pathname: string, itemHref: string) {
	if (itemHref === "/files") {
		return pathname === "/files";
	}
	return pathname === itemHref || pathname.startsWith(`${itemHref}/`);
}

function SidebarNav({ onNavigate }: { onNavigate?: () => void }) {
	const pathname = usePathname();
	const { user } = useSession();
	const isFounder = user?.role === "founder";

	return (
		<nav aria-label="主导航" className={styles.nav}>
			{NAV_GROUPS.map((group) => {
				const items = group.items.filter(
					(item) => !item.founderOnly || isFounder,
				);
				if (items.length === 0) {
					return null;
				}
				return (
					<div className={styles.navGroup} key={group.label}>
						<p className={styles.navGroupLabel}>{group.label}</p>
						{items.map((item: NavItem) => {
							const Icon = item.icon;
							const active = isActive(pathname, item.href);
							return (
								<Link
									aria-current={active ? "page" : undefined}
									className={`${styles.navItem} ${active ? styles.navItemActive : ""}`}
									href={href(item.href)}
									key={item.href}
									onClick={onNavigate}
								>
									<Icon className="size-4" strokeWidth={1.9} />
									<span>{item.label}</span>
								</Link>
							);
						})}
					</div>
				);
			})}
		</nav>
	);
}

function UserMenu() {
	const { user, logout } = useSession();
	const router = useRouter();
	if (!user) {
		return null;
	}
	return (
		<Dropdown>
			<Button
				isIconOnly
				aria-label="账户菜单"
				className={styles.avatarButton}
				variant="ghost"
			>
				<Avatar size="sm">
					<Avatar.Fallback>
						{initialsOf(user.name || user.username || user.email)}
					</Avatar.Fallback>
				</Avatar>
			</Button>
			<Dropdown.Popover placement="bottom end">
				<Dropdown.Menu
					onAction={(key) => {
						if (key === "logout") {
							void logout();
						}
						if (key === "profile") {
							router.push(href("/settings/profile"));
						}
					}}
				>
					<Dropdown.Section>
						<Dropdown.Item
							id="account"
							isDisabled
							textValue={user.username ?? user.email}
						>
							<div className={styles.menuIdentity}>
								<strong>{user.name || user.username}</strong>
								<span>{user.email}</span>
								<span className={styles.roleBadge}>
									<ShieldCheck className="size-3" />
									{user.role === "founder" ? "创始人管理员" : "管理员"}
								</span>
							</div>
						</Dropdown.Item>
						<Separator />
						<Dropdown.Item id="profile" textValue="修改资料">
							<UserRound className="text-muted size-4" />
							<Label>修改资料</Label>
						</Dropdown.Item>
						<Dropdown.Item id="logout" textValue="退出登录" variant="danger">
							<LogOut className="size-4" />
							<Label>退出登录</Label>
						</Dropdown.Item>
					</Dropdown.Section>
				</Dropdown.Menu>
			</Dropdown.Popover>
		</Dropdown>
	);
}

function Topbar({ onOpenMobileNav }: { onOpenMobileNav: () => void }) {
	const pathname = usePathname();
	const router = useRouter();
	const [query, setQuery] = useState("");
	const { openDialog } = useUploads();
	const { aiDrawerOpen, isStreaming, toggleAiDrawer } = useAiChat();
	const isFilesPage = pathname === "/files";

	const section = useMemo(() => {
		const entry = Object.entries(SECTION_LABELS).find(
			([key]) => pathname === key || pathname.startsWith(`${key}/`),
		);
		return entry?.[1] ?? "管理中心";
	}, [pathname]);

	const readOnlyQuery = useQuery({
		queryKey: ["storage", "status"],
		queryFn: () => api.storage.status(),
		staleTime: 15_000,
		refetchInterval: 15_000,
		retry: false,
	});
	const readOnly = readOnlyQuery.data?.readOnly ?? false;

	return (
		<header className={styles.topbar}>
			<div className={styles.topbarLeft}>
				<Button
					isIconOnly
					aria-label="打开导航"
					className={styles.mobileMenuButton}
					onPress={onOpenMobileNav}
					size="sm"
					variant="ghost"
				>
					<Menu className="size-4" />
				</Button>
				<nav className={styles.breadcrumb} aria-label="位置">
					<span>私人云盘</span>
					<span className={styles.breadcrumbDivider}>/</span>
					<strong>{section}</strong>
				</nav>
			</div>

			<div className={styles.topbarActions}>
				<div className={styles.topbarSearch}>
					<SearchField
						aria-label="搜索文件"
						name="global-search"
						onSubmit={(value) => {
							const trimmed = value.trim();
							if (trimmed) {
								router.push(href(`/search?q=${encodeURIComponent(trimmed)}`));
							}
						}}
						value={query}
						onChange={setQuery}
					>
						<SearchField.Group>
							<SearchField.SearchIcon />
							<SearchField.Input placeholder="搜索文件与文件夹" />
							<SearchField.ClearButton />
						</SearchField.Group>
					</SearchField>
				</div>

				<Button
					isIconOnly
					aria-label="搜索"
					className={styles.mobileSearchButton}
					onPress={() => router.push(href("/search"))}
					size="sm"
					variant="ghost"
				>
					<Search className="size-4" />
				</Button>

				{isFilesPage ? (
					<Tooltip>
						<Tooltip.Trigger>
							<Button
								aria-label={aiDrawerOpen ? "关闭 AI 问答" : "打开 AI 问答"}
								aria-pressed={aiDrawerOpen}
								className="relative"
								onPress={toggleAiDrawer}
								size="sm"
								variant={aiDrawerOpen ? "primary" : "secondary"}
							>
								<Sparkles className="size-4" />
								<span className="hidden sm:inline">AI 问答</span>
								{isStreaming && !aiDrawerOpen ? (
									<span
										aria-hidden="true"
										className="bg-accent absolute -top-0.5 -right-0.5 size-2 rounded-full"
									/>
								) : null}
							</Button>
						</Tooltip.Trigger>
						<Tooltip.Content>
							{isStreaming ? "AI 正在生成回答" : "AI 文档问答"}
						</Tooltip.Content>
					</Tooltip>
				) : null}

				<Tooltip>
					<Tooltip.Trigger>
						<Button
							isIconOnly
							aria-label="上传文件或文件夹"
							isDisabled={readOnly}
							onPress={() => openDialog()}
							size="sm"
							variant="secondary"
						>
							<CloudUpload className="size-4" />
						</Button>
					</Tooltip.Trigger>
					<Tooltip.Content>
						{readOnly ? "存储同步未完成，文件空间暂时只读" : "上传文件或文件夹"}
					</Tooltip.Content>
				</Tooltip>

				<ThemeToggle />
				<UserMenu />
			</div>
		</header>
	);
}

export function AppShell({ children }: { children: React.ReactNode }) {
	const [mobileNavOpen, setMobileNavOpen] = useState(false);
	const pathname = usePathname();
	const { user } = useSession();

	const statusQuery = useQuery({
		queryKey: ["storage", "status"],
		queryFn: () => api.storage.status(),
		staleTime: 15_000,
		refetchInterval: 15_000,
		retry: false,
	});
	const usageQuery = useQuery({
		queryKey: ["storage", "usage"],
		queryFn: () => api.storage.list(),
		staleTime: 60_000,
		retry: false,
	});

	// biome-ignore lint/correctness/useExhaustiveDependencies: 路由变化时需要收起移动端导航，pathname 被有意用作触发器
	useEffect(() => {
		setMobileNavOpen(false);
	}, [pathname]);

	const readOnly = statusQuery.data?.readOnly ?? false;
	const usage = usageQuery.data?.usage;
	const isFilesPage = pathname === "/files";

	return (
		<div className={styles.shell}>
			<aside className={styles.sidebar}>
				<Link className={styles.brand} href={href("/files")}>
					<span className={styles.brandMark}>
						<CloudUpload className="size-4" strokeWidth={2} />
					</span>
					<span>
						<strong>私人云盘</strong>
						<small>共享文件空间</small>
					</span>
				</Link>

				<SidebarNav />

				<div className={styles.sidebarFooter}>
					{usage ? (
						<div className={styles.usage}>
							<div className={styles.usageHeader}>
								<span>存储使用</span>
								<span>
									{formatBytes(usage.usedBytes)}
									{usage.quotaBytes
										? ` / ${formatBytes(usage.quotaBytes)}`
										: ""}
								</span>
							</div>
							<div className={styles.usageTrack}>
								<span
									style={{
										width: `${usage.quotaBytes ? Math.min(100, (usage.usedBytes / usage.quotaBytes) * 100) : 6}%`,
									}}
								/>
							</div>
						</div>
					) : null}
					<Link className={styles.profileLink} href={href("/settings/profile")}>
						<Avatar size="sm">
							<Avatar.Fallback>
								{initialsOf(user?.name || user?.username)}
							</Avatar.Fallback>
						</Avatar>
						<span>
							<strong>{user?.name || user?.username}</strong>
							<small>
								{user?.role === "founder" ? "创始人管理员" : "管理员"}
							</small>
						</span>
					</Link>
				</div>
			</aside>

			<div className={styles.main}>
				<Topbar onOpenMobileNav={() => setMobileNavOpen(true)} />
				{readOnly ? (
					<div className={styles.readOnlyBanner} role="status">
						<ShieldCheck className="size-4" />
						初始同步尚未完成，文件空间只读。已完成
						{statusQuery.data?.syncTask
							? ` ${Math.round(statusQuery.data.syncTask.progress)}%`
							: ""}
						，请等待同步结束后再修改文件。
					</div>
				) : null}
				<main className={styles.content}>{children}</main>
				{isFilesPage ? <AiChatDrawer /> : null}
			</div>

			<Drawer.Backdrop isOpen={mobileNavOpen} onOpenChange={setMobileNavOpen}>
				<Drawer.Content placement="left">
					<Drawer.Dialog className={styles.mobileDrawer}>
						<Drawer.CloseTrigger />
						<Drawer.Header>
							<Drawer.Heading>私人云盘</Drawer.Heading>
						</Drawer.Header>
						<Drawer.Body>
							<SidebarNav onNavigate={() => setMobileNavOpen(false)} />
						</Drawer.Body>
					</Drawer.Dialog>
				</Drawer.Content>
			</Drawer.Backdrop>
		</div>
	);
}
