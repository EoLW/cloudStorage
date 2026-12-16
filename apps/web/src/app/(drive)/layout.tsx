"use client";

import { AiChatDrawer } from "@/components/ai/ai-chat-drawer";
import { AiChatProvider } from "@/components/ai/ai-chat-provider";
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
				<AiChatProvider>
					<AppShell>{children}</AppShell>
					<AiChatDrawer />
					<UploadPanel />
					<UploadDialog />
				</AiChatProvider>
			</UploadProvider>
		</AuthGate>
	);
}
