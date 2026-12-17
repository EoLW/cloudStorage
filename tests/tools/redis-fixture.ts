import { once } from "node:events";
import { createServer } from "node:net";

/** 模拟探测用的两条 RESP 命令，记录完整请求以防自检意外写入配置。 */
export async function withRedisProbe(
	policy: string | null,
	probe: (url: string) => Promise<void>,
) {
	const commands: string[] = [];
	const info = `# Memory\r\nmaxmemory_policy:${policy}\r\nused_memory:42\r\n`;
	const server = createServer((socket) => {
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk) => {
			buffer += chunk;
			// 探测只包含单行 ASCII 参数，每个参数占长度和值两行。
			while (buffer.includes("\r\n")) {
				const lines = buffer.split("\r\n");
				const count = Number(lines[0]?.slice(1));
				if (!Number.isSafeInteger(count) || count <= 0) {
					socket.destroy();
					return;
				}
				const end = 1 + 2 * count;
				if (lines.length <= end) return;
				const command = lines
					.slice(1, end)
					.filter((_, i) => i % 2)
					.join(" ")
					.toUpperCase();
				buffer = lines.slice(end).join("\r\n");
				commands.push(command);
				if (command === "PING") socket.write("+PONG\r\n");
				else if (command === "INFO MEMORY" && policy !== null) {
					socket.write(`$${Buffer.byteLength(info)}\r\n${info}\r\n`);
				} else socket.write("-NOPERM permission denied\r\n");
			}
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const address = server.address();
		if (!address || typeof address === "string")
			throw new Error("未分配 Redis 测试端口");
		await probe(`redis://127.0.0.1:${address.port}`);
		return commands;
	} finally {
		server.close();
	}
}
