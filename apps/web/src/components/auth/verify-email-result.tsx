"use client";

import { Alert, Button, Spinner } from "@heroui/react";
import { ArrowLeft, MailCheck } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { AuthShell } from "@/components/auth/auth-shell";
import { api, errorMessage } from "@/lib/api";
import { href } from "@/lib/href";

type State =
	| { status: "loading" }
	| { status: "success" }
	| { status: "error"; message: string };

export function VerifyEmailResult({ token }: { token: string }) {
	const [state, setState] = useState<State>({ status: "loading" });
	const started = useRef(false);

	useEffect(() => {
		if (started.current) {
			return;
		}
		started.current = true;
		if (!token) {
			setState({
				status: "error",
				message: "缺少验证令牌，请重新打开邮件中的链接。",
			});
			return;
		}
		api.auth
			.verifyEmail({ token })
			.then(() => setState({ status: "success" }))
			.catch((error: unknown) =>
				setState({ status: "error", message: errorMessage(error) }),
			);
	}, [token]);

	return (
		<AuthShell
			title="验证邮箱"
			description="验证成功后，该邮箱可以用于登录和密码找回。"
			footer={
				<Link
					className="text-accent inline-flex w-fit items-center gap-1.5 font-medium hover:underline"
					href={href("/login")}
				>
					<ArrowLeft className="size-3.5" />
					返回登录
				</Link>
			}
		>
			{state.status === "loading" ? (
				<div className="border-border bg-surface-secondary text-muted flex items-center gap-3 rounded-xl border px-4 py-6 text-sm">
					<Spinner size="sm" />
					正在验证邮箱…
				</div>
			) : state.status === "success" ? (
				<div className="flex flex-col gap-4">
					<Alert status="success">
						<Alert.Indicator />
						<Alert.Content>
							<Alert.Title>邮箱已验证</Alert.Title>
							<Alert.Description>
								现在可以使用该邮箱登录或接收密码重置邮件。
							</Alert.Description>
						</Alert.Content>
					</Alert>
					<Button fullWidth onPress={() => (window.location.href = "/login")}>
						<MailCheck className="size-4" />
						前往登录
					</Button>
				</div>
			) : (
				<Alert status="danger">
					<Alert.Indicator />
					<Alert.Content>
						<Alert.Title>验证失败</Alert.Title>
						<Alert.Description>{state.message}</Alert.Description>
					</Alert.Content>
				</Alert>
			)}
		</AuthShell>
	);
}
