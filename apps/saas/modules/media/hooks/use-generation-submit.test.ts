import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
type HookSlot = {
	current?: unknown;
	value?: unknown;
	deps?: unknown[];
	cleanup?: (() => void) | void;
	observer?: MutationObserver<unknown, Error, unknown>;
};
const hooks = vi.hoisted(() => ({
	slots: [] as HookSlot[],
	cursor: 0,
	client: null as QueryClient | null,
	query: vi.fn(() => ({})),
}));
const api = vi.hoisted(() => ({
	createQuote: vi.fn(),
	createGeneration: vi.fn(),
	submitGeneration: vi.fn(),
}));
const analytics = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock("@repo/utils", async (importOriginal) => ({
	...(await importOriginal<typeof import("@repo/utils")>()),
	captureBrowserGrowthAnalyticsAttribution: analytics.capture,
}));
vi.mock("@shared/lib/orpc-client", () => ({ orpcClient: { media: api } }));
vi.mock("@shared/lib/growth-analytics", () => ({
	saasGrowthFunnel: { quoteCreated: vi.fn(), generationConfirmed: vi.fn() },
}));
vi.mock("react", () => ({
	useCallback: <T>(callback: T) => callback,
	useRef: (value: unknown) => (hooks.slots[hooks.cursor++] ??= { current: value }),
	useState: (value: unknown) => {
		const slot = (hooks.slots[hooks.cursor++] ??= { value });
		return [
			slot.value,
			(next: unknown) => {
				slot.value = next;
			},
		];
	},
	useEffect: (effect: () => (() => void) | void, deps: unknown[]) => {
		const index = hooks.cursor++;
		const previous = hooks.slots[index];
		if (previous?.deps && deps.every((value, index) => value === previous.deps![index])) return;
		previous?.cleanup?.();
		hooks.slots[index] = { deps, cleanup: effect() };
	},
}));
vi.mock("@tanstack/react-query", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tanstack/react-query")>();
	return {
		...actual,
		useQuery: hooks.query,
		useQueryClient: () => hooks.client!,
		useMutation: (
			options: import("@tanstack/react-query").MutationObserverOptions<unknown, Error, unknown>,
		) => {
			const slot = (hooks.slots[hooks.cursor++] ??= {});
			const observer = (slot.observer ??= new actual.MutationObserver(hooks.client!, options));
			observer.setOptions(options);
			return {
				reset: () => observer.reset(),
				mutateAsync: (input: unknown) => observer.mutate(input),
			};
		},
	};
});
import { saasGrowthFunnel } from "@shared/lib/growth-analytics";

import { jobQueryKey } from "../lib/job-status";
import { refreshGenerationQueries, useGeneration } from "./use-generation";
function renderGeneration(options: Parameters<typeof useGeneration>[0] = { ownerId: "owner-a" }) {
	hooks.cursor = 0;
	return useGeneration(options);
}
async function flush() {
	for (let count = 0; count < 20; count++) await Promise.resolve();
}
function unmount() {
	for (const slot of hooks.slots) slot.cleanup?.();
}
const submission = {
	productKey: "image-nano-banana-2-lite" as const,
	expectedCredits: "5",
	input: {
		kind: "text-to-image" as const,
		prompt: "A paper landscape",
		skuKey: "nano-banana-2-lite-1k" as const,
		aspectRatio: "auto" as const,
	},
};
const pair = {
	...submission,
	input: {
		...submission.input,
		kind: "image-to-image" as const,
		sourceAssetId: "primary-photo",
		referenceAssetId: "style-photo",
	},
	temporaryReferenceToken: "private-primary-token",
	referenceTemporaryToken: "private-reference-token",
};
const result = {
	job: { id: "job-1", status: "QUEUED", version: 1, creditsReserved: "5" },
	replayed: false,
};
const response = {
	...result,
	quote: {
		id: "quote-1",
		productKey: submission.productKey,
		credits: "5",
		expiresAt: "2099-01-01T00:00:00.000Z",
	},
};
beforeEach(() => {
	hooks.slots = [];
	hooks.cursor = 0;
	hooks.client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	vi.clearAllMocks();
	api.submitGeneration.mockReset().mockResolvedValue(response);
	api.createQuote.mockReset().mockResolvedValue(response.quote);
	analytics.capture
		.mockReset()
		.mockReturnValue({ enabled: false, context: null, capturedAt: Date.now() });
});
afterEach(() => {
	unmount();
	hooks.client?.clear();
	vi.useRealTimers();
	vi.restoreAllMocks();
});
describe("one-request generation", () => {
	const recentKey = ["media-jobs", { recent: true }, "owner-a"];
	const reserved = {
		id: "reserved",
		status: "RESERVED",
		version: 0,
		createdAt: "2026-12-12T01:00:00.000Z",
		creditsReserved: "5",
		fundingSource: "CREDITS",
		imagePassUnits: 0,
	};
	it.each([
		"events",
		"pair",
		"queue",
		"short queue",
		"poll only",
		"slow reply",
		"no socket",
		"replay",
		"owner",
		"newer",
		"unmounted",
	] as const)(
		"seeds progress without previews or upload credentials for fresh reservations only (%s)",
		async (mode) => {
			vi.useFakeTimers({ toFake: ["Date", "performance"] });
			vi.stubGlobal("WebSocket", mode === "no socket" ? undefined : class {});
			try {
				const key = jobQueryKey(reserved.id, "owner-a");
				const existing =
					mode === "newer" ? { ...reserved, version: 2, status: "FAILED" } : undefined;
				if (existing) hooks.client!.setQueryData(key, existing);
				const queue = mode === "queue" || mode === "short queue";
				const eventsEnabled = !queue && mode !== "poll only" && mode !== "slow reply";
				api.submitGeneration.mockImplementationOnce(async () => {
					vi.advanceTimersByTime(mode === "slow reply" ? 1100 : 250);
					return {
						...response,
						job: reserved,
						replayed: mode === "replay",
						progress: {
							ownerId: mode === "owner" ? "owner-b" : "owner-a",
							eventsEnabled,
							observedAt: Date.now(),
							inputReferenceState: "VERIFYING",
							queueWait: queue ? { seconds: mode === "queue" ? 10 : 1 } : undefined,
						},
					};
				});
				const request = renderGeneration().createGeneration.mutateAsync(
					mode === "pair"
						? pair
						: {
								...submission,
								temporaryReferenceToken: "private-token",
								input: { ...submission.input, kind: "image-to-image", sourceAssetId: "asset" },
							},
				);
				if (mode === "unmounted") unmount();
				await request;
				const data = hooks.client!.getQueryData(key);
				if (["queue", "events", "pair", "short queue", "no socket", "poll only"].includes(mode)) {
					expect(data).toMatchObject({
						firstReadAt:
							Date.now() + (mode === "queue" || mode === "events" || mode === "pair" ? 2000 : 750),
						eventsEnabled,
						status: "RESERVED",
						input: mode === "pair" ? pair.input : { sourceAssetId: "asset" },
						inputReferenceState: "VERIFYING",
						assets: [],
						inputAssets: [],
					});
					expect(JSON.stringify(data)).not.toContain("private-");
				} else expect(data).toEqual(existing);
				expect(hooks.client!.getQueryData(jobQueryKey(reserved.id, "owner-b"))).toBeUndefined();
			} finally {
				vi.useRealTimers();
				vi.unstubAllGlobals();
			}
		},
	);
	const recent = {
		pages: [
			{
				items: ["3", "2", "1"].map((id) => ({ id, createdAt: "2026-12-11T00:00:00.000Z" })),
				nextCursor: null,
			},
		],
		pageParams: [undefined],
	};
	it.each([
		"new",
		"replay",
		"other owner",
		"older",
		"gap",
		"busy",
		"invalidated",
		"pass",
		"no snapshot",
	] as const)(
		"only applies a committed credit update to a matching idle account: %s",
		async (scenario) => {
			const client = hooks.client!;
			const key = ["media-credit-account", "owner-a"];
			const account = {
				version: 4,
				spendableCredits: "10",
				reservedCredits: "1",
				imagePass: { available: 2 },
			};
			const read = vi.fn(async () => account);
			const stamp = Date.now() - 2_000;
			client.setQueryData(key, account, { updatedAt: stamp });
			const observer = new QueryObserver(client, {
				queryKey: key,
				queryFn: read,
				staleTime: 60_000,
			});
			const stop = observer.subscribe(() => {});
			if (scenario === "invalidated")
				await client.invalidateQueries({ queryKey: key, refetchType: "none" });
			if (scenario === "busy") {
				read.mockImplementationOnce(() => new Promise(() => {}));
				void observer.refetch();
			}
			const updated = {
				version: scenario === "older" ? 4 : scenario === "gap" ? 6 : 5,
				spendableCredits: "5",
				reservedCredits: "6",
			};
			api.submitGeneration.mockResolvedValueOnce({
				...response,
				job: scenario === "pass" ? { ...reserved, fundingSource: "IMAGE_PASS" } : reserved,
				replayed: scenario === "replay",
				creditUpdate:
					scenario === "no snapshot"
						? undefined
						: {
								...updated,
								ownerId: scenario === "other owner" ? "owner-b" : "owner-a",
							},
			});
			await renderGeneration().createGeneration.mutateAsync(submission);
			await flush();
			if (scenario === "new") {
				expect(read).not.toHaveBeenCalled();
				expect(client.getQueryData(key)).toEqual({ ...account, ...updated });
				expect(client.getQueryState(key)?.dataUpdatedAt).toBe(stamp);
			} else {
				expect(read).toHaveBeenCalledTimes(scenario === "busy" ? 2 : 1);
				expect(client.getQueryData(key)).toEqual(account);
			}
			stop();
		},
	);
	it("adds an accepted reservation to this owner's three recent rows without reading history again", async () => {
		const client = hooks.client!;
		const fetchList = vi.fn().mockResolvedValue(recent);
		const history = new QueryObserver(client, { queryKey: recentKey, queryFn: fetchList });
		const stop = history.subscribe(() => {});
		await flush();
		const other = ["media-jobs", { recent: true }, "owner-b"];
		client.setQueryData(other, recent);
		const pages = ["media-jobs", { status: "active" }, "owner-a"];
		client.setQueryData(pages, recent);
		const before = client.getQueryState(recentKey)!.dataUpdatedAt;
		api.submitGeneration.mockResolvedValueOnce({ ...response, job: reserved });
		await renderGeneration().createGeneration.mutateAsync(submission);
		await flush();
		expect(fetchList).toHaveBeenCalledOnce();
		expect(client.getQueryState(recentKey)).toMatchObject({
			isInvalidated: false,
			dataUpdatedAt: before,
		});
		expect(client.getQueryData(recentKey)).toEqual({
			...recent,
			pages: [
				{
					nextCursor: null,
					items: [
						{
							...reserved,
							productKey: submission.productKey,
							skuKey: submission.input.skuKey,
							aspectRatio: "auto",
							creditsCharged: "0",
							creditsReleased: "0",
							outputCount: 0,
						},
						...recent.pages[0]!.items.slice(0, 2),
					],
				},
			],
		});
		expect(client.getQueryData(other)).toEqual(recent);
		expect(client.getQueryState(pages)?.isInvalidated).toBe(true);
		expect(client.getQueryData(["media-job", reserved.id, "owner-a"])).toBeUndefined();
		stop();
	});
	it.each(["replay", "newer", "same job", "overlap", "uncertain"])(
		"refreshes the list on %s without overwriting a current snapshot",
		async (scenario) => {
			const client = hooks.client!;
			const snapshot = {
				...recent,
				pages: [
					{
						nextCursor: null,
						items: [
							{
								...reserved,
								id: scenario === "same job" ? reserved.id : "other",
								version: 4,
								createdAt:
									scenario === "same job" || scenario === "newer"
										? reserved.createdAt
										: "2026-12-10T00:00:00.000Z",
							},
						],
					},
				],
			};
			client.setQueryData(recentKey, snapshot);
			const hold = Promise.withResolvers<typeof snapshot>();
			const reading =
				scenario === "overlap"
					? client.fetchQuery({ queryKey: recentKey, queryFn: () => hold.promise })
					: undefined;
			if (scenario === "uncertain") api.submitGeneration.mockRejectedValueOnce(new Error("lost"));
			else
				api.submitGeneration.mockResolvedValueOnce({
					...response,
					job: reserved,
					replayed: scenario === "replay",
				});
			const pending = renderGeneration().createGeneration.mutateAsync(submission);
			if (scenario === "uncertain") await expect(pending).rejects.toThrow("lost");
			else await pending;
			expect(client.getQueryState(recentKey)?.isInvalidated).toBe(true);
			expect(client.getQueryData(recentKey)).toEqual(snapshot);
			hold.resolve(snapshot);
			await reading;
		},
	);
	it("loads only the owner's balances when opening the configured image picker", () => {
		renderGeneration();
		expect(hooks.query).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				queryKey: ["media-credit-account", "owner-a"],
				enabled: true,
			}),
		);
	});
	it("preserves paid template context in preparation and submission", async () => {
		const generation = renderGeneration();
		const paidSubmission = { ...submission, generationAccess: "paid" as const };
		await generation.prepareGeneration(paidSubmission);
		await generation.createGeneration.mutateAsync(paidSubmission);
		expect(api.createQuote).toHaveBeenCalledWith(
			expect.objectContaining({ generationAccess: "paid" }),
		);
		expect(api.submitGeneration).toHaveBeenCalledWith(
			expect.objectContaining({
				generationAccess: "paid",
				idempotencyKey: api.createQuote.mock.calls[0]![0].preparation.idempotencyKey,
			}),
		);
	});
	it("binds both photos and both receipts to the prepared and submitted request", async () => {
		const generation = renderGeneration();
		const first = generation.prepareGeneration(pair);
		const { referenceTemporaryToken, ...rest } = pair;
		expect(generation.prepareGeneration({ referenceTemporaryToken, ...rest })).toBe(first);
		await first;
		const key = api.createQuote.mock.calls[0]![0].preparation.idempotencyKey;
		expect(api.createQuote).toHaveBeenCalledExactlyOnceWith({
			productKey: pair.productKey,
			input: pair.input,
			temporaryReferenceToken: pair.temporaryReferenceToken,
			referenceTemporaryToken,
			preparation: { expectedCredits: pair.expectedCredits, idempotencyKey: key },
		});
		await generation.createGeneration.mutateAsync(pair);
		expect(api.submitGeneration).toHaveBeenCalledExactlyOnceWith({ ...pair, idempotencyKey: key });
	});
	it.each([
		{ ...pair, input: { ...pair.input, referenceAssetId: "different-photo" } },
		{ ...pair, referenceTemporaryToken: "new-reference-receipt" },
		{ ...pair, temporaryReferenceToken: "new-primary-receipt" },
		{
			...pair,
			input: {
				...pair.input,
				sourceAssetId: pair.input.referenceAssetId,
				referenceAssetId: pair.input.sourceAssetId,
			},
			temporaryReferenceToken: pair.referenceTemporaryToken,
			referenceTemporaryToken: pair.temporaryReferenceToken,
		},
	])("never reuses a prepared key for a changed photo role or receipt (%#)", async (edited) => {
		const generation = renderGeneration();
		await generation.prepareGeneration(pair);
		await generation.prepareGeneration(edited);
		await generation.createGeneration.mutateAsync(edited);
		expect(api.createQuote).toHaveBeenCalledTimes(2);
		const first = api.createQuote.mock.calls[0]![0].preparation.idempotencyKey;
		const second = api.createQuote.mock.calls[1]![0].preparation.idempotencyKey;
		expect(second).not.toBe(first);
		expect(api.submitGeneration).toHaveBeenCalledExactlyOnceWith({
			...edited,
			idempotencyKey: second,
		});
	});
	it("does not coalesce another pair or change an uncertain request before an explicit edit", async () => {
		const generation = renderGeneration();
		const edited = { ...pair, input: { ...pair.input, referenceAssetId: "different-photo" } };
		const lost = Promise.withResolvers<typeof response>();
		api.submitGeneration.mockReturnValueOnce(lost.promise);
		const pending = expect(generation.createGeneration.mutateAsync(pair)).rejects.toThrow("lost");
		const other = generation.createGeneration.mutateAsync(edited);
		await flush();
		lost.reject(new Error("lost"));
		await pending;
		await expect(other).resolves.toBeNull();
		await expect(generation.createGeneration.mutateAsync(edited)).resolves.toBeNull();
		await expect(generation.createGeneration.mutateAsync(submission)).resolves.toBeNull();
		await generation.createGeneration.mutateAsync(pair);
		expect(api.submitGeneration).toHaveBeenCalledTimes(2);
		expect(api.submitGeneration.mock.calls[1]).toEqual(api.submitGeneration.mock.calls[0]);
		generation.beginNewAction();
		await generation.createGeneration.mutateAsync(edited);
		expect(api.submitGeneration.mock.calls[2]![0].idempotencyKey).not.toBe(
			api.submitGeneration.mock.calls[0]![0].idempotencyKey,
		);
	});
	it("never forwards a stray reference receipt without its asset", async () => {
		const generation = renderGeneration();
		const invalid = { ...submission, referenceTemporaryToken: pair.referenceTemporaryToken };
		await generation.prepareGeneration(invalid);
		await expect(generation.createGeneration.mutateAsync(invalid)).resolves.toBeNull();
		expect(api.createQuote).not.toHaveBeenCalled();
		expect(api.submitGeneration).not.toHaveBeenCalled();
	});
	it("shares pending preparation with Generate and preserves the server identity", async () => {
		let approve!: (value: typeof response.quote) => void;
		api.createQuote.mockReturnValueOnce(
			new Promise((resolve) => {
				approve = resolve;
			}),
		);
		const generation = renderGeneration();
		const preparing = generation.prepareGeneration(submission);
		expect(generation.prepareGeneration(submission)).toBe(preparing);
		const submitting = generation.createGeneration.mutateAsync(submission);
		await flush();
		expect(api.submitGeneration).not.toHaveBeenCalled();
		approve(response.quote);
		await expect(submitting).resolves.toEqual(result);
		expect(api.createQuote).toHaveBeenCalledOnce();
		expect(api.submitGeneration.mock.calls[0]![0].idempotencyKey).toBe(
			api.createQuote.mock.calls[0]![0].preparation.idempotencyKey,
		);
	});
	it.each(["prepare", "generate"] as const)(
		"shares an in-flight text refusal when changing reference before %s",
		async (next) => {
			const refusal = Object.assign(new Error("CONTENT_NOT_ALLOWED"), {
				data: { code: "CONTENT_NOT_ALLOWED", moderationReason: "restrictedContent" },
			});
			let reject!: (error: Error) => void;
			api.createQuote.mockReturnValueOnce(
				new Promise((_resolve, fail) => {
					reject = fail;
				}),
			);
			const generation = renderGeneration();
			const original = expect(generation.prepareGeneration(submission)).rejects.toBe(refusal);
			generation.beginNewAction();
			const edited = {
				...submission,
				input: { ...submission.input, kind: "image-to-image" as const, sourceAssetId: "new-photo" },
			};
			const attempt =
				next === "prepare"
					? generation.prepareGeneration(edited)
					: generation.createGeneration.mutateAsync(edited);
			await flush();
			expect(api.createQuote).toHaveBeenCalledOnce();
			expect(api.submitGeneration).not.toHaveBeenCalled();
			reject(refusal);
			await original;
			await expect(attempt).rejects.toBe(refusal);
			expect(api.createQuote).toHaveBeenCalledOnce();
			expect(api.submitGeneration).not.toHaveBeenCalled();
		},
	);
	it.each(["allowed", "offline"] as const)(
		"prepares a changed draft with its own identity after the first check is %s",
		async (outcome) => {
			const firstQuote = Promise.withResolvers<typeof response.quote>();
			api.createQuote.mockReturnValueOnce(firstQuote.promise);
			const generation = renderGeneration();
			const first = generation.prepareGeneration(submission).catch(() => undefined);
			generation.beginNewAction();
			const edited = { ...submission, input: { ...submission.input, aspectRatio: "1:1" as const } };
			const second = generation.prepareGeneration(edited);
			expect(api.createQuote).toHaveBeenCalledOnce();
			if (outcome === "allowed") firstQuote.resolve(response.quote);
			else firstQuote.reject(new Error("Network response lost"));
			await Promise.all([first, second]);
			expect(api.createQuote).toHaveBeenCalledTimes(2);
			const [original, changed] = api.createQuote.mock.calls;
			expect(changed![0].input).toEqual(edited.input);
			expect(changed![0].preparation.idempotencyKey).not.toBe(
				original![0].preparation.idempotencyKey,
			);
		},
	);
	it("allows another owner to prepare the same text while the first owner's check is pending", async () => {
		const firstQuote = Promise.withResolvers<typeof response.quote>();
		api.createQuote.mockReturnValueOnce(firstQuote.promise);
		const first = renderGeneration({ ownerId: "owner-a" }).prepareGeneration(submission);
		await renderGeneration({ ownerId: "owner-b" }).prepareGeneration(submission);
		expect(api.createQuote).toHaveBeenCalledTimes(2);
		firstQuote.resolve(response.quote);
		await first;
	});
	it.each(["owner", "draft"])(
		"does not submit after a pending preparation loses its %s",
		async (boundary) => {
			let approve!: (value: typeof response.quote) => void;
			api.createQuote.mockReturnValueOnce(
				new Promise((resolve) => {
					approve = resolve;
				}),
			);
			const generation = renderGeneration();
			void generation.prepareGeneration(submission);
			const pending = generation.createGeneration.mutateAsync(submission);
			await flush();
			if (boundary === "owner") renderGeneration({ ownerId: "owner-b" });
			else generation.beginNewAction();
			approve(response.quote);
			await expect(pending).resolves.toBeNull();
			expect(api.submitGeneration).not.toHaveBeenCalled();
		},
	);
	it("refreshes an expired unused preparation but never changes an uncertain submitted identity", async () => {
		vi.useFakeTimers();
		api.createQuote.mockResolvedValueOnce({
			...response.quote,
			expiresAt: new Date(Date.now() + 1_000).toISOString(),
		});
		const generation = renderGeneration();
		await generation.prepareGeneration(submission);
		const preparedKey = api.createQuote.mock.calls[0]![0].preparation.idempotencyKey;
		await vi.advanceTimersByTimeAsync(1_001);
		api.submitGeneration.mockRejectedValueOnce(new Error("lost response"));
		await expect(generation.createGeneration.mutateAsync(submission)).rejects.toThrow(
			"lost response",
		);
		const submitted = api.submitGeneration.mock.calls[0]![0];
		expect(submitted.idempotencyKey).not.toBe(preparedKey);
		await generation.prepareGeneration(submission);
		await generation.createGeneration.mutateAsync(submission);
		expect(api.createQuote).toHaveBeenCalledOnce();
		expect(api.submitGeneration.mock.calls[1]![0]).toEqual(submitted);
	});
	it("recovers a lost preparation response using the same identity on manual Generate", async () => {
		api.createQuote.mockRejectedValueOnce(new Error("lost response"));
		const generation = renderGeneration();
		await expect(generation.prepareGeneration(submission)).rejects.toThrow("lost response");
		await generation.createGeneration.mutateAsync(submission);
		expect(api.submitGeneration.mock.calls[0]![0].idempotencyKey).toBe(
			api.createQuote.mock.calls[0]![0].preparation.idempotencyKey,
		);
	});
	it.each(["expired", "draft", "owner"])(
		"surfaces an explicit prepared refusal without submitting or refreshing until %s changes",
		async (boundary) => {
			vi.useFakeTimers();
			const invalidate = vi.spyOn(hooks.client!, "invalidateQueries");
			const refusal = Object.assign(new Error("CONTENT_NOT_ALLOWED"), {
				data: { code: "CONTENT_NOT_ALLOWED", moderationReason: "restrictedContent" },
			});
			api.createQuote.mockRejectedValueOnce(refusal);
			let generation = renderGeneration();
			await expect(generation.prepareGeneration(submission)).rejects.toBe(refusal);
			await flush();
			for (let attempt = 0; attempt < 2; attempt++)
				await expect(generation.createGeneration.mutateAsync(submission)).rejects.toBe(refusal);
			expect(api.submitGeneration).not.toHaveBeenCalled();
			expect(invalidate).not.toHaveBeenCalled();
			if (boundary === "expired") await vi.advanceTimersByTimeAsync(15_001);
			if (boundary === "draft") generation.beginNewAction();
			if (boundary === "owner") generation = renderGeneration({ ownerId: "owner-b" });
			await expect(generation.createGeneration.mutateAsync(submission)).resolves.toEqual(result);
			expect(api.submitGeneration).toHaveBeenCalledOnce();
		},
	);
	it("keeps Generate blocked when in-flight moderation explicitly refuses the prompt", async () => {
		const invalidate = vi.spyOn(hooks.client!, "invalidateQueries");
		const refusal = Object.assign(new Error("CONTENT_NOT_ALLOWED"), {
			data: { code: "CONTENT_NOT_ALLOWED", moderationReason: "restrictedContent" },
		});
		const quote = Promise.withResolvers<typeof response.quote>();
		api.createQuote.mockReturnValueOnce(quote.promise);
		const generation = renderGeneration();
		const preparing = expect(generation.prepareGeneration(submission)).rejects.toBe(refusal);
		const pending = expect(generation.createGeneration.mutateAsync(submission)).rejects.toBe(
			refusal,
		);
		await flush();
		quote.reject(refusal);
		await Promise.all([preparing, pending]);
		expect(api.submitGeneration).not.toHaveBeenCalled();
		expect(invalidate).not.toHaveBeenCalled();
	});
	it.each(["SAFETY_CHECK_UNAVAILABLE", "CONTENT_REVIEW_REQUIRED", "CONTENT_NOT_ALLOWED"])(
		"allows manual submission after %s without an explicit moderation reason",
		async (code) => {
			api.createQuote.mockRejectedValueOnce(new Error(code));
			const generation = renderGeneration();
			await expect(generation.prepareGeneration(submission)).rejects.toThrow(code);
			await expect(generation.createGeneration.mutateAsync(submission)).resolves.toEqual(result);
			expect(api.submitGeneration).toHaveBeenCalledOnce();
		},
	);
	it.each(["previous-job", null])(
		"returns a warning for %s without refreshing, recording or changing the key",
		async (jobId) => {
			const invalidate = vi.spyOn(hooks.client!, "invalidateQueries");
			const warning = { confirmation: { jobId } };
			api.submitGeneration.mockResolvedValueOnce(warning);
			const generation = renderGeneration();
			await generation.prepareGeneration(submission);
			const key = api.createQuote.mock.calls[0]![0].preparation.idempotencyKey;
			await expect(generation.createGeneration.mutateAsync(submission)).resolves.toEqual(warning);
			expect(api.submitGeneration).toHaveBeenCalledExactlyOnceWith({
				...submission,
				idempotencyKey: key,
			});
			expect(invalidate).not.toHaveBeenCalled();
			expect(saasGrowthFunnel.generationConfirmed).not.toHaveBeenCalled();
			await expect(generation.createGeneration.mutateAsync(submission, true)).resolves.toEqual(
				result,
			);
			expect(api.submitGeneration).toHaveBeenLastCalledWith({
				...submission,
				idempotencyKey: key,
				confirmDuplicate: true,
			});
			expect(saasGrowthFunnel.generationConfirmed).toHaveBeenCalledOnce();
		},
	);
	it("does not display a delayed duplicate warning in a different account", async () => {
		const warning = Promise.withResolvers<{ confirmation: { jobId: string } }>();
		api.submitGeneration.mockReturnValueOnce(warning.promise);
		const pending = renderGeneration().createGeneration.mutateAsync(submission);
		await flush();
		renderGeneration({ ownerId: "owner-b" });
		warning.resolve({ confirmation: { jobId: "previous-job" } });
		await expect(pending).resolves.toBeNull();
	});
	it("preserves explicit pass funding and the same request after an uncertain response", async () => {
		api.submitGeneration.mockRejectedValueOnce(new Error("Network response lost"));
		const generation = renderGeneration();
		const passSubmission = { ...submission, fundingSource: "IMAGE_PASS" as const };
		await expect(generation.createGeneration.mutateAsync(passSubmission)).rejects.toThrow(
			"Network response lost",
		);
		await generation.createGeneration.mutateAsync(passSubmission);
		expect(api.submitGeneration).toHaveBeenCalledTimes(2);
		expect(api.submitGeneration.mock.calls[0]![0]).toMatchObject({ fundingSource: "IMAGE_PASS" });
		expect(api.submitGeneration.mock.calls[1]![0]).toEqual(api.submitGeneration.mock.calls[0]![0]);
	});
	it.each(["parameters", "owner"])(
		"does not send a submission invalidated before mutation execution by %s",
		async (boundary) => {
			const invalidate = vi.spyOn(hooks.client!, "invalidateQueries");
			const generation = renderGeneration();
			const pending = generation.createGeneration.mutateAsync(submission);
			if (boundary === "parameters") generation.beginNewAction();
			else renderGeneration({ ownerId: "owner-b" });
			await expect(pending).resolves.toBeNull();
			expect(api.submitGeneration).not.toHaveBeenCalled();
			expect(invalidate).not.toHaveBeenCalled();
		},
	);
	it.each(["legacy", "background"])(
		"measures paired 5s refresh delay with real TanStack lifecycle: %s",
		async (mode) => {
			vi.useFakeTimers();
			const queryFn = vi
				.fn()
				.mockResolvedValueOnce("initial")
				.mockImplementation(
					() => new Promise<string>((resolve) => setTimeout(() => resolve("fresh"), 5_000)),
				);
			const creditFn = vi
				.fn()
				.mockResolvedValueOnce("initial")
				.mockImplementation(
					() => new Promise<string>((resolve) => setTimeout(() => resolve("fresh"), 5_000)),
				);
			const history = new QueryObserver(hooks.client!, {
				queryKey: ["media-jobs", {}, "owner-a"],
				queryFn,
			});
			const credit = new QueryObserver(hooks.client!, {
				queryKey: ["media-credit-account", "owner-a"],
				queryFn: creditFn,
			});
			const stopHistory = history.subscribe(() => {});
			const stopCredit = credit.subscribe(() => {});
			await flush();
			const generation = renderGeneration();
			// Source baseline's awaited onSettled on the same real mutation implementation.
			if (mode === "legacy") {
				const observer = hooks.slots.findLast((slot) => slot.observer)?.observer;
				if (!observer) throw new Error("generation mutation missing");
				observer.setOptions({
					...observer.options,
					onSettled: () => refreshGenerationQueries(hooks.client!, "owner-a"),
				});
			}
			let displayedAt: number | null = null;
			const startedAt = Date.now();
			const pending = generation.createGeneration.mutateAsync(submission).then((value) => {
				displayedAt = Date.now() - startedAt;
				return value;
			});
			await flush();
			expect(history.getCurrentResult().isFetching).toBe(true);
			expect(credit.getCurrentResult().isFetching).toBe(true);
			expect(displayedAt).toBe(mode === "legacy" ? null : 0);
			await vi.advanceTimersByTimeAsync(5_000);
			await expect(pending).resolves.toEqual(result);
			expect(displayedAt).toBe(mode === "legacy" ? 5_000 : 0);
			expect(queryFn).toHaveBeenCalledTimes(2);
			expect(creditFn).toHaveBeenCalledTimes(2);
			stopHistory();
			stopCredit();
		},
	);
	it("keeps accepted submission successful when background invalidation itself rejects", async () => {
		vi.spyOn(hooks.client!, "invalidateQueries").mockRejectedValue(
			new Error("refresh unavailable"),
		);
		await expect(renderGeneration().createGeneration.mutateAsync(submission)).resolves.toEqual(
			result,
		);
		await flush();
		expect(hooks.client!.getMutationCache().getAll().at(-1)?.state.status).toBe("success");
	});
	it("keeps accepted submission successful when an active auxiliary query fails", async () => {
		const queryFn = vi
			.fn()
			.mockResolvedValueOnce("initial")
			.mockRejectedValue(new Error("offline"));
		const observer = new QueryObserver(hooks.client!, {
			queryKey: ["media-credit-account", "owner-a"],
			queryFn,
		});
		const stop = observer.subscribe(() => {});
		await flush();
		await expect(renderGeneration().createGeneration.mutateAsync(submission)).resolves.toEqual(
			result,
		);
		await flush();
		expect(observer.getCurrentResult().isError).toBe(true);
		stop();
	});
	it("discards an old owner response and its finally cannot clear the new owner's pending submission", async () => {
		const creditQuery = vi.fn().mockResolvedValue("owner-a credits");
		const activeCredit = new QueryObserver(hooks.client!, {
			queryKey: ["media-credit-account", "owner-a"],
			queryFn: creditQuery,
		});
		const stopCredit = activeCredit.subscribe(() => {});
		await flush();
		let resolveA!: (value: typeof response) => void;
		let resolveB!: (value: typeof response) => void;
		api.submitGeneration
			.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveA = resolve;
				}),
			)
			.mockReturnValueOnce(
				new Promise((resolve) => {
					resolveB = resolve;
				}),
			);
		const invalidate = vi.spyOn(hooks.client!, "invalidateQueries");
		const ownerA = renderGeneration({ ownerId: "owner-a" });
		const a = ownerA.createGeneration.mutateAsync(submission);
		await flush();
		const ownerB = renderGeneration({ ownerId: "owner-b" });
		const b = ownerB.createGeneration.mutateAsync(submission);
		await flush();
		resolveA(response);
		await expect(a).resolves.toBeNull();
		expect(invalidate).toHaveBeenCalledWith({
			queryKey: ["media-credit-account", "owner-a"],
			exact: true,
			refetchType: "none",
		});
		expect(invalidate).not.toHaveBeenCalledWith({ queryKey: ["media-jobs"] });
		expect(creditQuery).toHaveBeenCalledTimes(1);
		const duplicateB = ownerB.createGeneration.mutateAsync(submission);
		await flush();
		expect(api.submitGeneration).toHaveBeenCalledTimes(2);
		resolveB({ ...response, job: { ...response.job, id: "job-b" } });
		await expect(b).resolves.toMatchObject({ job: { id: "job-b" } });
		await expect(duplicateB).resolves.toMatchObject({ job: { id: "job-b" } });
		expect(invalidate).toHaveBeenCalledWith({
			queryKey: ["media-credit-account", "owner-b"],
			exact: true,
		});
		expect(api.submitGeneration.mock.calls[0]![0].idempotencyKey).not.toBe(
			api.submitGeneration.mock.calls[1]![0].idempotencyKey,
		);
		stopCredit();
	});
	it.each(["unmount", "a-b-a"])("does not revive an old response after %s", async (boundary) => {
		let resolve!: (value: typeof response) => void;
		api.submitGeneration.mockReturnValueOnce(
			new Promise((done) => {
				resolve = done;
			}),
		);
		const pending = renderGeneration().createGeneration.mutateAsync(submission);
		await flush();
		if (boundary === "unmount") unmount();
		else {
			renderGeneration({ ownerId: "owner-b" });
			renderGeneration();
		}
		resolve(response);
		await expect(pending).resolves.toBeNull();
	});
	it.each([true, false])(
		"keeps request-start attribution across navigation (had effect: %s)",
		async (hadEffect) => {
			const initialAttribution = {
				enabled: true,
				capturedAt: Date.now(),
				context: hadEffect
					? {
							effect_id: "effect-a",
							preset_id: "portrait",
							preset_version: 1,
							internal_source: "blog",
							entry_path: "/blog/photo-idea-a",
						}
					: null,
			};
			analytics.capture.mockReturnValue(initialAttribution);
			let resolve!: (value: typeof response) => void;
			api.submitGeneration.mockReturnValueOnce(
				new Promise((done) => {
					resolve = done;
				}),
			);
			const generation = renderGeneration();
			const pending = generation.createGeneration.mutateAsync(submission);
			await flush();
			analytics.capture.mockReturnValue({
				enabled: true,
				capturedAt: Date.now(),
				context: {
					...initialAttribution.context,
					effect_id: "effect-b",
					entry_path: "/blog/photo-idea-b",
				},
			});
			resolve(response);
			await pending;
			expect(analytics.capture).toHaveBeenCalledTimes(1);
			expect(saasGrowthFunnel.quoteCreated).toHaveBeenCalledWith(
				"quote-1",
				submission.productKey,
				5,
				initialAttribution,
			);
			expect(saasGrowthFunnel.generationConfirmed).toHaveBeenCalledWith(
				"quote-1",
				submission.productKey,
				"job-1",
				initialAttribution,
			);
			expect(analytics.capture.mock.invocationCallOrder[0]).toBeLessThan(
				api.submitGeneration.mock.invocationCallOrder[0]!,
			);
		},
	);

	it("keeps one attribution snapshot for the same uncertain submission key", async () => {
		const firstAttribution = { enabled: true, context: null, capturedAt: Date.now() };
		analytics.capture.mockReturnValue(firstAttribution);
		api.submitGeneration.mockRejectedValueOnce(new Error("Network response lost"));
		const generation = renderGeneration();
		await expect(generation.createGeneration.mutateAsync(submission)).rejects.toThrow(
			"Network response lost",
		);
		analytics.capture.mockReturnValue({ enabled: false, context: null, capturedAt: Date.now() });
		await generation.createGeneration.mutateAsync(submission);
		expect(analytics.capture).toHaveBeenCalledTimes(1);
		expect(saasGrowthFunnel.generationConfirmed).toHaveBeenLastCalledWith(
			"quote-1",
			submission.productKey,
			"job-1",
			firstAttribution,
		);
		generation.beginNewAction();
		await generation.createGeneration.mutateAsync(submission);
		expect(analytics.capture).toHaveBeenCalledTimes(2);
	});
	it("submits the displayed price and frozen inputs in one request", async () => {
		await expect(renderGeneration().createGeneration.mutateAsync(submission)).resolves.toEqual(
			result,
		);
		expect(api.submitGeneration).toHaveBeenCalledWith({
			...submission,
			idempotencyKey: expect.any(String),
		});
		expect(api.createQuote).not.toHaveBeenCalled();
		expect(api.createGeneration).not.toHaveBeenCalled();
	});
	it.each(["CONTENT_REVIEW_REQUIRED", "PRICE_CHANGED"])(
		"returns %s without another automatic submission",
		async (error) => {
			api.submitGeneration.mockRejectedValueOnce(new Error(error));
			await expect(renderGeneration().createGeneration.mutateAsync(submission)).rejects.toThrow(
				error,
			);
			expect(api.submitGeneration).toHaveBeenCalledTimes(1);
		},
	);
	it("keeps an old response from replacing the current selection", async () => {
		let resolve!: (value: typeof response) => void;
		api.submitGeneration.mockReturnValueOnce(
			new Promise((done) => {
				resolve = done;
			}),
		);
		const generation = renderGeneration();
		const pending = generation.createGeneration.mutateAsync(submission);
		await flush();
		generation.beginNewAction();
		resolve(response);
		await expect(pending).resolves.toBeNull();
	});
	it("retries an uncertain admission using the identical request and key", async () => {
		api.submitGeneration.mockRejectedValueOnce(new Error("Network response lost"));
		const invalidate = vi.spyOn(hooks.client!, "invalidateQueries");
		const generation = renderGeneration();
		const request = { ...submission, fundingSource: "CREDITS" as const };
		await expect(generation.createGeneration.mutateAsync(request)).rejects.toThrow(
			"Network response lost",
		);
		expect(invalidate).toHaveBeenCalledTimes(3);
		expect(invalidate).toHaveBeenCalledWith({
			queryKey: ["media-image-pass-balance", "owner-a"],
			exact: true,
		});
		await generation.createGeneration.mutateAsync(request);
		expect(api.submitGeneration.mock.calls[0]).toEqual(api.submitGeneration.mock.calls[1]);
	});
	it.each(["CREDITS", "IMAGE_PASS"] as const)(
		"refreshes balances using confirmed %s funding",
		async (fundingSource) => {
			const invalidate = vi.spyOn(hooks.client!, "invalidateQueries");
			api.submitGeneration.mockResolvedValueOnce({
				...response,
				job: { ...result.job, fundingSource },
			});
			await renderGeneration().createGeneration.mutateAsync({ ...submission, fundingSource });
			expect(invalidate).toHaveBeenCalledWith({ queryKey: ["media-jobs", {}, "owner-a"] });
			expect(invalidate).toHaveBeenCalledWith({
				queryKey: ["media-credit-account", "owner-a"],
				exact: true,
			});
			expect(invalidate).toHaveBeenCalledTimes(fundingSource === "CREDITS" ? 2 : 3);
		},
	);
	it.each([
		"RATE_LIMITED",
		"MODEL_DISABLED",
		"QUOTE_EXPIRED",
		"PRICE_CHANGED",
		"TEXT_LANGUAGE_UNSUPPORTED",
		"CONTENT_REVIEW_REQUIRED",
	])("does not reload history or balances after a confirmed %s refusal", async (code) => {
		const invalidate = vi.spyOn(hooks.client!, "invalidateQueries");
		const error = Object.assign(new Error(code), { code: "BAD_REQUEST", data: { code } });
		api.submitGeneration.mockRejectedValueOnce(error);
		await expect(renderGeneration().createGeneration.mutateAsync(submission)).rejects.toBe(error);
		expect(invalidate).not.toHaveBeenCalled();
	});
	it.each(["owner", "change", "expired"])(
		"keeps a direct content refusal for the same action until %s",
		async (boundary) => {
			vi.useFakeTimers();
			const invalidate = vi.spyOn(hooks.client!, "invalidateQueries");
			const refusal = Object.assign(new Error("CONTENT_NOT_ALLOWED"), {
				code: "BAD_REQUEST",
				data: { code: "CONTENT_NOT_ALLOWED", moderationReason: "restrictedContent" },
			});
			api.submitGeneration.mockRejectedValueOnce(refusal);
			let generation = renderGeneration();
			await expect(generation.createGeneration.mutateAsync(submission)).rejects.toBe(refusal);
			await expect(generation.createGeneration.mutateAsync(submission)).rejects.toBe(refusal);
			expect(api.submitGeneration).toHaveBeenCalledOnce();
			expect(invalidate).not.toHaveBeenCalled();
			if (boundary === "expired") await vi.advanceTimersByTimeAsync(15_001);
			if (boundary === "change") generation.beginNewAction();
			if (boundary === "owner") generation = renderGeneration({ ownerId: "owner-b" });
			await expect(generation.createGeneration.mutateAsync(submission)).resolves.toEqual(result);
			expect(api.submitGeneration).toHaveBeenCalledTimes(2);
		},
	);
	it("keeps the original request and refreshes after an uncertain submission even when a retry is throttled", async () => {
		const invalidate = vi.spyOn(hooks.client!, "invalidateQueries");
		const generation = renderGeneration();
		api.submitGeneration.mockRejectedValueOnce(new Error("lost response")).mockRejectedValueOnce(
			Object.assign(new Error("RATE_LIMITED"), {
				code: "BAD_REQUEST",
				data: { code: "RATE_LIMITED" },
			}),
		);
		await expect(generation.createGeneration.mutateAsync(submission)).rejects.toThrow(
			"lost response",
		);
		await expect(generation.createGeneration.mutateAsync(submission)).rejects.toThrow(
			"RATE_LIMITED",
		);
		expect(invalidate).toHaveBeenCalledTimes(6);
		await expect(generation.createGeneration.mutateAsync(submission)).resolves.toEqual(result);
		expect(
			new Set(api.submitGeneration.mock.calls.map(([request]) => request.idempotencyKey)).size,
		).toBe(1);
	});
	it.each([
		new Error("QUOTE_EXPIRED"),
		new Error("connection lost after QUOTE_EXPIRED query"),
		Object.assign(new Error("QUOTE_EXPIRED"), {
			code: "CONFLICT",
			data: { code: "MEDIA_REQUEST_CONFLICT" },
		}),
	])("keeps the original key after an unconfirmed error (%s)", async (error) => {
		api.submitGeneration.mockRejectedValueOnce(error);
		const generation = renderGeneration();
		await expect(generation.createGeneration.mutateAsync(submission)).rejects.toBe(error);
		await generation.createGeneration.mutateAsync(submission);
		expect(api.submitGeneration.mock.calls[0]![0].idempotencyKey).toBe(
			api.submitGeneration.mock.calls[1]![0].idempotencyKey,
		);
	});
	it("starts a fresh quote only on the next manual retry after an unused quote expires", async () => {
		api.submitGeneration.mockRejectedValueOnce(
			Object.assign(new Error("QUOTE_EXPIRED"), {
				code: "BAD_REQUEST",
				data: { code: "QUOTE_EXPIRED" },
			}),
		);
		const generation = renderGeneration();
		await expect(generation.createGeneration.mutateAsync(submission)).rejects.toThrow(
			"QUOTE_EXPIRED",
		);
		expect(api.submitGeneration).toHaveBeenCalledTimes(1);
		await generation.createGeneration.mutateAsync(submission);
		expect(api.submitGeneration.mock.calls[0]![0].idempotencyKey).not.toBe(
			api.submitGeneration.mock.calls[1]![0].idempotencyKey,
		);
	});
	it("shares an in-flight submission and its refreshes across duplicate clicks", async () => {
		const invalidate = vi.spyOn(hooks.client!, "invalidateQueries");
		const generation = renderGeneration();
		await Promise.all([
			generation.createGeneration.mutateAsync(submission),
			generation.createGeneration.mutateAsync(submission),
		]);
		expect(api.submitGeneration).toHaveBeenCalledTimes(1);
		expect(invalidate).toHaveBeenCalledTimes(3);
	});
	it("starts a new operation only after an explicit input/action change", async () => {
		const generation = renderGeneration();
		await generation.createGeneration.mutateAsync(submission);
		generation.beginNewAction();
		await generation.createGeneration.mutateAsync(submission);
		expect(api.submitGeneration.mock.calls[0]![0].idempotencyKey).not.toBe(
			api.submitGeneration.mock.calls[1]![0].idempotencyKey,
		);
	});
});
