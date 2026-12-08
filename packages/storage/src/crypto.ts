import {
	createHash,
	createHmac,
	timingSafeEqual as nodeTimingSafeEqual,
	randomBytes,
	scrypt as scryptCallback,
} from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(scryptCallback) as (
	password: string,
	salt: Buffer,
	keylen: number,
) => Promise<Buffer>;

const SHARE_SESSION_PREFIX = "sharesess";

export function sha256Hex(input: string | Buffer): string {
	return createHash("sha256").update(input).digest("hex");
}

export function randomToken(bytes = 32): string {
	return randomBytes(bytes).toString("base64url");
}

export function base64Url(buffer: Buffer): string {
	return buffer.toString("base64url");
}

export async function hashPassword(password: string): Promise<string> {
	const salt = randomBytes(16);
	const derived = await scrypt(password, salt, 64);
	return `scrypt$${salt.toString("base64")}$${derived.toString("base64")}`;
}

export async function verifyPasswordHash(
	password: string,
	stored: string | null,
): Promise<boolean> {
	if (!stored) return false;
	const parts = stored.split("$");
	if (parts.length !== 3 || parts[0] !== "scrypt") return false;
	const salt = Buffer.from(parts[1] ?? "", "base64");
	const expected = Buffer.from(parts[2] ?? "", "base64");
	const derived = await scrypt(password, salt, expected.length || 64);
	if (derived.length !== expected.length) return false;
	return nodeTimingSafeEqual(derived, expected);
}

export function passwordFingerprint(passwordHash: string | null): string {
	return createHash("sha256")
		.update(passwordHash ?? "no-password")
		.digest("hex")
		.slice(0, 32);
}

export function signShareSession(input: {
	secret: string;
	shareId: string;
	fingerprint: string;
	expiresAt: number;
}): string {
	const payload = `${SHARE_SESSION_PREFIX}.${input.shareId}.${input.expiresAt}.${input.fingerprint}`;
	const signature = createHmac("sha256", input.secret)
		.update(payload)
		.digest("base64url");
	return `${payload}.${signature}`;
}

export function verifyShareSession(input: {
	secret: string;
	value: string;
	shareId: string;
	fingerprint: string;
	now?: number;
}): boolean {
	const parts = input.value.split(".");
	if (parts.length !== 5) return false;
	const [prefix, shareId, expiresAtRaw, fingerprint, signature] = parts;
	if (prefix !== SHARE_SESSION_PREFIX) return false;
	if (shareId !== input.shareId) return false;
	if (fingerprint !== input.fingerprint) return false;
	const expiresAt = Number(expiresAtRaw);
	if (!Number.isFinite(expiresAt) || expiresAt <= (input.now ?? Date.now()))
		return false;
	const payload = `${prefix}.${shareId}.${expiresAtRaw}.${fingerprint}`;
	const expected = createHmac("sha256", input.secret)
		.update(payload)
		.digest("base64url");
	const a = Buffer.from(signature ?? "", "utf8");
	const b = Buffer.from(expected);
	if (a.length !== b.length) return false;
	return nodeTimingSafeEqual(a, b);
}

export { SHARE_SESSION_PREFIX };
