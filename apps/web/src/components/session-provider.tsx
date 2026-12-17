"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { createContext, use, useCallback, useEffect, useMemo } from "react";
import { toast } from "sonner";

import { api, errorMessage } from "@/lib/api";
import type { AdminUser } from "@/lib/api-types";
import { href } from "@/lib/href";

type SessionValue = {
	user: AdminUser | null;
	mustChangePassword: boolean;
	isLoading: boolean;
	isError: boolean;
	refresh: () => Promise<void>;
	logout: () => Promise<void>;
};

const SessionContext = createContext<SessionValue | null>(null);

export const sessionQueryKey = ["auth", "session"] as const;

export function SessionProvider({ children }: { children: React.ReactNode }) {
	const queryClient = useQueryClient();
	const router = useRouter();

	const sessionQuery = useQuery({
		queryKey: sessionQueryKey,
		queryFn: () => api.auth.session(),
		retry: false,
		staleTime: 30_000,
		refetchOnWindowFocus: false,
	});

	const refresh = useCallback(async () => {
		await queryClient.invalidateQueries({ queryKey: sessionQueryKey });
	}, [queryClient]);

	const logout = useCallback(async () => {
		try {
			await api.auth.logout();
		} catch (error) {
			toast.error(errorMessage(error));
		} finally {
			queryClient.setQueryData(sessionQueryKey, null);
			queryClient.removeQueries({ queryKey: ["uploads"] });
			queryClient.removeQueries({ queryKey: ["ai"] });
			router.replace(href("/login"));
		}
	}, [queryClient, router]);

	const value = useMemo<SessionValue>(
		() => ({
			user: sessionQuery.data?.user ?? null,
			mustChangePassword: sessionQuery.data?.mustChangePassword ?? false,
			isLoading: sessionQuery.isPending,
			isError: sessionQuery.isError,
			refresh,
			logout,
		}),
		[
			logout,
			refresh,
			sessionQuery.data?.mustChangePassword,
			sessionQuery.data?.user,
			sessionQuery.isError,
			sessionQuery.isPending,
		],
	);

	return <SessionContext value={value}>{children}</SessionContext>;
}

export function useSession() {
	const value = use(SessionContext);
	if (!value) {
		throw new Error("useSession 必须在 SessionProvider 内使用");
	}
	return value;
}

export function AuthGate({ children }: { children: React.ReactNode }) {
	const { user, mustChangePassword, isLoading } = useSession();
	const router = useRouter();

	useEffect(() => {
		if (isLoading) {
			return;
		}
		if (!user) {
			const next =
				typeof window === "undefined"
					? "/files"
					: `${window.location.pathname}${window.location.search}`;
			router.replace(href(`/login?next=${encodeURIComponent(next)}`));
			return;
		}
		if (mustChangePassword) {
			router.replace(href("/change-password"));
		}
	}, [isLoading, mustChangePassword, router, user]);

	if (isLoading) {
		return (
			<div
				className="bg-background grid min-h-svh place-items-center"
				aria-busy="true"
			>
				<div className="text-muted flex flex-col items-center gap-4 text-sm">
					<span className="border-border border-t-accent size-8 animate-spin rounded-full border-2" />
					正在恢复会话…
				</div>
			</div>
		);
	}

	if (!user || mustChangePassword) {
		return null;
	}

	return children;
}
