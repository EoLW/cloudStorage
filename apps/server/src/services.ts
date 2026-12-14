import { rm } from "node:fs/promises";
import type {
	QueueJobName,
	QueuePort,
	RedisPort,
	SmtpConfig,
	StorageService,
} from "@cloudstorage/api/context";
import {
	getSmtpSettings,
	resolveSmtpPassword,
} from "@cloudstorage/api/lib/settings";
import { thumbnailPathFor } from "@cloudstorage/api/objects";
import { createAuth } from "@cloudstorage/auth";
import { createDb, type Database } from "@cloudstorage/db";
import {
	createStorageAdapter,
	decryptSecret,
	type StorageAdapter,
} from "@cloudstorage/storage";
import { Queue } from "bullmq";
import { Redis } from "ioredis";
import nodemailer from "nodemailer";

import { ENV } from "./env.server";
import { resolveStorageRoot as resolveStorageRootFromEnv } from "./storage-root";

export type ServerEnv = typeof ENV;

export function resolveStorageRoot(
	env: { STORAGE_ROOT?: string | null } = ENV,
	repoRoot?: string,
): string {
	return resolveStorageRootFromEnv(env, repoRoot);
}

export function createStorageService(
	rootDir: string,
	encryptionKey: string,
): StorageService {
	return {
		rootDir,
		adapterFor(connection): StorageAdapter {
			if (connection.type === "local") {
				return createStorageAdapter({ type: "local", basePath: "", rootDir });
			}
			let accessKeyId = "";
			let secretAccessKey = "";
			if (connection.credentialsEncrypted) {
				try {
					const parsed = JSON.parse(
						decryptSecret(connection.credentialsEncrypted, encryptionKey),
					) as { accessKeyId?: string; secretAccessKey?: string };
					accessKeyId = parsed.accessKeyId ?? "";
					secretAccessKey = parsed.secretAccessKey ?? "";
				} catch {
					throw new Error("无法解密存储凭据，请重新保存连接");
				}
			}
			return createStorageAdapter({
				type: connection.type as "s3" | "cos" | "oss",
				basePath: connection.basePath,
				bucket: connection.bucket,
				region: connection.region,
				endpoint: connection.endpoint,
				accessKeyId,
				secretAccessKey,
				forcePathStyle: connection.forcePathStyle,
			});
		},
		async removeThumbnail(nodeId: string): Promise<void> {
			await rm(thumbnailPathFor(rootDir, nodeId), {
				force: true,
			}).catch(() => undefined);
		},
	};
}

class RedisAdapter implements RedisPort {
	constructor(private readonly client: Redis) {}

	async ping(): Promise<boolean> {
		try {
			return (await this.client.ping()) === "PONG";
		} catch {
			return false;
		}
	}

	get(key: string): Promise<string | null> {
		return this.client.get(key);
	}

	async set(
		key: string,
		value: string,
		options?: { px?: number },
	): Promise<void> {
		if (options?.px) {
			await this.client.set(key, value, "PX", options.px);
		} else {
			await this.client.set(key, value);
		}
	}

	async setNx(key: string, value: string, px: number): Promise<boolean> {
		const result = await this.client.set(key, value, "PX", px, "NX");
		return result === "OK";
	}

	async del(...keys: string[]): Promise<void> {
		if (keys.length) await this.client.del(...keys);
	}

	incr(key: string): Promise<number> {
		return this.client.incr(key);
	}

	async pexpire(key: string, milliseconds: number): Promise<void> {
		await this.client.pexpire(key, milliseconds);
	}

	pttl(key: string): Promise<number> {
		return this.client.pttl(key);
	}
}

function withTimeout<T>(
	promise: Promise<T>,
	milliseconds: number,
	label: string,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`${label}超时，请检查 Redis 是否可用`)),
			milliseconds,
		);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

class BullQueueAdapter implements QueuePort {
	private readonly queue: Queue;

	constructor(connection: Redis) {
		this.queue = new Queue("cloudstorage", {
			connection,
			defaultJobOptions: {
				attempts: 3,
				backoff: { type: "exponential", delay: 5000 },
				removeOnComplete: 200,
				removeOnFail: 500,
			},
		});
	}

	async enqueue(
		name: QueueJobName,
		payload: Record<string, unknown>,
		options?: { jobId?: string; delayMs?: number },
	): Promise<void> {
		try {
			await withTimeout(this.queue.waitUntilReady(), 5000, "队列连接");
			const jobId = options?.jobId;
			if (jobId) {
				// jobId 规则保持不变：同 id 的已完成/失败 job 会触发 BullMQ 原生去重而不再执行，
				// 入队前只清理这两种终态；waiting/active/delayed 仍保持 BullMQ 原生去重语义。
				const existing = await withTimeout(
					this.queue.getJob(jobId),
					5000,
					"任务入队",
				);
				if (existing) {
					const state = await withTimeout(
						existing.getState(),
						5000,
						"任务入队",
					);
					if (state === "completed" || state === "failed") {
						await withTimeout(existing.remove(), 5000, "任务入队");
					}
				}
			}
			await withTimeout(
				this.queue.add(name, payload, {
					jobId,
					delay: options?.delayMs,
				}),
				5000,
				"任务入队",
			);
		} catch (error) {
			console.error("[queue] 入队失败", (error as Error).message);
			throw error;
		}
	}

	async health(): Promise<boolean> {
		try {
			await withTimeout(this.queue.waitUntilReady(), 3000, "队列连接");
			await withTimeout(this.queue.getJobCounts(), 3000, "队列状态查询");
			return true;
		} catch {
			return false;
		}
	}
}

class SmtpMailer {
	constructor(
		private readonly database: Database,
		private readonly encryptionKey: string,
	) {}

	private async resolveConfig(
		explicit?: SmtpConfig,
	): Promise<SmtpConfig | null> {
		if (explicit) return explicit;
		const settings = await getSmtpSettings(this.database);
		if (!settings?.host || !settings.fromEmail) return null;
		return {
			host: settings.host,
			port: settings.port,
			secure: settings.secure,
			user: settings.user,
			password: resolveSmtpPassword(settings, this.encryptionKey),
			fromEmail: settings.fromEmail,
			fromName: settings.fromName,
		};
	}

	private transport(config: SmtpConfig) {
		return nodemailer.createTransport({
			host: config.host,
			port: config.port,
			secure: config.secure,
			auth: config.user
				? { user: config.user, pass: config.password }
				: undefined,
			connectionTimeout: 15_000,
			greetingTimeout: 15_000,
		});
	}

	private sanitize(value: string): string {
		return value.replace(/[\r\n]+/g, " ").trim();
	}

	async send(
		message: { to: string; subject: string; text?: string; html?: string },
		explicit?: SmtpConfig,
	) {
		const config = await this.resolveConfig(explicit);
		if (!config) throw new Error("SMTP 尚未配置");
		if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(message.to))
			throw new Error("收件邮箱不合法");
		await this.transport(config).sendMail({
			from: `"${this.sanitize(config.fromName || config.fromEmail)}" <${config.fromEmail}>`,
			to: message.to,
			subject: this.sanitize(message.subject),
			text: message.text,
			html: message.html,
		});
	}

	async verify(
		explicit?: SmtpConfig,
	): Promise<{ ok: boolean; message: string }> {
		const config = await this.resolveConfig(explicit);
		if (!config) return { ok: false, message: "SMTP 尚未配置" };
		try {
			await this.transport(config).verify();
			return { ok: true, message: "SMTP 连接可用" };
		} catch (error) {
			const text = (error as Error).message ?? "";
			if (/auth|credential|login|535/i.test(text)) {
				return { ok: false, message: "SMTP 认证失败，请检查用户名和授权码" };
			}
			if (/timeout|connect|ECONN|ENOTFOUND/i.test(text)) {
				return { ok: false, message: "无法连接 SMTP 服务器，请检查主机和端口" };
			}
			return { ok: false, message: "SMTP 连接测试失败" };
		}
	}
}

export type Services = {
	env: ServerEnv;
	db: Database;
	auth: ReturnType<typeof createAuth>;
	redis: RedisPort | null;
	redisClient: Redis | null;
	queue: QueuePort;
	queueConnection: Redis;
	mailer: SmtpMailer;
	storage: StorageService;
	close(): Promise<void>;
};

export function createServices(env: ServerEnv = ENV): Services {
	const db = createDb(env);
	const auth = createAuth(env, db);
	const rootDir = resolveStorageRoot(env);

	let redisClient: Redis | null = null;
	let redis: RedisPort | null = null;
	try {
		redisClient = new Redis(env.REDIS_URL, {
			maxRetriesPerRequest: 1,
			enableOfflineQueue: false,
			lazyConnect: true,
		});
		redisClient.on("error", (error) => {
			if (!/ECONNREFUSED|connect/i.test(error.message)) {
				console.error("[redis]", error.message);
			}
		});
		void redisClient.connect().catch(() => undefined);
		redis = new RedisAdapter(redisClient);
	} catch {
		redisClient = null;
		redis = null;
	}

	const queueConnection = new Redis(env.REDIS_URL, {
		maxRetriesPerRequest: null,
		enableOfflineQueue: false,
		lazyConnect: true,
	});
	queueConnection.on("error", (error) => {
		if (!/ECONNREFUSED|connect/i.test(error.message)) {
			console.error("[queue]", error.message);
		}
	});
	void queueConnection.connect().catch(() => undefined);

	const queue = new BullQueueAdapter(queueConnection);
	const mailer = new SmtpMailer(db, env.STORAGE_ENCRYPTION_KEY);

	const storage = createStorageService(rootDir, env.STORAGE_ENCRYPTION_KEY);

	return {
		env,
		db,
		auth,
		redis,
		redisClient,
		queue,
		queueConnection,
		mailer,
		storage,
		async close() {
			await queueConnection.quit().catch(() => undefined);
			if (redisClient) await redisClient.quit().catch(() => undefined);
			await (db.$client as { end?: () => Promise<void> })
				.end?.()
				.catch(() => undefined);
		},
	};
}
