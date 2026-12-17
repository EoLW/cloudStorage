import { publicProcedure } from "../index";
import { adminRouter } from "./admin";
import { aiRouter } from "./ai";
import { archivesRouter } from "./archives";
import { auditRouter } from "./audit";
import { authRouter } from "./auth";
import { filesRouter } from "./files";
import { mcpRouter } from "./mcp";
import { favoritesRouter, recentRouter, searchRouter } from "./search";
import { settingsRouter } from "./settings";
import { publicSharesRouter, sharesRouter } from "./shares";
import { storageRouter } from "./storage";
import { trashRouter } from "./trash";
import { uploadsRouter } from "./uploads";
import { webdavRouter } from "./webdav";

export const healthRouter = {
	healthCheck: publicProcedure.handler(() => "OK" as const),
};

export const appRouter = {
	auth: authRouter,
	admin: adminRouter,
	files: filesRouter,
	trash: trashRouter,
	search: searchRouter,
	recent: recentRouter,
	favorites: favoritesRouter,
	uploads: uploadsRouter,
	shares: sharesRouter,
	publicShares: publicSharesRouter,
	storage: storageRouter,
	settings: settingsRouter,
	webdav: webdavRouter,
	mcp: mcpRouter,
	audit: auditRouter,
	archives: archivesRouter,
	ai: aiRouter,
	health: healthRouter,
	healthCheck: healthRouter.healthCheck,
};

export type AppRouter = typeof appRouter;

export { toFileNode } from "../lib/serialize";
