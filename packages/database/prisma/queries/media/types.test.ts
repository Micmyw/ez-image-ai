import { describe, expect, it, vi } from "vitest";

vi.mock("../../client", () => ({ getDatabaseClient: vi.fn() }));

import {
	isDatabaseLockNotAvailable,
	isDatabaseSerializationConflict,
	isDatabaseUniqueConflict,
	runSerializable,
	type MediaTransactionClient,
	type SerializableAttemptEvent,
} from "./types";

const lockBusy = {
	code: "P2010",
	meta: { driverAdapterError: { cause: { originalCode: "55P03" } } },
};

describe("Serializable lock-not-available opt-in", () => {
	it("leaves existing callers at one attempt for NOWAIT lock contention", async () => {
		const transaction = vi.fn().mockRejectedValue(lockBusy);
		await expect(
			runSerializable({ $transaction: transaction } as unknown as MediaTransactionClient, vi.fn()),
		).rejects.toBe(lockBusy);
		expect(transaction).toHaveBeenCalledOnce();
	});

	it("shares one retry budget and reports actual conflict types when opted in", async () => {
		const serialization = { code: "P2034" };
		const transaction = vi
			.fn()
			.mockRejectedValueOnce(lockBusy)
			.mockRejectedValueOnce(serialization)
			.mockResolvedValue("committed");
		const events: SerializableAttemptEvent[] = [];
		await expect(
			runSerializable({ $transaction: transaction } as unknown as MediaTransactionClient, vi.fn(), {
				retryLockNotAvailable: true,
				onAttempt: (event) => events.push(event),
			}),
		).resolves.toBe("committed");
		expect(events.map(({ outcome }) => outcome)).toEqual([
			"STARTED",
			"LOCK_NOT_AVAILABLE",
			"STARTED",
			"SERIALIZATION_CONFLICT",
			"STARTED",
		]);
		expect(transaction).toHaveBeenCalledTimes(3);
		expect(transaction).toHaveBeenLastCalledWith(expect.any(Function), {
			isolationLevel: "Serializable",
			maxWait: 5_000,
			timeout: 20_000,
		});
	});

	it("spreads only confirmed serialization retries after rollback and keeps the four-attempt bound", async () => {
		vi.useFakeTimers();
		const random = vi.spyOn(Math, "random").mockReturnValue(0.5);
		try {
			const starts: number[] = [];
			const start = Date.now();
			const transaction = vi.fn(async () => {
				starts.push(Date.now() - start);
				throw { code: "40001" };
			});
			const result = expect(
				runSerializable(
					{ $transaction: transaction } as unknown as MediaTransactionClient,
					vi.fn(),
					{ serializationJitterMs: 256 },
				),
			).rejects.toMatchObject({ code: "40001" });
			await vi.runAllTimersAsync();
			await result;
			expect(starts).toEqual([0, 128, 384, 896]);
			expect(random).toHaveBeenCalledTimes(3);
		} finally {
			random.mockRestore();
			vi.useRealTimers();
		}
	});

	it("surfaces the original error after four confirmed lock failures", async () => {
		const transaction = vi.fn().mockRejectedValue(lockBusy);
		await expect(
			runSerializable({ $transaction: transaction } as unknown as MediaTransactionClient, vi.fn(), {
				retryLockNotAvailable: true,
			}),
		).rejects.toBe(lockBusy);
		expect(transaction).toHaveBeenCalledTimes(4);
	});

	it.each([
		{ code: "P1001", message: "connection lost after COMMIT" },
		{ code: "ETIMEDOUT", message: "55P03" },
		{ code: "ECONNRESET", cause: { originalCode: "40001" } },
		{ code: "P2028", cause: { kind: "TransactionWriteConflict" } },
		{ code: "ETIMEDOUT", cause: { originalCode: "55P03" } },
		{ code: "P1001", meta: { driverAdapterError: { cause: { originalCode: "40001" } } } },
		{ code: "P2010", cause: { originalCode: "08007", kind: "TransactionWriteConflict" } },
		new Error("55P03"),
	])("does not retry an unknown or network outcome", async (error) => {
		const transaction = vi.fn().mockRejectedValue(error);
		await expect(
			runSerializable({ $transaction: transaction } as unknown as MediaTransactionClient, vi.fn(), {
				retryLockNotAvailable: true,
				serializationJitterMs: 256,
			}),
		).rejects.toBe(error);
		expect(transaction).toHaveBeenCalledOnce();
	});

	it("uses only the current database failure for a retry or a uniqueness replay", () => {
		expect(isDatabaseSerializationConflict({ code: "40001" })).toBe(true);
		expect(
			isDatabaseSerializationConflict({
				code: "P2010",
				meta: { driverAdapterError: { cause: { originalCode: "40001" } } },
			}),
		).toBe(true);
		expect(isDatabaseUniqueConflict({ code: "23505" })).toBe(true);
		expect(isDatabaseUniqueConflict({ code: "P2002" })).toBe(true);
		for (const error of [
			null,
			undefined,
			"23505",
			{ code: "P1001", cause: { originalCode: "23505" } },
			{ code: "P2028", cause: { kind: "UniqueConstraintViolation" } },
		])
			expect(isDatabaseUniqueConflict(error)).toBe(false);
	});

	it("recognizes structured PostgreSQL lock failures only", () => {
		expect(isDatabaseLockNotAvailable(lockBusy)).toBe(true);
		expect(isDatabaseLockNotAvailable({ code: "55P03" })).toBe(true);
		expect(isDatabaseLockNotAvailable({ cause: { originalCode: "55P03" } })).toBe(true);
		for (const error of [null, undefined, "55P03", { message: "55P03" }, { code: "P2034" }])
			expect(isDatabaseLockNotAvailable(error)).toBe(false);
	});
});
