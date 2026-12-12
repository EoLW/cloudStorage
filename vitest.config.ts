import { defineConfig } from "vitest/config";

import { configureTestTempDir } from "./test-temp";

const testTmpDir = configureTestTempDir();

export default defineConfig({
	test: {
		include: [
			"apps/server/tests/**/*.test.ts",
			"apps/web/tests/**/*.test.ts",
			"tests/tools/**/*.test.ts",
		],
		environment: "node",
		testTimeout: 30_000,
		hookTimeout: 30_000,
		pool: "forks",
		fileParallelism: false,
		env: testTmpDir ? { TMP: testTmpDir, TEMP: testTmpDir } : {},
	},
});
