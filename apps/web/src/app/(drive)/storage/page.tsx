import type { Metadata } from "next";

import { StorageView } from "@/components/storage/storage-view";

export const metadata: Metadata = {
	title: "存储",
};

export default function StoragePage() {
	return <StorageView />;
}
