import net from "node:net";

export interface CapturedMail {
	id: number;
	from: string;
	rcptTo: string[];
	to: string;
	subject: string;
	text: string;
	html: string;
	raw: string;
	receivedAt: number;
}

export interface WaitForMailOptions {
	to: string;
	subjectIncludes?: string;
	timeoutMs?: number;
}

interface ParsedHeaders {
	rawHeaders: Map<string, string>;
	bodyStartOffset: number;
}

function splitHeaderAndBody(raw: Buffer): ParsedHeaders {
	const crlfIdx = raw.indexOf("\r\n\r\n");
	const lfIdx = raw.indexOf("\n\n");
	let sepIdx = -1;
	let sepLen = 0;

	if (crlfIdx >= 0 && (lfIdx < 0 || crlfIdx <= lfIdx)) {
		sepIdx = crlfIdx;
		sepLen = 4;
	} else if (lfIdx >= 0) {
		sepIdx = lfIdx;
		sepLen = 2;
	}

	const headerBytes = sepIdx >= 0 ? raw.subarray(0, sepIdx) : raw;
	const headerText = headerBytes.toString("latin1");
	const unfolded = headerText.replace(/\r?\n[ \t]+/g, " ");
	const rawHeaders = new Map<string, string>();

	for (const line of unfolded.split(/\r?\n/)) {
		const colon = line.indexOf(":");
		if (colon <= 0) continue;
		const name = line.slice(0, colon).trim().toLowerCase();
		const value = line.slice(colon + 1).trim();
		rawHeaders.set(name, value);
	}

	return {
		rawHeaders,
		bodyStartOffset: sepIdx >= 0 ? sepIdx + sepLen : raw.length,
	};
}

function decodeCharset(bytes: Buffer, charset = "utf-8"): string {
	const normalized = charset.trim().toLowerCase() || "utf-8";
	try {
		return new TextDecoder(normalized).decode(bytes);
	} catch {
		return bytes.toString("utf8");
	}
}

function decodeQuotedPrintableBytes(input: Buffer, isHeaderQ = false): Buffer {
	const raw = input.toString("latin1");
	const stripped = isHeaderQ ? raw : raw.replace(/=\r?\n/g, "");
	const bytes: number[] = [];

	for (let i = 0; i < stripped.length; i += 1) {
		const ch = stripped[i];
		if (ch === "=" && i + 2 < stripped.length) {
			const hex = stripped.slice(i + 1, i + 3);
			if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
				bytes.push(Number.parseInt(hex, 16));
				i += 2;
				continue;
			}
		}
		if (isHeaderQ && ch === "_") {
			bytes.push(0x20);
			continue;
		}
		bytes.push(stripped.charCodeAt(i) & 0xff);
	}

	return Buffer.from(bytes);
}

function decodeRfc2047(value: string): string {
	// RFC 2047: collapse linear whitespace between adjacent encoded-words
	const collapsed = value.replace(/\?=\s+=\?/g, "?==?");
	return collapsed.replace(
		/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g,
		(_full, charset: string, encoding: string, payload: string) => {
			const upper = encoding.toUpperCase();
			if (upper === "B") {
				const bytes = Buffer.from(payload.replace(/\s+/g, ""), "base64");
				return decodeCharset(bytes, charset);
			}
			const bytes = decodeQuotedPrintableBytes(
				Buffer.from(payload, "latin1"),
				true,
			);
			return decodeCharset(bytes, charset);
		},
	);
}

function parseContentType(headerValue: string | undefined): {
	mimeType: string;
	boundary?: string;
	charset?: string;
} {
	if (!headerValue) {
		return { mimeType: "text/plain", charset: "utf-8" };
	}
	const parts = headerValue.split(";");
	const mimeType = (parts[0] ?? "text/plain").trim().toLowerCase();
	let boundary: string | undefined;
	let charset: string | undefined;

	for (const param of parts.slice(1)) {
		const eq = param.indexOf("=");
		if (eq <= 0) continue;
		const key = param.slice(0, eq).trim().toLowerCase();
		let val = param.slice(eq + 1).trim();
		if (
			(val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
			(val.startsWith("'") && val.endsWith("'") && val.length >= 2)
		) {
			val = val.slice(1, -1);
		}
		if (key === "boundary") boundary = val;
		if (key === "charset") charset = val;
	}

	return { mimeType, boundary, charset };
}

function decodeTransferEncoding(
	body: Buffer,
	transferEncoding: string | undefined,
	charset: string | undefined,
): string {
	const enc = (transferEncoding ?? "7bit").trim().toLowerCase();
	if (enc === "base64") {
		const cleaned = body.toString("ascii").replace(/\s+/g, "");
		return decodeCharset(Buffer.from(cleaned, "base64"), charset);
	}
	if (enc === "quoted-printable") {
		return decodeCharset(decodeQuotedPrintableBytes(body, false), charset);
	}
	return decodeCharset(body, charset);
}

function splitMultipart(body: Buffer, boundary: string): Buffer[] {
	const marker = Buffer.from(`--${boundary}`, "latin1");
	const parts: Buffer[] = [];
	let searchFrom = 0;

	while (searchFrom < body.length) {
		const idx = body.indexOf(marker, searchFrom);
		if (idx < 0) break;

		const afterMarker = idx + marker.length;
		// Check for closing boundary `--boundary--`
		if (
			afterMarker + 1 < body.length &&
			body[afterMarker] === 0x2d &&
			body[afterMarker + 1] === 0x2d
		) {
			break;
		}

		// Skip line break after opening boundary
		let partStart = afterMarker;
		if (body[partStart] === 0x0d && body[partStart + 1] === 0x0a) {
			partStart += 2;
		} else if (body[partStart] === 0x0a) {
			partStart += 1;
		}

		const nextIdx = body.indexOf(marker, partStart);
		if (nextIdx < 0) {
			break;
		}

		// Trim trailing CRLF / LF belonging to the next boundary line
		let partEnd = nextIdx;
		if (
			partEnd >= partStart + 2 &&
			body[partEnd - 2] === 0x0d &&
			body[partEnd - 1] === 0x0a
		) {
			partEnd -= 2;
		} else if (partEnd >= partStart + 1 && body[partEnd - 1] === 0x0a) {
			partEnd -= 1;
		}

		parts.push(body.subarray(partStart, partEnd));
		searchFrom = nextIdx;
	}

	return parts;
}

function extractMimeBodies(
	raw: Buffer,
	collected: { textParts: string[]; htmlParts: string[] },
): ParsedHeaders {
	const parsed = splitHeaderAndBody(raw);
	const body = raw.subarray(parsed.bodyStartOffset);
	const { mimeType, boundary, charset } = parseContentType(
		parsed.rawHeaders.get("content-type"),
	);
	const transferEncoding = parsed.rawHeaders.get("content-transfer-encoding");

	if (mimeType.startsWith("multipart/") && boundary) {
		for (const part of splitMultipart(body, boundary)) {
			extractMimeBodies(part, collected);
		}
		return parsed;
	}

	const decoded = decodeTransferEncoding(body, transferEncoding, charset);
	if (mimeType === "text/html") {
		collected.htmlParts.push(decoded);
	} else if (
		mimeType.startsWith("text/") ||
		!parsed.rawHeaders.has("content-type")
	) {
		collected.textParts.push(decoded);
	}

	return parsed;
}

function extractAddress(commandArg: string): string {
	const bracketMatch = commandArg.match(/<([^>]*)>/);
	if (bracketMatch?.[1] !== undefined) {
		return bracketMatch[1].trim();
	}
	return commandArg.trim();
}

export class SmtpSink {
	private server: net.Server;
	private _port = 0;
	private nextId = 1;
	private messages: CapturedMail[] = [];
	private consumedIds = new Set<number>();
	private waiters = new Set<() => void>();
	private sockets = new Set<net.Socket>();

	private constructor() {
		this.server = net.createServer((socket) => this.handleConnection(socket));
	}

	static async start(): Promise<SmtpSink> {
		const sink = new SmtpSink();
		await new Promise<void>((resolve, reject) => {
			sink.server.once("error", reject);
			sink.server.listen(0, "127.0.0.1", () => {
				sink.server.off("error", reject);
				const addr = sink.server.address();
				if (!addr || typeof addr === "string") {
					reject(new Error("无法获取 SmtpSink 监听端口"));
					return;
				}
				sink._port = addr.port;
				resolve();
			});
		});
		return sink;
	}

	get port(): number {
		return this._port;
	}

	get allMessages(): readonly CapturedMail[] {
		return this.messages;
	}

	clear(): void {
		this.messages = [];
		this.consumedIds.clear();
	}

	async close(): Promise<void> {
		for (const socket of this.sockets) {
			socket.destroy();
		}
		this.sockets.clear();
		await new Promise<void>((resolve) => {
			this.server.close(() => resolve());
		});
	}

	extractOtp(mail: CapturedMail): string {
		const match = mail.text.match(/\b(\d{6})\b/);
		if (!match?.[1]) {
			throw new Error(
				`邮件纯文本正文中未找到 6 位数字验证码 (subject=${mail.subject}, text=${mail.text})`,
			);
		}
		return match[1];
	}

	async waitForMail(options: WaitForMailOptions): Promise<CapturedMail> {
		const { to, subjectIncludes, timeoutMs = 20_000 } = options;
		const targetEmail = to.trim().toLowerCase();

		const findMatch = (): CapturedMail | undefined => {
			for (const msg of this.messages) {
				if (this.consumedIds.has(msg.id)) continue;
				const rcptMatched = msg.rcptTo.some(
					(addr) => addr.trim().toLowerCase() === targetEmail,
				);
				const headerToMatched = msg.to.toLowerCase().includes(targetEmail);
				if (!rcptMatched && !headerToMatched) continue;
				if (subjectIncludes && !msg.subject.includes(subjectIncludes)) continue;
				this.consumedIds.add(msg.id);
				return msg;
			}
			return undefined;
		};

		const existing = findMatch();
		if (existing) {
			return existing;
		}

		return await new Promise<CapturedMail>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.waiters.delete(check);
				reject(
					new Error(
						`等待邮件超时 (${timeoutMs}ms): to=${to}${subjectIncludes ? `, subjectIncludes=${subjectIncludes}` : ""}`,
					),
				);
			}, timeoutMs);

			const check = () => {
				const matched = findMatch();
				if (matched) {
					clearTimeout(timer);
					this.waiters.delete(check);
					resolve(matched);
				}
			};

			this.waiters.add(check);
		});
	}

	private notifyWaiters(): void {
		for (const waiter of [...this.waiters]) {
			waiter();
		}
	}

	private recordMessage(
		from: string,
		rcptTo: string[],
		dataLines: Buffer[],
	): void {
		// Un-dot-stuff per RFC 5321 section 4.5.2
		const unstuffed: Buffer[] = [];
		for (let i = 0; i < dataLines.length; i += 1) {
			let line = dataLines[i] ?? Buffer.alloc(0);
			if (line.length > 0 && line[0] === 0x2e) {
				line = line.subarray(1);
			}
			unstuffed.push(line);
			if (i < dataLines.length - 1) {
				unstuffed.push(Buffer.from("\r\n", "latin1"));
			}
		}

		const rawBuffer = Buffer.concat(unstuffed);
		const collected = { textParts: [] as string[], htmlParts: [] as string[] };
		const { rawHeaders } = extractMimeBodies(rawBuffer, collected);

		const subject = decodeRfc2047(rawHeaders.get("subject") ?? "");
		const toHeader = decodeRfc2047(rawHeaders.get("to") ?? rcptTo.join(", "));

		this.messages.push({
			id: this.nextId++,
			from: decodeRfc2047(rawHeaders.get("from") ?? from),
			rcptTo: [...rcptTo],
			to: toHeader,
			subject,
			text: collected.textParts.join("\n"),
			html: collected.htmlParts.join("\n"),
			raw: rawBuffer.toString("utf8"),
			receivedAt: Date.now(),
		});
		this.notifyWaiters();
	}

	private handleConnection(socket: net.Socket): void {
		this.sockets.add(socket);
		socket.on("close", () => {
			this.sockets.delete(socket);
		});
		socket.on("error", () => {
			this.sockets.delete(socket);
		});

		let buffer = Buffer.alloc(0);
		let inData = false;
		let mailFrom = "";
		let rcptTo: string[] = [];
		let dataLines: Buffer[] = [];

		socket.write("220 127.0.0.1 ESMTP CloudStorage E2E Sink\r\n");

		socket.on("data", (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);

			while (true) {
				const lfIdx = buffer.indexOf(0x0a);
				if (lfIdx < 0) {
					break;
				}
				const lineEnd =
					lfIdx > 0 && buffer[lfIdx - 1] === 0x0d ? lfIdx - 1 : lfIdx;
				const lineBuf = buffer.subarray(0, lineEnd);
				buffer = buffer.subarray(lfIdx + 1);

				if (inData) {
					if (lineBuf.length === 1 && lineBuf[0] === 0x2e) {
						inData = false;
						this.recordMessage(mailFrom, rcptTo, dataLines);
						dataLines = [];
						socket.write("250 2.0.0 OK\r\n");
					} else {
						dataLines.push(Buffer.from(lineBuf));
					}
					continue;
				}

				const line = lineBuf.toString("utf8").trim();
				if (!line) {
					continue;
				}
				const upper = line.toUpperCase();

				if (upper.startsWith("EHLO")) {
					socket.write("250-127.0.0.1\r\n250 SIZE 10485760\r\n");
				} else if (upper.startsWith("HELO")) {
					socket.write("250 127.0.0.1\r\n");
				} else if (upper.startsWith("MAIL FROM:")) {
					mailFrom = extractAddress(line.slice("MAIL FROM:".length));
					rcptTo = [];
					socket.write("250 2.1.0 OK\r\n");
				} else if (upper.startsWith("RCPT TO:")) {
					rcptTo.push(extractAddress(line.slice("RCPT TO:".length)));
					socket.write("250 2.1.5 OK\r\n");
				} else if (upper === "DATA") {
					inData = true;
					dataLines = [];
					socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
				} else if (upper === "RSET") {
					mailFrom = "";
					rcptTo = [];
					dataLines = [];
					socket.write("250 2.0.0 OK\r\n");
				} else if (upper === "NOOP") {
					socket.write("250 2.0.0 OK\r\n");
				} else if (upper === "QUIT") {
					socket.write("221 2.0.0 Bye\r\n");
					socket.end();
					return;
				} else {
					socket.write("500 5.5.1 Command unrecognized\r\n");
				}
			}
		});
	}
}

export async function createSmtpSink(): Promise<SmtpSink> {
	return await SmtpSink.start();
}
