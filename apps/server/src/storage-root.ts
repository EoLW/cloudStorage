import { resolve } from "node:path";

export const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, "../../..");

export function resolveStorageRoot(
	env: { STORAGE_ROOT?: string | null } = {},
	repoRoot?: string,
): string {
	const configured = (env.STORAGE_ROOT ?? "").trim();
	if (configured) {
		return repoRoot ? resolve(repoRoot, configured) : resolve(configured);
	}
	return resolve(repoRoot ?? DEFAULT_REPO_ROOT, "storage");
}
