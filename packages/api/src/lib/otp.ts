import {
	createHmac,
	randomBytes,
	randomInt,
	timingSafeEqual,
} from "node:crypto";

import {
	adminInvites,
	and,
	type Database,
	desc,
	emailVerificationTokens,
	eq,
	gt,
	isNull,
	lt,
	passwordResetTokens,
	sql,
} from "@cloudstorage/db";
import { z } from "zod";

import { badRequest, tooManyRequests } from "./errors";

export const OTP_COOLDOWN_MS = 60_000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_TTL_MS = {
	change_email: 10 * 60_000,
	password_reset: 10 * 60_000,
	admin_invite: 24 * 60 * 60_000,
} as const;

export type OtpPurpose = keyof typeof OTP_TTL_MS;

export const otpCodeSchema = z
	.string()
	.trim()
	.regex(/^\d{6}$/, "请输入 6 位数字验证码");

export function normalizeOtpEmail(email: string): string {
	return email.trim().toLowerCase();
}

export function generateNumericOtp(): string {
	return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

function computeOtpMacHex(params: {
	secret: string;
	purpose: OtpPurpose;
	email: string;
	recordId: string;
	salt: string;
	code: string;
}): string {
	const normalizedEmail = normalizeOtpEmail(params.email);
	return createHmac("sha256", params.secret)
		.update(
			`otp:v1:${params.purpose}:${normalizedEmail}:${params.recordId}:${params.salt}:${params.code}`,
		)
		.digest("hex");
}

export function hashOtp(params: {
	secret: string;
	purpose: OtpPurpose;
	email: string;
	recordId: string;
	code: string;
	salt?: string;
}): string {
	const salt = params.salt ?? randomBytes(16).toString("hex");
	const mac = computeOtpMacHex({ ...params, salt });
	return `v1:${salt}:${mac}`;
}

export function verifyOtpHash(params: {
	secret: string;
	purpose: OtpPurpose;
	email: string;
	recordId: string;
	code: string;
	tokenHash: string;
}): boolean {
	if (!/^\d{6}$/.test(params.code)) return false;
	const parts = params.tokenHash.split(":");
	if (parts.length !== 3 || parts[0] !== "v1") return false;
	const salt = parts[1];
	const actualMacHex = parts[2];
	if (!salt || !actualMacHex || !/^[0-9a-f]{64}$/i.test(actualMacHex)) {
		return false;
	}
	const expectedMacHex = computeOtpMacHex({
		secret: params.secret,
		purpose: params.purpose,
		email: params.email,
		recordId: params.recordId,
		salt,
		code: params.code,
	});
	const actualBuf = Buffer.from(actualMacHex, "hex");
	const expectedBuf = Buffer.from(expectedMacHex, "hex");
	if (actualBuf.length === 0 || actualBuf.length !== expectedBuf.length) {
		return false;
	}
	return timingSafeEqual(actualBuf, expectedBuf);
}

export async function enforceOtpCooldown(
	db: Pick<Database, "select">,
	params: { purpose: OtpPurpose; email: string; now: Date },
): Promise<void> {
	const email = normalizeOtpEmail(params.email);
	let latest: { createdAt: Date } | undefined;

	if (params.purpose === "change_email") {
		const rows = await db
			.select({ createdAt: emailVerificationTokens.createdAt })
			.from(emailVerificationTokens)
			.where(
				and(
					eq(emailVerificationTokens.email, email),
					eq(emailVerificationTokens.purpose, "change_email"),
				),
			)
			.orderBy(desc(emailVerificationTokens.createdAt))
			.limit(1);
		latest = rows[0];
	} else if (params.purpose === "password_reset") {
		const rows = await db
			.select({ createdAt: passwordResetTokens.createdAt })
			.from(passwordResetTokens)
			.where(eq(passwordResetTokens.email, email))
			.orderBy(desc(passwordResetTokens.createdAt))
			.limit(1);
		latest = rows[0];
	} else {
		const rows = await db
			.select({ createdAt: adminInvites.createdAt })
			.from(adminInvites)
			.where(eq(adminInvites.email, email))
			.orderBy(desc(adminInvites.createdAt))
			.limit(1);
		latest = rows[0];
	}

	if (
		latest &&
		latest.createdAt.getTime() > params.now.getTime() - OTP_COOLDOWN_MS
	) {
		throw tooManyRequests("发送过于频繁，请 60 秒后再试");
	}
}

export async function invalidatePendingOtps(
	dbOrTx: Pick<Database, "update">,
	params: { purpose: OtpPurpose; email: string; now: Date },
): Promise<void> {
	const email = normalizeOtpEmail(params.email);

	if (params.purpose === "change_email") {
		await dbOrTx
			.update(emailVerificationTokens)
			.set({ invalidatedAt: params.now })
			.where(
				and(
					eq(emailVerificationTokens.email, email),
					eq(emailVerificationTokens.purpose, "change_email"),
					isNull(emailVerificationTokens.usedAt),
					isNull(emailVerificationTokens.invalidatedAt),
				),
			);
		return;
	}

	if (params.purpose === "password_reset") {
		await dbOrTx
			.update(passwordResetTokens)
			.set({ invalidatedAt: params.now })
			.where(
				and(
					eq(passwordResetTokens.email, email),
					isNull(passwordResetTokens.usedAt),
					isNull(passwordResetTokens.invalidatedAt),
				),
			);
		return;
	}

	await dbOrTx
		.update(adminInvites)
		.set({ revokedAt: params.now })
		.where(
			and(
				eq(adminInvites.email, email),
				isNull(adminInvites.acceptedAt),
				isNull(adminInvites.revokedAt),
			),
		);
}

export type VerifiedOtpRecord<P extends OtpPurpose> = P extends "change_email"
	? typeof emailVerificationTokens.$inferSelect
	: P extends "password_reset"
		? typeof passwordResetTokens.$inferSelect
		: typeof adminInvites.$inferSelect;

export async function verifyOtpCandidate<P extends OtpPurpose>(
	db: Pick<Database, "select" | "update">,
	params: {
		secret: string;
		purpose: P;
		email: string;
		code: string;
		now: Date;
	},
): Promise<VerifiedOtpRecord<P>> {
	const email = normalizeOtpEmail(params.email);
	const nowIso = params.now.toISOString();

	if (params.purpose === "change_email") {
		const rows = await db
			.select()
			.from(emailVerificationTokens)
			.where(
				and(
					eq(emailVerificationTokens.email, email),
					eq(emailVerificationTokens.purpose, "change_email"),
					isNull(emailVerificationTokens.usedAt),
					isNull(emailVerificationTokens.invalidatedAt),
					gt(emailVerificationTokens.expiresAt, params.now),
					lt(emailVerificationTokens.failedAttempts, OTP_MAX_ATTEMPTS),
				),
			)
			.orderBy(desc(emailVerificationTokens.createdAt))
			.limit(1);
		const record = rows[0];
		if (!record) {
			throw badRequest("验证码无效、已过期或已失效，请重新获取");
		}
		if (
			!verifyOtpHash({
				secret: params.secret,
				purpose: "change_email",
				email,
				recordId: record.id,
				code: params.code,
				tokenHash: record.tokenHash,
			})
		) {
			const updated = await db
				.update(emailVerificationTokens)
				.set({
					failedAttempts: sql`${emailVerificationTokens.failedAttempts} + 1`,
					invalidatedAt: sql`CASE WHEN ${emailVerificationTokens.failedAttempts} + 1 >= ${OTP_MAX_ATTEMPTS} THEN ${nowIso}::timestamptz ELSE ${emailVerificationTokens.invalidatedAt} END`,
				})
				.where(
					and(
						eq(emailVerificationTokens.id, record.id),
						isNull(emailVerificationTokens.usedAt),
						isNull(emailVerificationTokens.invalidatedAt),
						lt(emailVerificationTokens.failedAttempts, OTP_MAX_ATTEMPTS),
					),
				)
				.returning({ failedAttempts: emailVerificationTokens.failedAttempts });
			if (!updated[0] || updated[0].failedAttempts >= OTP_MAX_ATTEMPTS) {
				throw badRequest("验证码错误次数过多，已失效，请重新获取验证码");
			}
			throw badRequest("验证码错误，请检查后重试");
		}
		return record as VerifiedOtpRecord<P>;
	}

	if (params.purpose === "password_reset") {
		const rows = await db
			.select()
			.from(passwordResetTokens)
			.where(
				and(
					eq(passwordResetTokens.email, email),
					isNull(passwordResetTokens.usedAt),
					isNull(passwordResetTokens.invalidatedAt),
					gt(passwordResetTokens.expiresAt, params.now),
					lt(passwordResetTokens.failedAttempts, OTP_MAX_ATTEMPTS),
				),
			)
			.orderBy(desc(passwordResetTokens.createdAt))
			.limit(1);
		const record = rows[0];
		if (!record) {
			throw badRequest("验证码无效、已过期或已失效，请重新获取");
		}
		if (
			!verifyOtpHash({
				secret: params.secret,
				purpose: "password_reset",
				email,
				recordId: record.id,
				code: params.code,
				tokenHash: record.tokenHash,
			})
		) {
			const updated = await db
				.update(passwordResetTokens)
				.set({
					failedAttempts: sql`${passwordResetTokens.failedAttempts} + 1`,
					invalidatedAt: sql`CASE WHEN ${passwordResetTokens.failedAttempts} + 1 >= ${OTP_MAX_ATTEMPTS} THEN ${nowIso}::timestamptz ELSE ${passwordResetTokens.invalidatedAt} END`,
				})
				.where(
					and(
						eq(passwordResetTokens.id, record.id),
						isNull(passwordResetTokens.usedAt),
						isNull(passwordResetTokens.invalidatedAt),
						lt(passwordResetTokens.failedAttempts, OTP_MAX_ATTEMPTS),
					),
				)
				.returning({ failedAttempts: passwordResetTokens.failedAttempts });
			if (!updated[0] || updated[0].failedAttempts >= OTP_MAX_ATTEMPTS) {
				throw badRequest("验证码错误次数过多，已失效，请重新获取验证码");
			}
			throw badRequest("验证码错误，请检查后重试");
		}
		return record as VerifiedOtpRecord<P>;
	}

	const rows = await db
		.select()
		.from(adminInvites)
		.where(
			and(
				eq(adminInvites.email, email),
				isNull(adminInvites.acceptedAt),
				isNull(adminInvites.revokedAt),
				gt(adminInvites.expiresAt, params.now),
				lt(adminInvites.failedAttempts, OTP_MAX_ATTEMPTS),
			),
		)
		.orderBy(desc(adminInvites.createdAt))
		.limit(1);
	const record = rows[0];
	if (!record) {
		throw badRequest("邀请验证码无效、已过期或已失效");
	}
	if (
		!verifyOtpHash({
			secret: params.secret,
			purpose: "admin_invite",
			email,
			recordId: record.id,
			code: params.code,
			tokenHash: record.tokenHash,
		})
	) {
		const updated = await db
			.update(adminInvites)
			.set({
				failedAttempts: sql`${adminInvites.failedAttempts} + 1`,
				revokedAt: sql`CASE WHEN ${adminInvites.failedAttempts} + 1 >= ${OTP_MAX_ATTEMPTS} THEN ${nowIso}::timestamptz ELSE ${adminInvites.revokedAt} END`,
			})
			.where(
				and(
					eq(adminInvites.id, record.id),
					isNull(adminInvites.acceptedAt),
					isNull(adminInvites.revokedAt),
					lt(adminInvites.failedAttempts, OTP_MAX_ATTEMPTS),
				),
			)
			.returning({ failedAttempts: adminInvites.failedAttempts });
		if (!updated[0] || updated[0].failedAttempts >= OTP_MAX_ATTEMPTS) {
			throw badRequest("验证码错误次数过多，邀请已作废，请联系创始人重新邀请");
		}
		throw badRequest("验证码错误，请检查后重试");
	}
	return record as VerifiedOtpRecord<P>;
}

export async function consumeOtpInTx(
	tx: Pick<Database, "update">,
	params: { purpose: OtpPurpose; recordId: string; now: Date },
): Promise<void> {
	if (params.purpose === "change_email") {
		const consumed = await tx
			.update(emailVerificationTokens)
			.set({ usedAt: params.now })
			.where(
				and(
					eq(emailVerificationTokens.id, params.recordId),
					isNull(emailVerificationTokens.usedAt),
					isNull(emailVerificationTokens.invalidatedAt),
					gt(emailVerificationTokens.expiresAt, params.now),
					lt(emailVerificationTokens.failedAttempts, OTP_MAX_ATTEMPTS),
				),
			)
			.returning({ id: emailVerificationTokens.id });
		if (consumed.length === 0) {
			throw badRequest("验证码无效、已过期或已使用，请重新获取");
		}
		return;
	}

	if (params.purpose === "password_reset") {
		const consumed = await tx
			.update(passwordResetTokens)
			.set({ usedAt: params.now })
			.where(
				and(
					eq(passwordResetTokens.id, params.recordId),
					isNull(passwordResetTokens.usedAt),
					isNull(passwordResetTokens.invalidatedAt),
					gt(passwordResetTokens.expiresAt, params.now),
					lt(passwordResetTokens.failedAttempts, OTP_MAX_ATTEMPTS),
				),
			)
			.returning({ id: passwordResetTokens.id });
		if (consumed.length === 0) {
			throw badRequest("验证码无效、已过期或已使用，请重新获取");
		}
		return;
	}

	const consumed = await tx
		.update(adminInvites)
		.set({ acceptedAt: params.now })
		.where(
			and(
				eq(adminInvites.id, params.recordId),
				isNull(adminInvites.acceptedAt),
				isNull(adminInvites.revokedAt),
				gt(adminInvites.expiresAt, params.now),
				lt(adminInvites.failedAttempts, OTP_MAX_ATTEMPTS),
			),
		)
		.returning({ id: adminInvites.id });
	if (consumed.length === 0) {
		throw badRequest("邀请验证码无效、已过期或已使用");
	}
}
