import type { Metadata } from "next";

import { ChangePasswordForm } from "@/components/auth/change-password-form";

export const metadata: Metadata = {
	title: "修改密码",
};

export default function ChangePasswordPage() {
	return <ChangePasswordForm />;
}
