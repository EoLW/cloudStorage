import type { Metadata } from "next";

import { PublicShareView } from "@/components/shares/public-share-view";

export const metadata: Metadata = {
	title: "分享内容",
	robots: {
		index: false,
		follow: false,
		nocache: true,
	},
};

export default async function PublicSharePage({
	params,
}: {
	params: Promise<{ token: string }>;
}) {
	const { token } = await params;

	return <PublicShareView token={token} />;
}
