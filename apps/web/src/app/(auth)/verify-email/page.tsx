import type { Metadata } from "next";

import { VerifyEmailResult } from "@/components/auth/verify-email-result";

export const metadata: Metadata = {
	title: "验证邮箱",
};

export default function VerifyEmailPage() {
	return <VerifyEmailResult />;
}
