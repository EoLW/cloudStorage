/** 只使用 Vitest 全局初始化选定的数据库，禁止测试自行回读根 .env。 */
export function requireTestDatabaseUrl(): string {
	const url = process.env.DATABASE_URL?.trim();
	if (!url) throw new Error("缺少 Vitest 注入的测试库 DATABASE_URL");
	return url;
}
