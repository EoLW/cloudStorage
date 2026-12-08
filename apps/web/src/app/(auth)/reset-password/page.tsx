import type { Metadata } from "next";

import { ResetPasswordForm } from "@/components/auth/reset-password-form";

export const metadata: Metadata = {
	title: "重置密码",
};

export default async function ResetPasswordPage({
	searchParams,
}: {
	searchParams: Promise<{ email?: string | string[] }>;
}) {
	const params = await searchParams;
	const emailValue = Array.isArray(params.email)
		? params.email[0]
		: params.email;

	return <ResetPasswordForm initialEmail={emailValue ?? ""} />;
}
