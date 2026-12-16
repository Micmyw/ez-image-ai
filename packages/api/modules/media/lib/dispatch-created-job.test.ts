import { dispatchJob } from "@repo/jobs/orchestration/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { dispatchCreatedGeneration, startCreatedGenerationDispatch } from "./dispatch-created-job";
import { createFlowTiming } from "./flow-timing";
vi.mock("@repo/jobs/orchestration/client", () => ({ dispatchJob: vi.fn() }));
vi.mock("@repo/logs", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

describe("committed image dispatch", () => {
	beforeEach(() => vi.resetAllMocks());
	it("wakes only committed admission events, reusing the same identity after response loss", async () => {
		const wake = vi.mocked(dispatchJob).mockReset();
		wake.mockRejectedValue(new Error("ACCEPTED_RESPONSE_LOST"));
		const result = {
			job: { id: "committed-job", status: "RESERVED", version: 0, creditsReserved: 5n },
			replayed: false,
			continuationEventIds: ["committed-input"],
		};
		for (const replayed of [false, true])
			await expect(
				startCreatedGenerationDispatch({ ...result, replayed }, createFlowTiming()),
			).resolves.toBeUndefined();
		expect(wake.mock.calls).toEqual(
			Array.from({ length: 2 }, () => [
				"media-deliver-events",
				{ eventIds: ["committed-input"] },
				{ idempotencyKey: "generation-start:committed-job:0", timeoutMs: 3000 },
			]),
		);
		wake.mockClear();
		await dispatchCreatedGeneration({ ...result, continuationEventIds: [] });
		expect(wake).not.toHaveBeenCalled();
	});

	it("schedules the committed dispatch without changing its idempotency key", async () => {
		const notBefore = Date.now() + 10_000;
		await dispatchCreatedGeneration({
			job: { id: "paced", status: "RESERVED", version: 0 },
			replayed: false,
			continuationEventIds: ["send"],
			notBefore,
		});
		expect(dispatchJob).toHaveBeenCalledExactlyOnceWith(
			"media-deliver-events",
			{ eventIds: ["send"] },
			{ idempotencyKey: "generation-start:paced:0", notBefore, timeoutMs: 3000 },
		);
	});

	it.each([
		"SUBMITTING",
		"PROVIDER_PENDING",
		"PROVIDER_RUNNING",
		"FINALIZING",
		"SUCCEEDED",
		"FAILED",
		"CANCELED",
		"NEEDS_RECONCILIATION",
	])("never looks up or requeues a %s job", async (status) => {
		await dispatchCreatedGeneration({
			job: { id: "job", status, version: 2 },
			replayed: true,
			continuationEventIds: ["stale-event"],
		});
		expect(dispatchJob).not.toHaveBeenCalled();
	});
	it("wakes only a pending receipt on a lost-response replay", async () => {
		await dispatchCreatedGeneration({
			job: { id: "job", status: "RESERVED", version: 0 },
			replayed: true,
			continuationEventIds: ["pending"],
		});
		expect(dispatchJob).toHaveBeenCalledExactlyOnceWith(
			"media-deliver-events",
			{ eventIds: ["pending"] },
			{ idempotencyKey: "generation-start:job:0", timeoutMs: 3000 },
		);
	});
});
