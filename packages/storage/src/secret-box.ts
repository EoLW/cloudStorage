import {
	createCipheriv,
	createDecipheriv,
	createHash,
	randomBytes,
} from "node:crypto";

const ALGORITHM = "aes-256-gcm";

function deriveKey(secret: string): Buffer {
	return createHash("sha256").update(secret).digest();
}

export function encryptSecret(
	plaintext: string,
	encryptionKey: string,
): string {
	const iv = randomBytes(12);
	const cipher = createCipheriv(ALGORITHM, deriveKey(encryptionKey), iv);
	const encrypted = Buffer.concat([
		cipher.update(plaintext, "utf8"),
		cipher.final(),
	]);
	const tag = cipher.getAuthTag();
	return `v1$${iv.toString("base64")}$${tag.toString("base64")}$${encrypted.toString("base64")}`;
}

export function decryptSecret(payload: string, encryptionKey: string): string {
	const parts = payload.split("$");
	if (parts.length !== 4 || parts[0] !== "v1") {
		throw new Error("无法解密的凭据格式");
	}
	const iv = Buffer.from(parts[1] ?? "", "base64");
	const tag = Buffer.from(parts[2] ?? "", "base64");
	const data = Buffer.from(parts[3] ?? "", "base64");
	const decipher = createDecipheriv(ALGORITHM, deriveKey(encryptionKey), iv);
	decipher.setAuthTag(tag);
	return Buffer.concat([decipher.update(data), decipher.final()]).toString(
		"utf8",
	);
}

export type EncryptedCredentials = {
	accessKeyId: string;
	secretAccessKey: string;
};

export function maskAccessKey(
	accessKeyId: string | null | undefined,
): string | null {
	if (!accessKeyId) return null;
	if (accessKeyId.length <= 8) return `${accessKeyId.slice(0, 2)}****`;
	return `${accessKeyId.slice(0, 4)}****${accessKeyId.slice(-4)}`;
}
