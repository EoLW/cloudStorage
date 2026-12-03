import type { Metadata } from "next";

import { WebdavView } from "@/components/settings/webdav-view";

export const metadata: Metadata = {
	title: "WebDAV",
};

export default function WebdavSettingsPage() {
	return <WebdavView />;
}
