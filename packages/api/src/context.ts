import type { Auth, Session } from "@cloudstorage/auth";
import type { Database, StorageConnectionRow } from "@cloudstorage/db";
import type { StorageAdapter } from "@cloudstorage/storage";

export type ApiUser = {
	id: string;
	name: string;
	email: string;
	emailVerified: boolean;
	username: string | null;
	displayUsername: string | null;
	role: "founder" | "admin";
	mustChangePassword: boolean;
	disabled: boolean;
	createdAt: string;
	updatedAt: string;
};

export type StorageService = {
	rootDir: string;
	adapterFor(connection: StorageConnectionRow): StorageAdapter;
	removeThumbnail(nodeId: string): Promise<void>;
};

export type AiQueueJobName = "ai.index" | "ai.reindex" | `ai.${string}`;

export type QueueJobName =
	| "mail.send"
	| "archive.zip"
	| "archive.extract"
	| "sync.run"
	| "thumbnail.generate"
	| "cleanup.trash"
	| "cleanup.audit"
	| "cleanup.uploads"
	| AiQueueJobName;

export type EnqueueResult = "existing" | undefined;

export type QueuePort = {
	enqueue(
		name: QueueJobName,
		payload: Record<string, unknown>,
		options?: { jobId?: string; delayMs?: number },
	): Promise<EnqueueResult>;
	health(): Promise<boolean>;
};

export type MailMessage = {
	to: string;
	subject: string;
	text?: string;
	html?: string;
};

export type SmtpConfig = {
	host: string;
	port: number;
	secure: boolean;
	user: string;
	password: string;
	fromEmail: string;
	fromName: string;
};

export type MailerPort = {
	send(message: MailMessage, config?: SmtpConfig): Promise<void>;
	verify(config?: SmtpConfig): Promise<{ ok: boolean; message: string }>;
};

export type RedisPort = {
	ping(): Promise<boolean>;
	get(key: string): Promise<string | null>;
	set(key: string, value: string, options?: { px?: number }): Promise<void>;
	setNx(key: string, value: string, px: number): Promise<boolean>;
	del(...keys: string[]): Promise<void>;
	incr(key: string): Promise<number>;
	pexpire(key: string, milliseconds: number): Promise<void>;
	pttl(key: string): Promise<number>;
};

export type ApiEnv = {
	BETTER_AUTH_SECRET: string;
	STORAGE_ENCRYPTION_KEY: string;
	NODE_ENV: string;
	COOKIE_SECURE?: string | boolean;
};

export type Context = {
	db: Database;
	auth: Auth;
	session: Session | null;
	user: ApiUser | null;
	requestHeaders: Headers;
	requestSecure?: boolean;
	setCookie: (cookie: string) => void;
	ip: string;
	requestId: string;
	env: ApiEnv;
	storage: StorageService;
	queue: QueuePort;
	mailer: MailerPort;
	redis: RedisPort | null;
	now: () => Date;
	aiFetch?: (
		input: string | URL | Request,
		init?: RequestInit,
	) => Promise<Response>;
};

export type ProtectedContext = Context & { user: ApiUser; session: Session };
