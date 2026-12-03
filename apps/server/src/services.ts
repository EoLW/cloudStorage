import { createAuth } from "@cloudstorage/auth";
import { createDb } from "@cloudstorage/db";

import { ENV } from "./env.server";

export const db = createDb(ENV);
export const auth = createAuth(ENV, db);
