import {
	anonymousBootstrapModels,
	authDatabaseModel,
	readRequestSession,
} from "@repo/database/auth";
import { db } from "@repo/database/client";
import { prismaAdapter } from "better-auth/adapters/prisma";

import { getAnonymousBootstrapEmail, isAnonymousBootstrap } from "./anonymous-boundary";

// Only the server-issued, claim-bound anonymous sign-in uses the fixed SQL
// delegates. Better Auth's Prisma adapter and the rest of the plugin chain run unchanged.
const authDatabase = new Proxy(db, {
	get(target, model) {
		if (model === "_runtimeDataModel") return authDatabaseModel();
		if ((model === "user" || model === "session") && isAnonymousBootstrap()) {
			const guest = anonymousBootstrapModels(getAnonymousBootstrapEmail())[model];
			// Let Better Auth handle unrelated operations, including deleting
			// an expired cookie's session. Select the method before executing.
			return new Proxy(guest, {
				get(methods, name) {
					return Object.hasOwn(methods, name)
						? Reflect.get(methods, name)
						: Reflect.get(target[model], name);
				},
			});
		}
		return Reflect.get(target, model);
	},
});
const createAdapter = prismaAdapter(authDatabase, { provider: "postgresql" });

// Better Auth owns cookies, verification, expiry, refresh, plugins and writes.
// An exact token + user lookup needs one fresh PostgreSQL read.
export const sessionAdapter: typeof createAdapter = (options) => {
	const adapter = createAdapter(options);
	const findOne = adapter.findOne;
	adapter.findOne = <T>(query: Parameters<typeof findOne>[0]) => {
		const { model, where, select, join } = query;
		const filter = where[0];
		if (
			model === "session" &&
			!select &&
			where.length === 1 &&
			filter?.field === "token" &&
			typeof filter.value === "string" &&
			Object.keys(filter).length === 2 &&
			join?.user === true &&
			Object.keys(join).length === 1
		) {
			const result = readRequestSession(filter.value);
			if (result) return result as Promise<T | null>;
		}
		return findOne<T>(query);
	};
	return adapter;
};
