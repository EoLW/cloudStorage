import type { Metadata } from "next";

import { LoginForm } from "@/components/auth/login-form";

export const metadata: Metadata = {
	title: "登录",
};

export default async function LoginPage({
	searchParams,
}: {
	searchParams: Promise<{ next?: string | string[] }>;
}) {
	const params = await searchParams;
	const nextValue = Array.isArray(params.next) ? params.next[0] : params.next;
	const nextPath =
		nextValue?.startsWith("/") && !nextValue.startsWith("//")
			? nextValue
			: "/files";

	return <LoginForm nextPath={nextPath} />;
}
