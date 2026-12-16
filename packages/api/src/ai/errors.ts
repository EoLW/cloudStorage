export const AI_ERROR_CODES = {
	BAD_REQUEST: "BAD_REQUEST",
	NOT_FOUND: "NOT_FOUND",
	AI_DISABLED: "AI_DISABLED",
	AI_NOT_CONFIGURED: "AI_NOT_CONFIGURED",
	AI_UPSTREAM_ERROR: "AI_UPSTREAM_ERROR",
	AI_UPSTREAM_TIMEOUT: "AI_UPSTREAM_TIMEOUT",
	AI_UPSTREAM_RATE_LIMITED: "AI_UPSTREAM_RATE_LIMITED",
	AI_DIMENSION_MISMATCH: "AI_DIMENSION_MISMATCH",
	AI_ABORTED: "AI_ABORTED",
	AI_SESSION_READ_ONLY: "AI_SESSION_READ_ONLY",
	AI_SCOPE_GONE: "AI_SCOPE_GONE",
} as const;

export type AiErrorCode = (typeof AI_ERROR_CODES)[keyof typeof AI_ERROR_CODES];

export class AiError extends Error {
	readonly code: AiErrorCode;
	readonly statusCode?: number;
	readonly details?: Record<string, unknown>;

	constructor(
		code: AiErrorCode,
		message: string,
		options?: {
			statusCode?: number;
			details?: Record<string, unknown>;
			cause?: unknown;
		},
	) {
		super(message, { cause: options?.cause });
		this.name = "AiError";
		this.code = code;
		this.statusCode = options?.statusCode;
		this.details = options?.details;
	}
}

export function isAiError(error: unknown): error is AiError {
	return error instanceof AiError;
}
