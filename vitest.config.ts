import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		include: [
			"apps/server/tests/**/*.test.ts",
			"apps/web/tests/**/*.test.ts",
		],
		environment: "node",
		testTimeout: 30_000,
		hookTimeout: 30_000,
		pool: "forks",
		fileParallelism: false,
	},
});
