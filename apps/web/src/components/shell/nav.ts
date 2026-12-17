import {
	Clock3,
	Database,
	FolderOpen,
	Link2,
	Mail,
	Plug,
	ScrollText,
	Settings2,
	ShieldCheck,
	Sparkles,
	Star,
	Trash2,
	UserRound,
	Users,
	Waypoints,
} from "lucide-react";

export type NavItem = {
	href: string;
	label: string;
	icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
	founderOnly?: boolean;
};

export type NavGroup = {
	label: string;
	items: NavItem[];
};

export const NAV_GROUPS: NavGroup[] = [
	{
		label: "文件",
		items: [
			{ href: "/files", label: "全部文件", icon: FolderOpen },
			{ href: "/recent", label: "最近使用", icon: Clock3 },
			{ href: "/favorites", label: "收藏", icon: Star },
		],
	},
	{
		label: "共享",
		items: [
			{ href: "/shares", label: "分享管理", icon: Link2 },
			{ href: "/trash", label: "回收站", icon: Trash2 },
		],
	},
	{
		label: "系统",
		items: [
			{ href: "/storage", label: "存储", icon: Database },
			{ href: "/settings/profile", label: "个人资料", icon: UserRound },
			{ href: "/settings/webdav", label: "WebDAV", icon: Waypoints },
			{ href: "/settings/mcp", label: "MCP 接入", icon: Plug },
		],
	},
	{
		label: "治理",
		items: [
			{
				href: "/admin/users",
				label: "成员管理",
				icon: Users,
				founderOnly: true,
			},
			{
				href: "/admin/smtp",
				label: "SMTP 设置",
				icon: Mail,
				founderOnly: true,
			},
			{
				href: "/admin/ai",
				label: "AI 模型",
				icon: Sparkles,
				founderOnly: true,
			},
			{
				href: "/admin/audit",
				label: "审计日志",
				icon: ScrollText,
				founderOnly: true,
			},
		],
	},
];

export const SECTION_LABELS: Record<string, string> = {
	"/files": "全部文件",
	"/recent": "最近使用",
	"/favorites": "收藏",
	"/search": "搜索结果",
	"/shares": "分享管理",
	"/trash": "回收站",
	"/storage": "存储",
	"/settings/profile": "个人资料",
	"/settings/webdav": "WebDAV",
	"/settings/mcp": "MCP 接入",
	"/admin/users": "成员管理",
	"/admin/smtp": "SMTP 设置",
	"/admin/ai": "AI 模型",
	"/admin/audit": "审计日志",
};

export const ShieldIcon = ShieldCheck;
export const SettingsIcon = Settings2;
