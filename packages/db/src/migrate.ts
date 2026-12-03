import { migrate } from "drizzle-orm/node-postgres/migrator";

import type { Database } from "./index";

export async function runMigrations(
	database: Database,
	migrationsFolder: string,
): Promise<void> {
	await migrate(database, { migrationsFolder });
}
