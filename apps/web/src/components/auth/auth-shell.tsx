"use client";

import { Cloud, FolderTree, Link2, ShieldCheck } from "lucide-react";

import styles from "./auth-shell.module.css";

const FEATURES = [
	{
		icon: FolderTree,
		title: "同名文件空间",
		description: "所有管理员共享唯一的逻辑文件树。",
	},
	{
		icon: ShieldCheck,
		title: "只读分享",
		description: "密码与有效期保护，撤销后立即失效。",
	},
	{
		icon: Link2,
		title: "WebDAV 挂载",
		description: "在 Finder 或资源管理器中直接管理文件。",
	},
];

export function AuthShell({
	title,
	description,
	children,
	footer,
}: {
	title: string;
	description?: string;
	children: React.ReactNode;
	footer?: React.ReactNode;
}) {
	return (
		<div className={styles.root}>
			<section className={styles.brand} aria-hidden="true">
				<div className={styles.brandGlow} />
				<div className={styles.brandInner}>
					<div className={styles.brandMark}>
						<Cloud className="size-5" strokeWidth={1.8} />
						<span>私人云盘</span>
					</div>
					<div className={styles.brandCopy}>
						<h1>
							属于你自己的
							<br />
							安静文件空间
						</h1>
						<p>
							无需自行开通、没有多余账户。管理员共同维护一套文件，外部访客只通过受控链接读取。
						</p>
					</div>
					<ul className={styles.features}>
						{FEATURES.map((feature) => {
							const Icon = feature.icon;
							return (
								<li key={feature.title}>
									<span className={styles.featureIcon}>
										<Icon className="size-4" strokeWidth={1.8} />
									</span>
									<span>
										<strong>{feature.title}</strong>
										<small>{feature.description}</small>
									</span>
								</li>
							);
						})}
					</ul>
					<div className={styles.preview} aria-hidden="true">
						<div className={styles.previewBar}>
							<span />
							<span />
							<span />
						</div>
						<div className={styles.previewRow}>
							<span className={styles.previewFolder} />
							<span className={styles.previewLines}>
								<i />
								<i />
							</span>
							<span className={styles.previewBadge}>文件夹</span>
						</div>
						<div className={styles.previewRow}>
							<span className={styles.previewFile} />
							<span className={styles.previewLines}>
								<i />
								<i />
							</span>
							<span className={styles.previewBadge}>12.4 MB</span>
						</div>
						<div className={styles.previewRow}>
							<span className={styles.previewImage} />
							<span className={styles.previewLines}>
								<i />
								<i />
							</span>
							<span className={styles.previewBadge}>图片</span>
						</div>
					</div>
				</div>
			</section>

			<main className={styles.panel}>
				<div className={styles.mobileBrand}>
					<span className={styles.mobileMark}>
						<Cloud className="size-4" />
					</span>
					私人云盘
				</div>
				<div className={styles.card}>
					<header className={styles.cardHeader}>
						<h2>{title}</h2>
						{description ? <p>{description}</p> : null}
					</header>
					{children}
					{footer ? (
						<footer className={styles.cardFooter}>{footer}</footer>
					) : null}
				</div>
				<p className={styles.copyright}>仅限受邀请的管理员使用 · 私人云盘</p>
			</main>
		</div>
	);
}
