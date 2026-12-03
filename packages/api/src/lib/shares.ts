import { signShareSession, verifyShareSession } from "@cloudstorage/storage";

import { badRequest } from "./errors";

export const SHARE_COOKIE_TTL_SECONDS = 30 * 60;

export type ShareExpiryInput =
	| "30m"
	| "today"
	| "7d"
	| "30d"
	| "forever"
	| number;

function shanghaiEndOfDay(now: Date): Date {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: "Asia/Shanghai",
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
	}).formatToParts(now);
	const year = parts.find((part) => part.type === "year")?.value ?? "1970";
	const month = parts.find((part) => part.type === "month")?.value ?? "01";
	const day = parts.find((part) => part.type === "day")?.value ?? "01";
	return new Date(`${year}-${month}-${day}T23:59:59+08:00`);
}

export function resolveShareExpiry(
	input: ShareExpiryInput,
	now = new Date(),
): Date | null {
	if (input === "forever") return null;
	if (input === "30m") return new Date(now.getTime() + 30 * 60 * 1000);
	if (input === "today") return shanghaiEndOfDay(now);
	if (input === "7d") return new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
	if (input === "30d")
		return new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
	if (typeof input === "number") {
		if (!Number.isFinite(input) || input <= 0) throw badRequest("有效期不合法");
		// 数值有效期按天解释，便于前端传递自定义天数。
		return new Date(now.getTime() + input * 24 * 60 * 60 * 1000);
	}
	throw badRequest("有效期不合法");
}

export function isShareExpired(
	expiresAt: Date | null,
	now = new Date(),
): boolean {
	return Boolean(expiresAt && expiresAt.getTime() <= now.getTime());
}

export function shareCookieName(shareId: string): string {
	return `share_sess_${shareId}`;
}

export function buildShareCookie(input: {
	shareId: string;
	secret: string;
	fingerprint: string;
	secure: boolean;
	now?: Date;
}): { name: string; value: string } {
	const now = input.now ?? new Date();
	const expiresAt = now.getTime() + SHARE_COOKIE_TTL_SECONDS * 1000;
	const value = signShareSession({
		secret: input.secret,
		shareId: input.shareId,
		fingerprint: input.fingerprint,
		expiresAt,
	});
	const attributes = [
		"Path=/",
		`Max-Age=${SHARE_COOKIE_TTL_SECONDS}`,
		"HttpOnly",
		"SameSite=Lax",
	];
	if (input.secure) attributes.push("Secure");
	return {
		name: shareCookieName(input.shareId),
		value: `${value}; ${attributes.join("; ")}`,
	};
}

export function clearShareCookie(shareId: string, secure: boolean): string {
	const attributes = ["Path=/", "Max-Age=0", "HttpOnly", "SameSite=Lax"];
	if (secure) attributes.push("Secure");
	return `${shareCookieName(shareId)}=; ${attributes.join("; ")}`;
}

export function isValidShareCookie(input: {
	shareId: string;
	cookieValue: string | undefined;
	secret: string;
	fingerprint: string;
	now?: Date;
}): boolean {
	if (!input.cookieValue) return false;
	return verifyShareSession({
		secret: input.secret,
		value: input.cookieValue,
		shareId: input.shareId,
		fingerprint: input.fingerprint,
		now: input.now?.getTime(),
	});
}

export function readCookie(
	cookieHeader: string | null | undefined,
	name: string,
): string | undefined {
	if (!cookieHeader) return undefined;
	for (const part of cookieHeader.split(";")) {
		const [rawKey, ...rest] = part.trim().split("=");
		if (rawKey === name) return decodeURIComponent(rest.join("="));
	}
	return undefined;
}
