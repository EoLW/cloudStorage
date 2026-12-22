import { defineConfig } from "vitest/config";

import base from "./vitest.config.ts";

export default defineConfig({
	test: {
		...base.test,
		include: ["apps/server/build-smoke/**/*.test.ts"],
	},
});
