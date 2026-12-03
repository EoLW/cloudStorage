import { appSettings, type Database, eq } from "@cloudstorage/db";
import { decryptSecret, encryptSecret } from "@cloudstorage/storage";

export type SmtpSettingsStored = {
	host: string;
	port: number;
	secure: boolean;
	user: string;
	fromEmail: string;
	fromName: string;
	passwordEncrypted?: string | null;
};

export type QuotaSettings = {
	systemQuotaBytes: number | null;
	maxFileSizeBytes: number | null;
	maxConcurrentUploads: number;
	maxConcurrentChunks: number;
};

export const DEFAULT_QUOTA: QuotaSettings = {
	systemQuotaBytes: null,
	maxFileSizeBytes: null,
	maxConcurrentUploads: 4,
	maxConcurrentChunks: 4,
};

export const DEFAULT_AUDIT_RETENTION_DAYS = 180;

async function readSetting<T>(db: Database, key: string): Promise<T | null> {
	const rows = await db
		.select()
		.from(appSettings)
		.where(eq(appSettings.key, key))
		.limit(1);
	const row = rows[0];
	if (!row) return null;
	return (row.value ?? null) as T | null;
}

async function writeSetting(
	db: Database,
	key: string,
	value: unknown,
): Promise<void> {
	await db
		.insert(appSettings)
		.values({ key, value, updatedAt: new Date() })
		.onConflictDoUpdate({
			target: appSettings.key,
			set: { value, updatedAt: new Date() },
		});
}

export async function getSmtpSettings(
	db: Database,
): Promise<SmtpSettingsStored | null> {
	return readSetting<SmtpSettingsStored>(db, "smtp");
}

export async function saveSmtpSettings(
	db: Database,
	input: {
		host: string;
		port: number;
		secure: boolean;
		user: string;
		fromEmail: string;
		fromName: string;
		password?: string;
		encryptionKey: string;
	},
): Promise<void> {
	const existing = await getSmtpSettings(db);
	const passwordEncrypted = input.password
		? encryptSecret(input.password, input.encryptionKey)
		: (existing?.passwordEncrypted ?? null);
	const value: SmtpSettingsStored = {
		host: input.host,
		port: input.port,
		secure: input.secure,
		user: input.user,
		fromEmail: input.fromEmail,
		fromName: input.fromName,
		passwordEncrypted,
	};
	await writeSetting(db, "smtp", value);
}

export function resolveSmtpPassword(
	settings: SmtpSettingsStored,
	encryptionKey: string,
): string {
	if (!settings.passwordEncrypted) return "";
	return decryptSecret(settings.passwordEncrypted, encryptionKey);
}

export async function getQuotaSettings(db: Database): Promise<QuotaSettings> {
	const stored = await readSetting<Partial<QuotaSettings>>(db, "quota");
	return { ...DEFAULT_QUOTA, ...(stored ?? {}) };
}

export async function saveQuotaSettings(
	db: Database,
	input: Partial<QuotaSettings>,
): Promise<QuotaSettings> {
	const current = await getQuotaSettings(db);
	const next: QuotaSettings = {
		systemQuotaBytes:
			input.systemQuotaBytes === undefined
				? current.systemQuotaBytes
				: input.systemQuotaBytes,
		maxFileSizeBytes:
			input.maxFileSizeBytes === undefined
				? current.maxFileSizeBytes
				: input.maxFileSizeBytes,
		maxConcurrentUploads:
			input.maxConcurrentUploads ?? current.maxConcurrentUploads,
		maxConcurrentChunks:
			input.maxConcurrentChunks ?? current.maxConcurrentChunks,
	};
	await writeSetting(db, "quota", next);
	return next;
}

export async function getAuditRetentionDays(db: Database): Promise<number> {
	const stored = await readSetting<number>(db, "auditRetentionDays");
	return typeof stored === "number" && stored > 0
		? stored
		: DEFAULT_AUDIT_RETENTION_DAYS;
}

export async function saveAuditRetentionDays(
	db: Database,
	days: number,
): Promise<void> {
	await writeSetting(db, "auditRetentionDays", days);
}
