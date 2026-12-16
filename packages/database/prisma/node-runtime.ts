import { Prisma as namespace, PrismaClient as Client } from "./generated/client";

export * from "./generated/client";

// Next can reload routes independently of the process-wide Node client.
// Its SQL tag recognizes nested fragments by class identity. Keep the tag
// and the constructor together even when the first query comes after a reload.
const key = Symbol.for("ezpic.database.node-prisma");
const runtime = globalThis as typeof globalThis & {
	[key]?: { Prisma: typeof namespace; PrismaClient: typeof Client };
};
export const { Prisma, PrismaClient } = (runtime[key] ??= {
	Prisma: namespace,
	PrismaClient: Client,
});
