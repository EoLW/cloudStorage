import { defineConfig } from "tsdown";

export default defineConfig({
	entry: {
		index: "./src/index.ts",
		worker: "./src/worker.ts",
	},
	format: "esm",
	outDir: "./dist",
	clean: true,
	deps: {
		alwaysBundle: [/@cloudstorage\/.*/],
		// sharp 依赖平台原生包，archiver/unzipper 作为运行时依赖由 @cloudstorage/api 声明；
		// 打包进产物会让 sharp 无法按包路径解析 @img/sharp-<platform>，故保持外部引用。
		neverBundle: ["sharp", "archiver", "unzipper"],
	},
});
