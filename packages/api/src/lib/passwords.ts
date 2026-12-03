import { badRequest } from "./errors";

const WEAK_PASSWORDS = new Set([
	"12345678",
	"123456789",
	"1234567890",
	"password",
	"password1",
	"password123",
	"qwertyui",
	"qwerty123",
	"11111111",
	"00000000",
	"88888888",
	"abc12345",
	"admin123",
	"iloveyou",
	"letmein1",
	"welcome1",
	"passw0rd",
]);

export type PasswordSubject = {
	username?: string | null;
	email?: string | null;
	name?: string | null;
};

function levenshtein(a: string, b: string): number {
	if (a === b) return 0;
	if (!a.length) return b.length;
	if (!b.length) return a.length;
	let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
	for (let i = 1; i <= a.length; i += 1) {
		const current = [i];
		for (let j = 1; j <= b.length; j += 1) {
			current[j] = Math.min(
				(previous[j] ?? 0) + 1,
				(current[j - 1] ?? 0) + 1,
				(previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
		}
		previous = current;
	}
	return previous[b.length] ?? 0;
}

export function validatePasswordPolicy(
	password: string,
	subject: PasswordSubject = {},
): void {
	if (password.length < 8) throw badRequest("密码至少需要 8 个字符");
	if (password.length > 256) throw badRequest("密码不能超过 256 个字符");
	const lower = password.toLowerCase();
	if (WEAK_PASSWORDS.has(lower))
		throw badRequest("密码过于常见，请换一个更强的密码");

	const candidates = [subject.username, subject.email, subject.name]
		.filter((value): value is string => Boolean(value))
		.map((value) => value.toLowerCase())
		.flatMap((value) => {
			const local = value.includes("@") ? value.split("@")[0] : value;
			return local ? [value, local] : [value];
		})
		.filter((value) => value.length >= 3);

	for (const candidate of candidates) {
		if (lower.includes(candidate) || candidate.includes(lower)) {
			throw badRequest("密码不能与用户名、邮箱或姓名过于相似");
		}
		const distance = levenshtein(lower, candidate);
		if (Math.min(lower.length, candidate.length) >= 6 && distance <= 1) {
			throw badRequest("密码不能与用户名、邮箱或姓名过于相似");
		}
	}
}
