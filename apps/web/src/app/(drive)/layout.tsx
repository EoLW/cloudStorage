"use client";

import { AuthGate } from "@/components/session-provider";
import { AppShell } from "@/components/shell/app-shell";
import { UploadDialog } from "@/components/upload/upload-dialog";
import { UploadPanel } from "@/components/upload/upload-panel";
import { UploadProvider } from "@/components/upload/upload-provider";

export default function DriveLayout({
	children,
}: {
	children: React.ReactNode;
}) {
	return (
		<AuthGate>
			<UploadProvider>
				<AppShell>{children}</AppShell>
				<UploadPanel />
				<UploadDialog />
			</UploadProvider>
		</AuthGate>
	);
}
