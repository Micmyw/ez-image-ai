import { Prisma as namespace } from "./generated-worker/client";

export * from "./generated-worker/client";

// OpenNext and the outer Worker share a request client. Its SQL tag checks
// fragments by class identity, so both bundles must use the same namespace.
// No connection, credentials or request data are shared here.
const key = Symbol.for("ezpic.database.worker-prisma");
const runtime = globalThis as typeof globalThis & { [key]?: typeof namespace };
export const Prisma = (runtime[key] ??= namespace);
