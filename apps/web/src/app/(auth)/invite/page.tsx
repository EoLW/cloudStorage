import type { Metadata } from "next";

import { InviteAcceptForm } from "@/components/auth/invite-accept-form";

export const metadata: Metadata = {
	title: "接受邀请",
};

export default async function InvitePage({
	searchParams,
}: {
	searchParams: Promise<{ email?: string | string[] }>;
}) {
	const params = await searchParams;
	const emailValue = Array.isArray(params.email)
		? params.email[0]
		: params.email;

	return <InviteAcceptForm initialEmail={emailValue ?? ""} />;
}
