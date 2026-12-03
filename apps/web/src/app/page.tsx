import { redirect } from "next/navigation";

import { href } from "@/lib/href";

export default function HomePage() {
	redirect(href("/files"));
}
