import { AsyncLocalStorage } from "node:async_hooks";

import { PrismaPg } from "@prisma/adapter-pg";
import { Pool, types } from "pg";

import { PrismaClient, type Prisma } from "#prisma-runtime-client";

import {
	createDatabaseQueryMetrics,
	databaseQueryLogArgs,
	localSqlMetricsEnabled,
	type DatabaseQueryContext,
} from "./query-metrics";
import { sqlCommands, requestSql, type SqlDatabase, type SqlExecutor } from "./request-sql";

export type { SqlDatabase, SqlExecutor } from "./request-sql";

export type { DatabaseQueryContext } from "./query-metrics";

// Next's server bundle and its outer Worker wrapper can contain separate copies
// of this module. The context must still be shared by both copies.
interface DatabaseScope {
	client: PrismaClient;
	sql?: SnapshotReader & { getPool(): Pool };
	commands?: SqlDatabase;
}

const contextKey = Symbol.for("ezpic.database.request-context");
const constructionObserverKey = Symbol.for("ezpic.database.client-construction-observer");
type DatabaseClientConstructionObserver = (durationMs: number) => void;
const runtimeGlobals = globalThis as typeof globalThis & {
	[contextKey]?: AsyncLocalStorage<DatabaseScope>;
	[constructionObserverKey]?: AsyncLocalStorage<DatabaseClientConstructionObserver>;
	prisma?: PrismaClient;
};
const databaseContext = (runtimeGlobals[contextKey] ??= new AsyncLocalStorage<DatabaseScope>());
const constructionObserverContext = (runtimeGlobals[constructionObserverKey] ??=
	new AsyncLocalStorage<DatabaseClientConstructionObserver>());

export function runWithDatabaseClient<T>(
	client: PrismaClient,
	callback: () => T,
	sql?: DatabaseScope["sql"],
): T {
	return databaseContext.run({ client, sql }, callback);
}

// Parameterized reads with explicit projections. This handle does not expose
// locks, transaction management or a general-purpose writer.
export interface SnapshotReader {
	$queryRaw<T>(query: Prisma.Sql | TemplateStringsArray, ...values: unknown[]): Promise<T>;
}

export function createSnapshotReader(connectionString: string) {
	if (!connectionString) throw new Error("DATABASE_URL is not set");
	let pool: Pool | undefined;
	function getPool() {
		if (!pool) {
			// The editor may graduate from a read to a write (e.g. first login).
			// Both drivers then use one request-owned pool. Prisma supplies its
			// own per-query parsers. Direct queries use the defaults below.
			pool = new Pool({
				connectionString,
				max: 1,
				connectionTimeoutMillis: 10_000,
				types: {
					getTypeParser(oid, format) {
						if (format !== "binary") {
							if (oid === types.builtins.INT8) return BigInt;
							if (oid === types.builtins.TIMESTAMP) return (text: string) => new Date(text + "Z");
						}
						return types.getTypeParser(oid, format);
					},
				},
			});
			pool.on("error", (error) => {
				// workerd cancels its outstanding socket read when pg ends the pool.
				if (pool?.ending && error.message === "Stream was cancelled.") return;
				console.warn("database.snapshot.idle_disconnect");
			});
		}
		return pool;
	}
	return {
		getPool,
		$queryRaw: sqlCommands(getPool).$queryRaw,
		async $disconnect() {
			await pool?.end();
		},
	};
}

function requestScope(client: SnapshotReader) {
	const scope = databaseContext.getStore();
	return scope && (client === db || client === scope.client) ? scope : undefined;
}

export function getSnapshotReader(client: SnapshotReader = db): SnapshotReader {
	return requestScope(client)?.sql ?? client;
}

// An explicit database must never be redirected to a different request's
// pool. Both implement the same parameterized SQL contract.
export function getRequestSqlDatabase(client?: PrismaClient): SqlDatabase;
export function getRequestSqlDatabase(client: Prisma.TransactionClient): SqlExecutor;
export function getRequestSqlDatabase(client: Prisma.TransactionClient = db): SqlExecutor {
	const scope = requestScope(client);
	return scope?.sql ? (scope.commands ??= requestSql(scope.sql.getPool())) : client;
}

// Only the two static analytics statements use this writer. Each performs
// admission and recording atomically, outside application transactions.
// A failed write is never retried through another driver.
export async function queryAnalyticsObservation<T>(
	query: string,
	parameters: readonly unknown[],
): Promise<T[]> {
	const sql = databaseContext.getStore()?.sql;
	if (!sql) return db.$queryRawUnsafe<T[]>(query, ...parameters);
	return (await sql.getPool().query(query, [...parameters])).rows;
}

/** Observe successful request-client construction only; no query or compiler-load inference. */
export function runWithDatabaseClientConstructionObserver<T>(
	observe: DatabaseClientConstructionObserver,
	callback: () => T,
): T {
	return constructionObserverContext.run(observe, callback);
}

/** A single request owns the pool and may finish without ever loading the
 * Prisma query compiler. The caller drains deferred work before disposal. */
export function createWorkerDatabaseScope(
	connectionString: string,
	{
		direct,
		diagnostics,
		maxConnections = 1,
	}: {
		direct: boolean;
		diagnostics?: DatabaseQueryContext;
		maxConnections?: 1 | 2;
	},
) {
	const reader =
		direct && maxConnections === 1 ? createSnapshotReader(connectionString) : undefined;
	const client = createLazyDatabaseClient(() =>
		createRuntimeDatabaseClient(connectionString, diagnostics, {
			maxConnections,
			pool: reader?.getPool(),
		}),
	);
	return {
		run<T>(operation: () => T) {
			return runWithDatabaseClient(client, operation, reader);
		},
		async dispose() {
			try {
				await client.$disconnect();
			} finally {
				await reader?.$disconnect();
			}
		},
	};
}

export function createRuntimeDatabaseClient(
	connectionString: string,
	diagnosticsContext?: DatabaseQueryContext,
	options: { maxConnections?: 1 | 2; pool?: Pool } = {},
): PrismaClient {
	if (!connectionString) throw new Error("DATABASE_URL is not set");
	const observe = constructionObserverContext.getStore();
	const started = observe ? performance.now() : 0;
	const client = createClientWithLocalMetrics(
		connectionString,
		"request",
		{
			max: options.maxConnections ?? 1,
			connectionTimeoutMillis: 10_000,
			idleTimeoutMillis: 10_000,
		},
		diagnosticsContext,
		options.pool,
	);
	if (observe) {
		try {
			// Synchronous wall time ends before connection or first-query work.
			// A missing sample (including a failed construction) means unknown, not zero.
			observe(Math.max(0, performance.now() - started));
		} catch {
			// Diagnostics must not discard a constructed client or change a request outcome.
		}
	}
	return client;
}

function createClientWithLocalMetrics(
	connectionString: string,
	clientKind: "request" | "node",
	poolOptions: { max?: number; connectionTimeoutMillis?: number; idleTimeoutMillis?: number } = {},
	diagnosticsContext?: DatabaseQueryContext,
	pool?: Pool,
): PrismaClient {
	if (
		!localSqlMetricsEnabled(connectionString, process.env.EZPIC_LOCAL_SQL_METRICS, {
			hyperdriveFlag: process.env.EZPIC_LOCAL_SQL_METRICS_HYPERDRIVE,
			originalConnectionString: process.env.DATABASE_URL,
		})
	)
		return new PrismaClient({
			adapter: new PrismaPg(pool ?? { connectionString, ...poolOptions }),
		});
	const metricsFormat = process.env.EZPIC_LOCAL_SQL_METRICS_FORMAT;
	const metrics = createDatabaseQueryMetrics({
		clientKind,
		context: diagnosticsContext,
		emit: (sample) => console.info(...databaseQueryLogArgs(sample, metricsFormat)),
	});
	const client = new PrismaClient({
		// A random local-only client identity lets PostgreSQL errors (including
		// COMMIT failures) join the existing metrics without logging SQL or inputs.
		// This is a startup parameter: it adds no query and changes no admission limit.
		adapter: new PrismaPg(
			pool ?? {
				connectionString,
				...poolOptions,
				application_name: metrics.snapshot().clientScope,
			},
		),
		log: [{ level: "query", emit: "event" }],
	});
	client.$on("query", metrics.observe);
	return client;
}

// Workers route accepted requests through a database scope,
// including requests whose handler never queries the database. Constructing a
// PrismaClient allocates several MiB before any query runs, so materialize it
// on first real use and keep disposal of an unused scope allocation-free.
export function createLazyDatabaseClient(createClient: () => PrismaClient): PrismaClient {
	let client: PrismaClient | undefined;
	return new Proxy({} as PrismaClient, {
		get(_target, property) {
			if (!client) {
				// Thenable probes such as Promise.resolve must not allocate a
				// client, and an unused scope is disposed without creating one.
				if (property === "$disconnect") return () => Promise.resolve();
				if (property === "then") return undefined;
			}
			client ??= createClient();
			const value = Reflect.get(client, property, client);
			return typeof value === "function" ? value.bind(client) : value;
		},
	});
}

export function getDatabaseClient(): PrismaClient {
	const scoped = databaseContext.getStore();
	if (scoped) return scoped.client;
	if (process.env.EZPIC_RUNTIME === "workers") {
		throw new Error("DATABASE_REQUEST_SCOPE_REQUIRED");
	}
	if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is not set");
	return (runtimeGlobals.prisma ??= createClientWithLocalMetrics(process.env.DATABASE_URL, "node"));
}

// Preserve the existing import contract. Resolve at access time, never at
// module evaluation, so a request cannot reuse another request's socket pool.
export const db = new Proxy({} as PrismaClient, {
	get(_target, property) {
		const client = getDatabaseClient();
		const value = Reflect.get(client, property, client);
		return typeof value === "function" ? value.bind(client) : value;
	},
});
