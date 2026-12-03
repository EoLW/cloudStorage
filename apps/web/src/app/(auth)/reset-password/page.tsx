import type { Metadata } from "next";

import { ResetPasswordForm } from "@/components/auth/reset-password-form";

export const metadata: Metadata = {
	title: "重置密码",
};

export default async function ResetPasswordPage({
	searchParams,
}: {
	searchParams: Promise<{ token?: string | string[] }>;
}) {
	const params = await searchParams;
	const tokenValue = Array.isArray(params.token)
		? params.token[0]
		: params.token;

	return <ResetPasswordForm token={tokenValue ?? ""} />;
}
