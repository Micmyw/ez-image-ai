import { call } from "@orpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getGenerationDurationEstimate: vi.fn() }));
vi.mock("@repo/database/media-generation-duration", () => mocks);
vi.mock("@repo/database/client", () => ({
	getSnapshotReader: () => ({}),
	runWithDatabaseClientConstructionObserver: vi.fn(),
}));

let getGenerationDuration: typeof import("./get-generation-duration").getGenerationDuration;

const input = { productKey: "image-nano-banana-2-lite", skuKey: "nano-banana-2-lite-1k" } as const;
beforeEach(async () => {
	vi.resetModules();
	({ getGenerationDuration } = await import("./get-generation-duration"));
	vi.clearAllMocks();
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2031-11-05T00:00:00Z"));
	vi.stubEnv("NODE_ENV", "production");
	vi.stubEnv("MEDIA_ENABLED_PROVIDERS", "kie");
	mocks.getGenerationDurationEstimate.mockResolvedValue({ kind: "processing" });
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe("getGenerationDuration", () => {
	it("reads only a public selection and caches its aggregate separately from generation", async () => {
		const responseHeaders = new Headers();
		expect(
			await call(getGenerationDuration, input, {
				context: { headers: new Headers(), responseHeaders },
			}),
		).toEqual({ kind: "processing" });
		expect(mocks.getGenerationDurationEstimate).toHaveBeenCalledWith(
			{ ...input, serviceClass: "STANDARD" },
			{},
		);
		expect(responseHeaders.get("Cache-Control")).toBe("public, max-age=120");
	});
	it("does not expose duration numbers from development or mock mode", async () => {
		vi.stubEnv("NODE_ENV", "development");
		expect(
			await call(getGenerationDuration, input, { context: { headers: new Headers() } }),
		).toEqual({ kind: "processing" });
		expect(mocks.getGenerationDurationEstimate).not.toHaveBeenCalled();
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("MEDIA_ENABLED_PROVIDERS", "");
		expect(
			await call(getGenerationDuration, input, { context: { headers: new Headers() } }),
		).toEqual({ kind: "processing" });
		expect(mocks.getGenerationDurationEstimate).not.toHaveBeenCalled();
	});
	it("returns no seconds when the aggregate read fails", async () => {
		mocks.getGenerationDurationEstimate.mockRejectedValue(new Error("private database detail"));
		const responseHeaders = new Headers();
		expect(
			await call(getGenerationDuration, input, {
				context: { headers: new Headers(), responseHeaders },
			}),
		).toEqual({ kind: "processing" });
		expect(responseHeaders.get("Cache-Control")).toBe("no-store");
	});
	it("requires a current provider list even if a prior aggregate is warm", async () => {
		await call(getGenerationDuration, input, { context: { headers: new Headers() } });
		mocks.getGenerationDurationEstimate.mockClear();
		vi.stubEnv("MEDIA_ENABLED_PROVIDERS", undefined);
		vi.stubEnv("MEDIA_PROVIDER_ADAPTER", "kie");
		expect(
			await call(getGenerationDuration, input, { context: { headers: new Headers() } }),
		).toEqual({ kind: "processing" });
		expect(mocks.getGenerationDurationEstimate).not.toHaveBeenCalled();
	});
	it("keeps only completed public values by SKU and service class for two minutes", async () => {
		const responseHeaders = new Headers();
		const read = (serviceClass: "STANDARD" | "GUEST_SLOW" = "STANDARD") =>
			call(
				getGenerationDuration,
				{ ...input, serviceClass },
				{ context: { headers: new Headers(), responseHeaders } },
			);
		await read();
		vi.advanceTimersByTime(77_000);
		await read();
		expect(mocks.getGenerationDurationEstimate).toHaveBeenCalledTimes(1);
		expect(responseHeaders.get("cache-control")).toBe("public, max-age=43");
		await read("GUEST_SLOW");
		expect(mocks.getGenerationDurationEstimate).toHaveBeenCalledTimes(2);
		vi.advanceTimersByTime(43_000);
		await read();
		expect(mocks.getGenerationDurationEstimate).toHaveBeenCalledTimes(3);
	});
	it("counts query time and never serves a range beyond its last sample's deadline", async () => {
		const responseHeaders = new Headers();
		const read = () =>
			call(getGenerationDuration, input, {
				context: { headers: new Headers(), responseHeaders },
			});
		const value = {
			kind: "range",
			minimumSeconds: 30,
			maximumSeconds: 90,
			sampleSize: 8,
			asOf: new Date().toISOString(),
			latestSampleAt: "2031-11-04T00:00:06.000Z",
			percentiles: "p50-p90",
			windowHours: 168,
			cohort: "completed-tasks-excluding-marked-internal",
		};
		mocks.getGenerationDurationEstimate.mockImplementation(async () => {
			vi.advanceTimersByTime(3500);
			return value;
		});
		expect(await read()).toEqual(value);
		expect(responseHeaders.get("cache-control")).toBe("public, max-age=2");
		vi.advanceTimersByTime(2500);
		expect(await read()).toEqual({ kind: "processing" });
		expect(responseHeaders.get("cache-control")).toBe("no-store");
		expect(mocks.getGenerationDurationEstimate).toHaveBeenCalledTimes(2);
	});
	it("rejects identifiers and mismatched SKUs before executing a read", async () => {
		await expect(
			call(
				getGenerationDuration,
				{ ...input, skuKey: "gpt-image-2-1k" },
				{ context: { headers: new Headers() } },
			),
		).rejects.toThrow();
		await expect(
			call(getGenerationDuration, { ...input, userId: "private-owner" } as never, {
				context: { headers: new Headers() },
			}),
		).rejects.toThrow();
		expect(mocks.getGenerationDurationEstimate).not.toHaveBeenCalled();
	});
});
