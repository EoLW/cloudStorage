import { ORPCError, os } from "@orpc/server";

import type { Context, ProtectedContext } from "./context";

export const o = os.$context<Context>();

export const publicProcedure = o;

const requireSession = o.middleware(async ({ context, next }) => {
	if (!context.session?.user || !context.user) {
		throw new ORPCError("UNAUTHORIZED", { message: "请先登录" });
	}
	if (context.user.disabled) {
		throw new ORPCError("FORBIDDEN", { message: "该管理员账号已被停用" });
	}
	return next({
		context: {
			user: context.user,
			session: context.session,
		} satisfies Pick<ProtectedContext, "user" | "session">,
	});
});

export const sessionProcedure = publicProcedure.use(requireSession);

export const protectedProcedure = sessionProcedure.use(
	async ({ context, next }) => {
		if (context.user.mustChangePassword) {
			throw new ORPCError("FORBIDDEN", { message: "请先修改初始密码" });
		}
		return next();
	},
);

export const founderProcedure = protectedProcedure.use(
	async ({ context, next }) => {
		if (context.user.role !== "founder") {
			throw new ORPCError("FORBIDDEN", {
				message: "只有创始人管理员可以执行此操作",
			});
		}
		return next();
	},
);
