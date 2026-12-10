import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

/** 读取文件内容并计算 SHA-256（十六进制），供落位校验与打包任务复用。 */
export function sha256File(path: string): Promise<string> {
	const hash = createHash("sha256");
	return new Promise<string>((resolvePromise, reject) => {
		const stream = createReadStream(path);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("end", () => resolvePromise(hash.digest("hex")));
		stream.on("error", reject);
	});
}
