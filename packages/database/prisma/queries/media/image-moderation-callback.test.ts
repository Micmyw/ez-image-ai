import { describe, expect, it, vi } from "vitest";

import { createCallbackDatabaseTiming } from "./callback-timing";
import { imageModerationRetryAt } from "./image-moderation-callback";

describe("image review PENDING commit after a completion notification", () => {
	const now = new Date("2026-10-22T08:00:01Z");
	const callbackReceivedAt = new Date("2026-10-22T08:00:00Z");
	const retryAt = new Date("2026-10-22T08:00:31Z");
	const pending = {
		now,
		retryAt,
		callbackReceivedAt,
		claimedCallbackReceivedAt: null,
		providerTaskId: "review-task",
		submissionUncertain: false,
		pending: true,
	};
	it("keeps a callback that raced the query immediately due instead of sleeping", () => {
		expect(imageModerationRetryAt(pending)).toBe(now);
	});
	it("honors the normal retry after a query has already observed this callback", () => {
		expect(
			imageModerationRetryAt({
				...pending,
				claimedCallbackReceivedAt: new Date(callbackReceivedAt),
			}),
		).toBe(retryAt);
	});
	it.each([
		{ callbackReceivedAt: null },
		{ providerTaskId: null },
		{ submissionUncertain: true },
		{ pending: false },
	])("preserves polling, uncertainty and error backoff %j", (patch) => {
		expect(imageModerationRetryAt({ ...pending, ...patch })).toBe(retryAt);
	});
	it("cannot revive exhausted verification", () => {
		expect(imageModerationRetryAt({ ...pending, retryAt: null })).toBeNull();
	});
	it("does not postpone an already due retry", () => {
		const earlier = new Date(now.getTime() - 1_000);
		expect(imageModerationRetryAt({ ...pending, retryAt: earlier })).toBe(earlier);
	});
});

describe("callback transaction observations", () => {
	it("separates transaction acquisition, lock, query and commit acknowledgement", async () => {
		let now = 10;
		const onTiming = vi.fn();
		const timing = createCallbackDatabaseTiming({ onTiming }, () => now);
		const result = await timing.transaction(
			async (body) => {
				now += 100;
				const value = await body({});
				now += 20;
				return value;
			},
			async () => {
				await timing.measure("lock", async () => {
					now += 30;
				});
				await timing.measure("read", async () => {
					now += 40;
				});
				return "ready";
			},
		);
		expect(result).toBe("ready");
		expect(onTiming.mock.calls).toEqual([
			["transaction-start", 100, "ok"],
			["lock", 30, "ok"],
			["read", 40, "ok"],
			["transaction-finish", 20, "ok"],
		]);
	});
	it.each(["start", "body", "commit"] as const)(
		"never replays a transaction after a %s failure",
		async (stage) => {
			const failure = new Error("private database error");
			const onTiming = vi.fn();
			const timing = createCallbackDatabaseTiming({ onTiming });
			const body = vi.fn(async () => {
				if (stage === "body") throw failure;
				return "ready";
			});
			const run = vi.fn(async (operation: (client: object) => Promise<string>) => {
				if (stage === "start") throw failure;
				const value = await operation({});
				if (stage === "commit") throw failure;
				return value;
			});
			await expect(timing.transaction(run, body)).rejects.toBe(failure);
			expect(run).toHaveBeenCalledOnce();
			expect(body).toHaveBeenCalledTimes(stage === "start" ? 0 : 1);
			expect(onTiming).toHaveBeenLastCalledWith(
				stage === "start" ? "transaction-start" : "transaction-finish",
				expect.any(Number),
				"error",
			);
			expect(JSON.stringify(onTiming.mock.calls)).not.toContain("private");
		},
	);
	it("cannot turn a successful commit into a retry when diagnostics fail", async () => {
		const timing = createCallbackDatabaseTiming({
			onTiming() {
				throw new Error("sink failure");
			},
		});
		await expect(
			timing.transaction(
				(body) => body({}),
				() => timing.measure("persist", async () => "ready"),
			),
		).resolves.toBe("ready");
	});
});
