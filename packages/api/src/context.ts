import type { Session } from "@cloudstorage/auth";
import type { Database } from "@cloudstorage/db";

export type Context = {
  session: Session | null;
  db: Database;
};
