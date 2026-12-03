import type { Metadata } from "next";

import { VerifyEmailResult } from "@/components/auth/verify-email-result";

export const metadata: Metadata = {
	title: "验证邮箱",
};

export default async function VerifyEmailPage({
	searchParams,
}: {
	searchParams: Promise<{ token?: string | string[] }>;
}) {
	const params = await searchParams;
	const tokenValue = Array.isArray(params.token)
		? params.token[0]
		: params.token;

	return <VerifyEmailResult token={tokenValue ?? ""} />;
}
