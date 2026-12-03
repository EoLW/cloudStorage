import { FolderOpen } from "lucide-react";

import styles from "./drive-empty.module.css";

export function DriveEmpty({
	title,
	description,
	icon,
	action,
}: {
	title: string;
	description?: string;
	icon?: React.ReactNode;
	action?: React.ReactNode;
}) {
	return (
		<div className={styles.empty}>
			<span className={styles.icon}>
				{icon ?? <FolderOpen className="size-7" strokeWidth={1.6} />}
			</span>
			<strong>{title}</strong>
			{description ? <p>{description}</p> : null}
			{action}
		</div>
	);
}
