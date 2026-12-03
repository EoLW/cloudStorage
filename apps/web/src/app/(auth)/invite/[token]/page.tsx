import type { Metadata } from "next";

import { InviteAcceptForm } from "@/components/auth/invite-accept-form";

export const metadata: Metadata = {
	title: "接受邀请",
};

export default async function InvitePage({
	params,
}: {
	params: Promise<{ token: string }>;
}) {
	const { token } = await params;

	return <InviteAcceptForm token={token} />;
}
