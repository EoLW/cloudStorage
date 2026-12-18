import {
	and,
	type Database,
	type DriveNodeRow,
	eq,
	objectPlacements,
	type StorageConnectionRow,
	sql,
} from "@cloudstorage/db";
import { generateObjectKey } from "@cloudstorage/storage";
import { newId } from "./audit";
import { getChildren } from "./nodes";

type CopyItem = {
	newId: string;
	source: DriveNodeRow;
	parentNewId: string | null;
	objectCopy?: {
		sourceConnectionId: string;
		sourceObjectKey: string;
		newObjectKey: string;
		size: number;
		checksum: string | null;
	};
};

// 计划按父节点在前的顺序展开，配额、物理复制、范围复核和元数据提交共用这些条目。
export async function buildCopyPlan(
	db: Database,
	connection: StorageConnectionRow,
	sources: DriveNodeRow[],
) {
	const roots: Array<{ source: DriveNodeRow; items: CopyItem[] }> = [];
	const usage = { connectionId: connection.id, size: 0, largestFileBytes: 0 };

	async function append(
		items: CopyItem[],
		source: DriveNodeRow,
		parentNewId: string | null,
	) {
		const item: CopyItem = { newId: newId("node"), source, parentNewId };
		items.push(item);
		if (source.type === "folder") {
			for (const child of await getChildren(db, source.id)) {
				await append(items, child, item.newId);
			}
			return;
		}

		// 多个活跃放置只复制一份。优先同连接复制，否则按放置标识稳定选择。
		const [placement] = await db
			.select()
			.from(objectPlacements)
			.where(
				and(
					eq(objectPlacements.nodeId, source.id),
					eq(objectPlacements.status, "active"),
				),
			)
			.orderBy(
				sql`${objectPlacements.connectionId} = ${connection.id} DESC`,
				objectPlacements.id,
			)
			.limit(1);
		if (!placement) return;
		const size = Number(placement.size);
		item.objectCopy = {
			sourceConnectionId: placement.connectionId,
			sourceObjectKey: placement.objectKey,
			newObjectKey: generateObjectKey(source.extension),
			size,
			checksum: placement.checksum,
		};
		usage.size += size;
		usage.largestFileBytes = Math.max(usage.largestFileBytes, size);
	}

	for (const source of sources) {
		const items: CopyItem[] = [];
		await append(items, source, null);
		roots.push({ source, items });
	}
	return { connection, roots, usage };
}
