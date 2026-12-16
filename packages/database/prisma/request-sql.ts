import type { Pool, PoolClient } from "pg";

import { Prisma } from "#prisma-runtime-client";

import { SqlConnectionTimeout } from "../shared/transaction-errors";
import type { SnapshotReader } from "./client";

export interface SqlExecutor extends SnapshotReader {
	$executeRaw(query: Prisma.Sql | TemplateStringsArray, ...values: unknown[]): Promise<number>;
}

/** The same parameterized statements run on a supplied Prisma client or on the
 * website's request pool. This interface cannot access models or nest transactions. */
export interface SqlDatabase<Tx = SqlExecutor> extends SqlExecutor {
	$transaction<T>(
		operation: (tx: Tx) => Promise<T>,
		options?: {
			isolationLevel: "Serializable" | "ReadCommitted";
			timeout: number;
			maxWait: number;
		},
	): Promise<T>;
}

export function sqlCommands(connection: () => Pool | PoolClient) {
	function execute(query: Prisma.Sql | TemplateStringsArray, values: unknown[]) {
		const sql = "text" in query ? query : Prisma.sql(query, ...values);
		return connection().query(sql.text, sql.values);
	}
	return {
		async $queryRaw<T>(this: void, query: Prisma.Sql | TemplateStringsArray, ...values: unknown[]) {
			return (await execute(query, values)).rows as T;
		},
		async $executeRaw(query, ...values) {
			return (await execute(query, values)).rowCount ?? 0;
		},
	} satisfies SqlExecutor;
}

/** Direct transactions may only issue parameterized SQL. No external I/O is
 * allowed inside the callback. Never switch drivers after BEGIN or replay a
 * failed commit here. The caller only retries proven serialization failures. */
export function requestSql(pool: Pool): SqlDatabase {
	return {
		...sqlCommands(() => pool),
		async $transaction(operation, options) {
			const isolation =
				options?.isolationLevel === "Serializable" ? "SERIALIZABLE" : "READ COMMITTED";
			const timeout = options?.timeout ?? 5_000;
			if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new Error("SQL_TIMEOUT_INVALID");
			const start = performance.now();
			const connection = await pool.connect();
			let discard = true;
			let active = false;
			try {
				if (performance.now() - start >= (options?.maxWait ?? 2_000)) {
					discard = false;
					throw new SqlConnectionTimeout();
				}
				const deadline = performance.now() + timeout;
				const current = () => {
					if (!active || performance.now() >= deadline) throw new Error("SQL_TRANSACTION_CLOSED");
					return connection;
				};
				await connection.query(
					`BEGIN ISOLATION LEVEL ${isolation}; SET LOCAL statement_timeout = ${timeout}; SET LOCAL idle_in_transaction_session_timeout = ${timeout}`,
				);
				active = true;
				const result = await operation(sqlCommands(current));
				current();
				active = false;
				const committed = await connection.query("COMMIT");
				if (committed.command !== "COMMIT") throw new Error("SQL_COMMIT_FAILED");
				discard = false;
				return result;
			} catch (error) {
				if (active) {
					active = false;
					try {
						const rolledBack = await connection.query("ROLLBACK");
						discard = rolledBack.command !== "ROLLBACK";
					} catch {
						// A lost rollback must never authorize another execution.
					}
					if (discard)
						throw Object.assign(new Error("SQL_ROLLBACK_UNCONFIRMED", { cause: error }), {
							code: "SQL_ROLLBACK_UNCONFIRMED",
						});
				}
				throw error;
			} finally {
				connection.release(discard);
			}
		},
	};
}
