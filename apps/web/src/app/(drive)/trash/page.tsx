import type { Metadata } from "next";

import { TrashView } from "@/components/trash/trash-view";

export const metadata: Metadata = {
	title: "回收站",
};

export default function TrashPage() {
	return <TrashView />;
}
