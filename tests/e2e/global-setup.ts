import { execFileSync } from "node:child_process";

export default function globalSetup() {
	execFileSync("bun", ["tests/e2e/reset.ts"], {
		cwd: process.cwd(),
		stdio: "inherit",
		shell: process.platform === "win32",
	});
}
