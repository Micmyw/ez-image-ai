import { Pool, type PoolClient } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";

import { Prisma, type PrismaClient } from "#prisma-runtime-client";

import {
	db,
	createSnapshotReader,
	createWorkerDatabaseScope,
	getSnapshotReader,
	getRequestSqlDatabase,
	type SqlExecutor,
	runWithDatabaseClient,
	runWithDatabaseClientConstructionObserver,
	createLazyDatabaseClient,
	createRuntimeDatabaseClient,
} from "./client";
import { recordAggregateTraffic } from "./queries/aggregate-traffic";
import { authDatabaseModel } from "./queries/auth-session";
import { recordGrowthEvent } from "./queries/growth-events";
import { claimOutboxBatch } from "./queries/media/outbox";
import {
	getMediaDatabaseClient,
	ModelTransactionRequired,
	runMediaMutation,
	runUploadTransaction,
} from "./queries/media/types";

function client(label: string) {
	const value = {
		user: { findMany: vi.fn(async () => [label]) },
		$transaction: vi.fn(function (this: unknown) {
			return this;
		}),
	};
	return value as unknown as PrismaClient;
}

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("request-owned snapshots", () => {
	const url = "postgresql://test:test@127.0.0.1:1/local_test";
	it("keeps nested SQL fragments and parameters across a Node route reload", async () => {
		const first = await import("#prisma-runtime-client");
		vi.resetModules();
		const next = await import("@repo/database/generated-client");
		expect(next.PrismaClient).toBe(first.PrismaClient);
		expect(next.Prisma).toBe(first.Prisma);
		const owner = next.Prisma.sql`"ownerId" = ${"user-a"}`;
		const query = first.Prisma.sql`SELECT ${1} WHERE ${owner} ${next.Prisma.empty}`;
		expect(query.text).toBe('SELECT $1 WHERE "ownerId" = $2 ');
		expect(query.values).toEqual([1, "user-a"]);
	});

	it("closes a direct worker pool once without creating a model client, even on failure", async () => {
		const end = vi.spyOn(Pool.prototype, "end").mockImplementation(async () => {});
		const create = vi.fn();
		await runWithDatabaseClientConstructionObserver(create, async () => {
			const dbScope = createWorkerDatabaseScope(url, { direct: true });
			try {
				await expect(
					dbScope.run(async () => {
						expect(getRequestSqlDatabase() === db).toBe(false);
						expect(getSnapshotReader() === db).toBe(false);
						throw new Error("CANCELLED");
					}),
				).rejects.toThrow("CANCELLED");
			} finally {
				await dbScope.dispose();
			}
		});
		expect(create).not.toHaveBeenCalled();
		expect(end).toHaveBeenCalledOnce();
		expect(getRequestSqlDatabase() === db).toBe(true);
	});
	it("uses independent pools for overlapping tasks, including an upgrade to model operations", async () => {
		const create = vi.fn();
		const end = vi.spyOn(Pool.prototype, "end").mockImplementation(async () => {});
		const scopes = [
			createWorkerDatabaseScope(url, { direct: true }),
			createWorkerDatabaseScope(url, { direct: true }),
		];
		try {
			const sql = await runWithDatabaseClientConstructionObserver(create, () =>
				Promise.all(
					scopes.map((scope) =>
						scope.run(async () => {
							const commands = getRequestSqlDatabase();
							await Promise.resolve();
							void db.generationJob;
							expect(getRequestSqlDatabase()).toBe(commands);
							return commands;
						}),
					),
				),
			);
			expect(sql[0]).not.toBe(sql[1]);
			expect(create).toHaveBeenCalledTimes(2);
		} finally {
			await Promise.all(scopes.map((s) => s.dispose()));
		}
		expect(end).toHaveBeenCalledTimes(2);
	});
	it("keeps scheduled Outbox scans serializable even through the request proxy", async () => {
		const operation = vi.fn(async () => []);
		const read = vi.fn(async () => []);
		const client = {
			$transaction: operation,
			$queryRaw: read,
		} as unknown as PrismaClient;
		await runWithDatabaseClient(client, () => {
			return claimOutboxBatch(
				{ workerId: "repair", scope: "recovery", limit: 1, leaseSeconds: 60 },
				db,
			);
		});
		expect(operation).toHaveBeenCalledWith(
			expect.any(Function),
			expect.objectContaining({ isolationLevel: "Serializable" }),
		);
		expect(read).not.toHaveBeenCalled();
	});
	it("binds every fresh read to one pool without constructing Prisma", async () => {
		const create = vi.fn(() => client("unexpected"));
		const query = vi
			.spyOn(Pool.prototype, "query")
			.mockImplementationOnce(async () => ({ rows: [{ ready: true }] }))
			.mockImplementationOnce(async () => ({ rows: [{ ready: false }] }));
		const end = vi.spyOn(Pool.prototype, "end").mockImplementation(async () => {});
		const reader = createSnapshotReader(url);
		const value = "product'key";
		await runWithDatabaseClient(
			createLazyDatabaseClient(create),
			async () => {
				const read = () =>
					getSnapshotReader().$queryRaw(Prisma.sql`SELECT ${value} IS NOT NULL AS ready`);
				await expect(read()).resolves.toEqual([{ ready: true }]);
				await runWithDatabaseClient(client("inner"), async () =>
					expect(getSnapshotReader()).toBe(db),
				);
				await expect(read()).resolves.toEqual([{ ready: false }]);
			},
			reader,
		);
		await reader.$disconnect();
		expect(getSnapshotReader()).toBe(db);
		expect(query).toHaveBeenCalledTimes(2);
		expect(query).toHaveBeenCalledWith("SELECT $1 IS NOT NULL AS ready", [value]);
		expect(query.mock.contexts[0]).toBe(query.mock.contexts[1]);
		expect(end).toHaveBeenCalledOnce();
		expect(create).not.toHaveBeenCalled();
	});

	it("binds standalone observations to the request pool without a second write on failure", async () => {
		const query = vi
			.spyOn(Pool.prototype, "query")
			.mockImplementationOnce(async () => ({ rows: [{ accepted: true }] }))
			.mockRejectedValueOnce(new Error("outcome unknown"));
		const end = vi.spyOn(Pool.prototype, "end").mockImplementation(async () => {});
		const direct = createSnapshotReader(url);
		const create = vi.fn(() => client("unnecessary"));
		const page = { path: "/create", source: "direct", device: "mobile" };
		try {
			await runWithDatabaseClient(
				createLazyDatabaseClient(create),
				async () => {
					await expect(recordAggregateTraffic(page)).resolves.toEqual({ accepted: true });
					await expect(
						recordGrowthEvent({
							...page,
							id: "test-event",
							sessionHash: "test-session",
							name: "page_viewed",
							userId: null,
							internal: false,
							medium: null,
							campaign: null,
							productKind: null,
							errorCategory: null,
						}),
					).rejects.toThrow("outcome unknown");
				},
				direct,
			);
		} finally {
			await direct.$disconnect();
		}
		expect(query).toHaveBeenCalledTimes(2);
		expect(query).toHaveBeenNthCalledWith(1, expect.stringContaining("traffic_aggregate"), [
			page.path,
			page.source,
			page.device,
		]);
		expect(query).toHaveBeenNthCalledWith(
			2,
			expect.stringContaining("growth_event"),
			expect.arrayContaining([expect.stringContaining('"id":"test-event"'), "test-session"]),
		);
		expect(query.mock.contexts[0]).toBe(query.mock.contexts[1]);
		expect(end).toHaveBeenCalledOnce();
		expect(create).not.toHaveBeenCalled();
	});

	it("does not allocate an unused pool or replay a failed read", async () => {
		const query = vi.spyOn(Pool.prototype, "query").mockRejectedValue(new Error("offline"));
		const end = vi.spyOn(Pool.prototype, "end").mockImplementation(async () => {});
		await createSnapshotReader(url).$disconnect();
		expect(end).not.toHaveBeenCalled();
		const reader = createSnapshotReader(url);
		await expect(reader.$queryRaw(Prisma.sql`SELECT 1`)).rejects.toThrow("offline");
		await reader.$disconnect();
		expect(query).toHaveBeenCalledOnce();
		expect(end).toHaveBeenCalledOnce();
	});
});

describe("request-owned SQL transactions", () => {
	async function exercise(commit: "ok" | "unknown" | "rolled-back" = "ok", failStatement = false) {
		const reader = createSnapshotReader("postgresql://test:test@127.0.0.1:1/upload_test");
		const query = vi.fn(async (text: string, _values?: unknown[]) => {
			if (text === "COMMIT") {
				if (commit === "unknown") throw new Error("unknown outcome");
				return { command: commit === "ok" ? "COMMIT" : "ROLLBACK" };
			}
			if (text === "ROLLBACK") return { command: "ROLLBACK" };
			if (failStatement && text.startsWith("INSERT")) throw new Error("write failed");
			return { rows: [{ id: "receipt" }], rowCount: 1 };
		});
		const release = vi.fn();
		const connect = vi
			.spyOn(reader.getPool(), "connect")
			.mockImplementation(async () => ({ query, release }) as unknown as PoolClient);
		const create = vi.fn(() => client("unexpected"));
		let captured: SqlExecutor | undefined;
		const result = await runWithDatabaseClient(
			createLazyDatabaseClient(create),
			async () => {
				return getRequestSqlDatabase()
					.$transaction(
						async (tx) => {
							captured = tx;
							const changed = await tx.$executeRaw`INSERT INTO audit_log (id) VALUES (${"q'1"})`;
							expect(changed).toBe(1);
							return tx.$queryRaw(Prisma.sql`SELECT id FROM audit_log WHERE id=${"q'1"}`);
						},
						{ isolationLevel: "Serializable", maxWait: 5000, timeout: 20000 },
					)
					.catch((e: unknown) => e);
			},
			reader,
		);
		await reader.$disconnect();
		expect(create).not.toHaveBeenCalled();
		expect(connect).toHaveBeenCalledOnce();
		expect(release).toHaveBeenCalledOnce();
		expect(query.mock.calls[0]?.[0]).toMatch(
			/^BEGIN ISOLATION LEVEL SERIALIZABLE; SET LOCAL statement_timeout/,
		);
		expect(query.mock.calls[1]).toEqual(["INSERT INTO audit_log (id) VALUES ($1)", ["q'1"]]);
		expect(captured).toBeDefined();
		await expect(captured!.$queryRaw`SELECT 1`).rejects.toThrow("SQL_TRANSACTION_CLOSED");
		return { result, query, release };
	}

	it.each([
		"statement",
		"commit",
		"rollback",
		"unconfirmed",
		"expired",
		"queue",
		"serialization",
		"models",
	] as const)("handles %s without guessing the transaction outcome", async (reason) => {
		const reader = createSnapshotReader("postgresql://test:test@127.0.0.1:1/upload_test");
		const orm = client("model");
		const transaction = vi.spyOn(orm, "$transaction");
		const release = vi.fn();
		let time = 0;
		vi.spyOn(performance, "now").mockImplementation(() => time);
		const query = vi.fn(async (statement: string) => {
			if (statement === "COMMIT") {
				if (reason === "commit") throw new Error("lost response");
				if (reason === "serialization" && release.mock.calls.length === 0)
					throw Object.assign(new Error("rolled back"), { code: "40001" });
			}
			if (statement === "ROLLBACK" && (reason === "rollback" || reason === "unconfirmed"))
				throw new Error("lost rollback");
			return { command: statement };
		});
		vi.spyOn(reader.getPool(), "connect").mockImplementation(async () => {
			if (reason === "queue") time += 5100;
			return { query, release } as unknown as PoolClient;
		});
		const operation = vi.fn(async () => {
			if (reason === "statement") throw new Error("bad input");
			if (reason === "unconfirmed")
				throw Object.assign(new Error("conflict"), { originalCode: "40001" });
			if (reason === "rollback" || reason === "models") throw new ModelTransactionRequired();
			if (reason === "expired") time += 20001;
			return "written";
		});
		try {
			const result = await runWithDatabaseClient(
				orm,
				() =>
					reason === "serialization" || reason === "unconfirmed"
						? runUploadTransaction(getRequestSqlDatabase(), operation)
						: runMediaMutation(orm, operation),
				reader,
			).catch((e: unknown) => e);
			expect(operation).toHaveBeenCalledTimes(
				reason === "queue" ? 0 : reason === "serialization" ? 2 : 1,
			);
			expect(transaction).toHaveBeenCalledTimes(reason === "models" ? 1 : 0);
			if (reason === "models") expect(result).toBe(orm);
			else if (reason === "serialization") {
				expect(result).toBe("written");
				expect(release.mock.calls).toEqual([[true], [false]]);
			} else {
				const messages = {
					statement: "bad input",
					commit: "lost response",
					rollback: "SQL_ROLLBACK_UNCONFIRMED",
					unconfirmed: "SQL_ROLLBACK_UNCONFIRMED",
					expired: "SQL_TRANSACTION_CLOSED",
					queue: "SQL_CONNECTION_TIMEOUT",
				};
				expect(result).toMatchObject({ message: messages[reason] });
			}
			if (reason !== "serialization")
				expect(release).toHaveBeenCalledExactlyOnceWith(
					reason === "commit" || reason === "rollback" || reason === "unconfirmed",
				);
			expect(query.mock.calls.slice(1).map(([sql]) => sql)).toEqual(
				reason === "queue"
					? []
					: reason === "commit"
						? ["COMMIT"]
						: reason === "serialization"
							? ["COMMIT", expect.stringMatching(/^BEGIN ISOLATION LEVEL SERIALIZABLE/), "COMMIT"]
							: ["ROLLBACK"],
			);
		} finally {
			await reader.$disconnect();
		}
	});

	it("never redirects an explicit unrelated database into the editor pool", async () => {
		const reader = createSnapshotReader("postgresql://test:test@127.0.0.1:1/upload_test");
		const other = client("other");
		try {
			await runWithDatabaseClient(
				client("editor"),
				async () => {
					expect(getSnapshotReader(other)).toBe(other);
					expect(getSnapshotReader()).toBe(reader);
					expect(getRequestSqlDatabase(other)).toBe(other);
					expect(getRequestSqlDatabase()).not.toBe(other);
				},
				reader,
			);
		} finally {
			await reader.$disconnect();
		}
	});
	it("binds reads and writes to a single transaction on the request pool", async () => {
		const { result, query, release } = await exercise();
		expect(result).toEqual([{ id: "receipt" }]);
		expect(query.mock.calls.slice(2)).toEqual([
			["SELECT id FROM audit_log WHERE id=$1", ["q'1"]],
			["COMMIT"],
		]);
		expect(release).toHaveBeenCalledWith(false);
		expect(getRequestSqlDatabase()).toBe(db);
	});

	it("rolls back a rejected operation before returning the connection", async () => {
		const { result, query, release } = await exercise("ok", true);
		expect(result).toMatchObject({ message: "write failed" });
		expect(query.mock.calls.slice(2)).toEqual([["ROLLBACK"]]);
		expect(release).toHaveBeenCalledWith(false);
	});

	it.each(["unknown", "rolled-back"] as const)(
		"discards a connection on %s COMMIT without replay",
		async (outcome) => {
			const { result, query, release } = await exercise(outcome);
			expect(result).toBeInstanceOf(Error);
			expect(query).toHaveBeenCalledTimes(4);
			expect(query.mock.calls.at(-1)).toEqual(["COMMIT"]);
			expect(release).toHaveBeenCalledWith(true);
		},
	);
});

describe("database runtime scope", () => {
	it("keeps the auth schema check identical to the generated Prisma model", async () => {
		const generated = createRuntimeDatabaseClient("postgresql://test:test@127.0.0.1:1/schema_test");
		try {
			type Field = {
				name: string;
				kind: string;
				isRequired?: boolean;
				hasDefaultValue?: boolean;
				isUpdatedAt?: boolean;
			};
			const actual = Reflect.get(generated, "_runtimeDataModel") as {
				models: Record<string, { fields: Field[] }>;
			};
			const expected = Object.fromEntries(
				Object.entries(actual.models).map(([name, { fields }]) => [
					name,
					fields
						.filter((field) => field.kind !== "object")
						.map((field) => ({
							name: field.name,
							required: field.isRequired === true,
							default: field.hasDefaultValue === true || field.isUpdatedAt === true,
						})),
				]),
			);
			const auth = Object.fromEntries(
				Object.entries(authDatabaseModel().models).map(([name, { fields }]) => [
					name,
					fields.map((field) => ({ name: field.name, required: false, default: false })),
				]),
			);
			expect(auth).toEqual(expected);
		} finally {
			await generated.$disconnect();
		}
	});
	it("routes overlapping asynchronous requests to their own clients", async () => {
		const first = client("first");
		const second = client("second");
		let release!: () => void;
		const ready = new Promise<void>((resolve) => {
			release = resolve;
		});
		const pending = runWithDatabaseClient(first, async () => {
			await ready;
			expect(getMediaDatabaseClient()).toBe(first);
			return db.user.findMany();
		});
		await runWithDatabaseClient(second, async () => {
			expect(await db.user.findMany()).toEqual(["second"]);
			expect(getMediaDatabaseClient()).toBe(second);
			release();
		});
		expect(await pending).toEqual(["first"]);
	});

	it("restores the outer scope after nested failure and binds client methods", async () => {
		const outer = client("outer");
		const inner = client("inner");
		await runWithDatabaseClient(outer, async () => {
			await expect(
				runWithDatabaseClient(inner, async () => {
					expect(getMediaDatabaseClient()).toBe(inner);
					throw new Error("nested failure");
				}),
			).rejects.toThrow("nested failure");
			expect(getMediaDatabaseClient()).toBe(outer);
			expect(db.$transaction([])).toBe(outer);
			expect(getMediaDatabaseClient(inner)).toBe(inner);
		});
	});

	it("fails closed outside a Workers request even when a Node URL exists", () => {
		vi.stubEnv("EZPIC_RUNTIME", "workers");
		vi.stubEnv("DATABASE_URL", "postgresql://unused:unused@localhost/unused");
		expect(() => db.user.findMany()).toThrow("DATABASE_REQUEST_SCOPE_REQUIRED");
		expect(() => getMediaDatabaseClient()).toThrow("DATABASE_REQUEST_SCOPE_REQUIRED");
	});

	it("constructs separate request clients without opening connections", async () => {
		const url = "postgresql://unused:unused@localhost/unused";
		const first = createRuntimeDatabaseClient(url);
		const second = createRuntimeDatabaseClient(url);
		expect(first).not.toBe(second);
		await Promise.all([first.$disconnect(), second.$disconnect()]);
	});
});

describe("lazy database client", () => {
	it("never constructs a client for a scope that is only disposed", async () => {
		const create = vi.fn(() => client("unused"));
		const lazy = createLazyDatabaseClient(create);
		await expect(lazy.$disconnect()).resolves.toBeUndefined();
		expect(create).not.toHaveBeenCalled();
	});

	it("does not construct a client for thenable probes", async () => {
		const create = vi.fn(() => client("unused"));
		const lazy = createLazyDatabaseClient(create);
		await Promise.resolve(lazy);
		expect(create).not.toHaveBeenCalled();
	});

	it("constructs one client on first use, shares it, and disconnects it", async () => {
		const disconnect = vi.fn(async () => {});
		const inner = {
			user: { findMany: vi.fn(async () => ["lazy"]) },
			$disconnect: disconnect,
		} as unknown as PrismaClient;
		const create = vi.fn(() => inner);
		const lazy = createLazyDatabaseClient(create);
		await runWithDatabaseClient(lazy, async () => {
			expect(await db.user.findMany()).toEqual(["lazy"]);
			expect(getMediaDatabaseClient()).toBe(lazy);
		});
		expect(create).toHaveBeenCalledTimes(1);
		await lazy.$disconnect();
		expect(create).toHaveBeenCalledTimes(1);
		expect(disconnect).toHaveBeenCalledTimes(1);
	});
});

describe("request client construction observation", () => {
	const url = "postgresql://unused:unused@localhost/unused";

	it("observes only successful first-use construction, without opening a connection", async () => {
		const observe = vi.fn();
		const create = vi.fn(() => createRuntimeDatabaseClient(url));
		const lazy = createLazyDatabaseClient(create);
		await runWithDatabaseClientConstructionObserver(observe, async () => {
			await Promise.resolve(lazy);
			await lazy.$disconnect();
			expect(observe).not.toHaveBeenCalled();
			expect(create).not.toHaveBeenCalled();
			// Accessing a delegate constructs the client but does not issue a query.
			expect(lazy.user).toBe(lazy.user);
			expect(create).toHaveBeenCalledTimes(1);
			expect(observe).toHaveBeenCalledTimes(1);
			expect(observe.mock.calls[0]).toEqual([expect.any(Number)]);
			expect(observe.mock.calls[0][0]).toBeGreaterThanOrEqual(0);
		});
		await lazy.$disconnect();
		expect(observe).toHaveBeenCalledTimes(1);
	});

	it("isolates overlapping observers and restores the outer scope after a nested failure", async () => {
		const first = vi.fn();
		const second = vi.fn();
		const clients: PrismaClient[] = [];
		let release!: () => void;
		const ready = new Promise<void>((resolve) => {
			release = resolve;
		});
		const pending = runWithDatabaseClientConstructionObserver(first, async () => {
			await ready;
			await expect(
				runWithDatabaseClientConstructionObserver(second, async () => {
					clients.push(createRuntimeDatabaseClient(url));
					throw new Error("nested failure");
				}),
			).rejects.toThrow("nested failure");
			clients.push(createRuntimeDatabaseClient(url));
		});
		await runWithDatabaseClientConstructionObserver(second, async () => {
			clients.push(createRuntimeDatabaseClient(url));
			release();
		});
		await pending;
		clients.push(createRuntimeDatabaseClient(url));
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).toHaveBeenCalledTimes(2);
		expect(new Set(clients).size).toBe(4);
		await Promise.all(clients.map((value) => value.$disconnect()));
	});

	it("keeps observer failures diagnostic-only and never reports a failed construction as success", async () => {
		const observe = vi.fn(() => {
			throw new Error("diagnostic sink failed");
		});
		const constructed = runWithDatabaseClientConstructionObserver(observe, () =>
			createRuntimeDatabaseClient(url),
		);
		expect(observe).toHaveBeenCalledTimes(1);
		await constructed.$disconnect();
		observe.mockClear();
		expect(() =>
			runWithDatabaseClientConstructionObserver(observe, () => createRuntimeDatabaseClient("")),
		).toThrow("DATABASE_URL is not set");
		expect(observe).not.toHaveBeenCalled();
	});
});
