import type { Metadata } from "next";

import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";

export const metadata: Metadata = {
	title: "找回密码",
};

export default function ForgotPasswordPage() {
	return <ForgotPasswordForm />;
}
