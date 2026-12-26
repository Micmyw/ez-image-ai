import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hookRuntime = vi.hoisted(() => {
	type EffectSlot = {
		initialized: boolean;
		deps: readonly unknown[] | undefined;
		cleanup?: () => void;
	};
	type MemoSlot = {
		initialized: boolean;
		deps: readonly unknown[] | undefined;
		value: unknown;
	};
	const runtime = {
		stateCursor: 0,
		refCursor: 0,
		effectCursor: 0,
		memoCursor: 0,
		states: [] as unknown[],
		stateInitialized: [] as boolean[],
		refs: [] as Array<{ current: unknown }>,
		effects: [] as EffectSlot[],
		memos: [] as MemoSlot[],
		pendingEffects: [] as Array<{ index: number; callback: () => void | (() => void) }>,
		beginRender() {
			this.stateCursor = 0;
			this.refCursor = 0;
			this.effectCursor = 0;
			this.memoCursor = 0;
			this.pendingEffects = [];
		},
		useState<T>(initial: T | (() => T)) {
			const index = this.stateCursor++;
			if (!this.stateInitialized[index]) {
				this.states[index] = typeof initial === "function" ? (initial as () => T)() : initial;
				this.stateInitialized[index] = true;
			}
			const setState = (next: T | ((current: T) => T)) => {
				const current = this.states[index] as T;
				this.states[index] =
					typeof next === "function" ? (next as (current: T) => T)(current) : next;
			};
			return [this.states[index] as T, setState] as const;
		},
		useRef<T>(initial: T) {
			const index = this.refCursor++;
			this.refs[index] ??= { current: initial };
			return this.refs[index] as { current: T };
		},
		useEffect(callback: () => void | (() => void), deps?: readonly unknown[]) {
			const index = this.effectCursor++;
			const slot = this.effects[index] ?? { initialized: false, deps: undefined };
			this.effects[index] = slot;
			if (!slot.initialized || dependenciesChanged(slot.deps, deps)) {
				slot.initialized = true;
				slot.deps = deps;
				this.pendingEffects.push({ index, callback });
			}
		},
		useMemo<T>(factory: () => T, deps: readonly unknown[]) {
			const index = this.memoCursor++;
			const slot = this.memos[index] ?? {
				initialized: false,
				deps: undefined,
				value: undefined,
			};
			this.memos[index] = slot;
			if (!slot.initialized || dependenciesChanged(slot.deps, deps)) {
				slot.initialized = true;
				slot.deps = deps;
				slot.value = factory();
			}
			return slot.value as T;
		},
		flushEffects() {
			for (const pending of this.pendingEffects) {
				const slot = this.effects[pending.index]!;
				slot.cleanup?.();
				const cleanup = pending.callback();
				slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
			}
			this.pendingEffects = [];
		},
		unmount({ forgetDependencies = false } = {}) {
			for (const slot of this.effects) {
				slot.cleanup?.();
				slot.cleanup = undefined;
				if (forgetDependencies) slot.initialized = false;
			}
		},
		reset() {
			this.unmount();
			this.stateCursor = 0;
			this.refCursor = 0;
			this.effectCursor = 0;
			this.memoCursor = 0;
			this.states = [];
			this.stateInitialized = [];
			this.refs = [];
			this.effects = [];
			this.memos = [];
			this.pendingEffects = [];
		},
	};
	return runtime;

	function dependenciesChanged(
		previous: readonly unknown[] | undefined,
		next: readonly unknown[] | undefined,
	) {
		if (!previous || !next || previous.length !== next.length) return true;
		return next.some((value, index) => !Object.is(value, previous[index]));
	}
});

const api = vi.hoisted(() => ({
	beginGuestLinkIntent: vi.fn(),
	completeGuestLinkIntent: vi.fn(),
	getGuestAssetAccessUrl: vi.fn(),
	getGuestEligibility: vi.fn(),
	getGuestJob: vi.fn(),
	submitGuestGeneration: vi.fn(),
}));
const device = vi.hoisted(() => ({ getGuestDeviceId: vi.fn(() => Promise.resolve("device-1")) }));
const analytics = vi.hoisted(() => ({
	capture: vi.fn(),
	guestAdmitted: vi.fn(),
	downloaded: vi.fn(),
}));
vi.mock("@repo/utils", async (importOriginal) => ({
	...(await importOriginal<typeof import("@repo/utils")>()),
	captureBrowserGrowthAnalyticsAttribution: analytics.capture,
}));
vi.mock("@shared/lib/growth-analytics", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@shared/lib/growth-analytics")>();
	return {
		...actual,
		saasGrowthFunnel: {
			...actual.saasGrowthFunnel,
			guestGenerationAdmitted: analytics.guestAdmitted,
			guestWatermarkedDownloaded: analytics.downloaded,
		},
	};
});

vi.mock("react", async (importOriginal) => {
	const actual = await importOriginal<typeof import("react")>();
	return {
		...actual,
		useCallback: <T extends (...args: never[]) => unknown>(callback: T, deps: readonly unknown[]) =>
			hookRuntime.useMemo(() => callback, deps),
		useEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) =>
			hookRuntime.useEffect(callback, deps),
		useMemo: <T>(factory: () => T, deps: readonly unknown[]) => hookRuntime.useMemo(factory, deps),
		useRef: <T>(initial: T) => hookRuntime.useRef(initial),
		useState: <T>(initial: T | (() => T)) => hookRuntime.useState(initial),
	};
});
vi.mock("@shared/lib/orpc-client", () => ({ orpcClient: { media: api } }));
vi.mock("../lib/guest-device", () => device);

import * as journey from "@shared/lib/generation-journey";

import { useGuestTrial, type GuestToolPreset, type InlineGuestDraft } from "./use-guest-trial";

const locationAssign = vi.fn();
let visibilityState: DocumentVisibilityState = "visible";

describe("useGuestTrial", () => {
	it("uses the selected preset for a restored photo and keeps that request on an uncertain retry", async () => {
		api.getGuestEligibility.mockResolvedValue(eligibleDraft());
		api.submitGuestGeneration
			.mockRejectedValueOnce(new Error("network timeout"))
			.mockResolvedValueOnce(waitingSnapshot());
		const camera = { prompt: "Camera collectible", aspectRatio: "1:1" } as const;
		const guitar = { prompt: "Guitar collectible", aspectRatio: "1:1" } as const;
		let trial = await settleAndRender(false, "/photo-to-figurine?look=camera", { preset: camera });
		trial.setPrompt("Unrelated text");
		trial = renderHook(false, "/photo-to-figurine?look=guitar", { preset: guitar });
		expect(trial.prompt).toBe(guitar.prompt);
		await trial.actions.submit("first-token");
		trial = renderHook(false, "/photo-to-figurine?look=camera", { preset: camera });
		await trial.actions.submit("second-token");
		const [first, second] = api.submitGuestGeneration.mock.calls;
		expect(first![0]).toMatchObject({
			prompt: guitar.prompt,
			sourceAssetId: "source-1",
			aspectRatio: "1:1",
		});
		expect(second![0]).toMatchObject({
			prompt: guitar.prompt,
			idempotencyKey: first![0].idempotencyKey,
		});
	});
	it("keeps an ineligible figurine draft available for sign-in and never admits a guest edit", async () => {
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			eligible: false,
			reason: "REGION_EXCLUDED",
		});
		const path = "/photo-to-figurine?lang=fr&look=postcard";
		const trial = await settleAndRender(false, path, {
			preset: { prompt: "Postcard collectible", aspectRatio: "1:1" },
		});
		expect(trial.canSubmit).toBe(false);
		await trial.actions.submit("token");
		expect(api.submitGuestGeneration).not.toHaveBeenCalled();
		api.beginGuestLinkIntent.mockResolvedValue({});
		await trial.actions.beginLink("login");
		const login = new URL(locationAssign.mock.calls.at(-1)![0], "https://local.test");
		const transfer = new URL(login.searchParams.get("redirectTo")!, login.origin);
		expect(transfer.pathname).toBe("/try");
		expect(transfer.searchParams.get("returnTo")).toBe(path);
	});
	it("submits a reviewed homepage draft on the first render with the original click identity", async () => {
		const inlineDraft = { ...eligibleDraft().claimedDraft, capabilityVersion: "guest-v12" };
		api.submitGuestGeneration.mockResolvedValueOnce(waitingSnapshot());
		const trial = renderHook(false, undefined, { inlineDraft });
		expect(trial.canSubmit).toBe(true);
		expect(trial.prompt).toBe(inlineDraft.prompt);
		expect(api.getGuestEligibility).not.toHaveBeenCalled();
		await trial.actions.submit("fresh-token", { actionRef: "homepage-action", startedAt: 123 });
		expect(api.submitGuestGeneration).toHaveBeenCalledWith(
			expect.objectContaining({
				journey: { actionRef: "homepage-action" },
				sourceAssetId: inlineDraft.sourceAssetId,
				capabilityVersion: inlineDraft.capabilityVersion,
				prompt: inlineDraft.prompt,
			}),
		);
	});
	it("observes the actual guest RPC boundary only once the device is ready, preserving the click", async () => {
		const inlineDraft = { ...eligibleDraft().claimedDraft, capabilityVersion: "guest-v12" };
		const actionRef = "10000000-0000-4000-8000-000000000039";
		const track = vi.spyOn(journey, "trackGenerationJourney").mockResolvedValue("sent");
		const pendingDevice = deferred<string>();
		device.getGuestDeviceId.mockReturnValueOnce(pendingDevice.promise);
		api.submitGuestGeneration.mockResolvedValueOnce(waitingSnapshot());
		try {
			const trial = renderHook(false, undefined, { inlineDraft });
			const sending = trial.actions.submit("fresh-proof", { actionRef, startedAt: 123 });
			expect(track).not.toHaveBeenCalled();
			expect(api.submitGuestGeneration).not.toHaveBeenCalled();
			pendingDevice.resolve("device-test");
			await sending;
			expect(track).toHaveBeenCalledExactlyOnceWith({
				stage: "guest_generation_rpc_started",
				actionRef,
				publicModel: inlineDraft.productKey,
			});
			expect(api.submitGuestGeneration).toHaveBeenCalledOnce();
			expect(api.submitGuestGeneration.mock.calls[0]![0]).toMatchObject({
				journey: { actionRef },
				deviceId: "device-test",
				turnstileToken: "fresh-proof",
			});
			expect(track.mock.invocationCallOrder[0]).toBeLessThan(
				api.submitGuestGeneration.mock.invocationCallOrder[0],
			);
		} finally {
			track.mockRestore();
		}
	});
	it("does not observe a guest RPC when the generation proof is missing", async () => {
		const inlineDraft = { ...eligibleDraft().claimedDraft, capabilityVersion: "guest-v12" };
		const track = vi.spyOn(journey, "trackGenerationJourney").mockResolvedValue("sent");
		try {
			const trial = renderHook(false, undefined, { inlineDraft });
			await trial.actions.submit("", {
				actionRef: "10000000-0000-4000-8000-00000000003a",
				startedAt: 123,
			});
			expect(track).not.toHaveBeenCalled();
			expect(api.submitGuestGeneration).not.toHaveBeenCalled();
		} finally {
			track.mockRestore();
		}
	});
	it("admits only one request for repeated clicks while the first submission is pending", async () => {
		api.getGuestEligibility.mockResolvedValue(eligibleDraft());
		renderHook();
		const trial = await settleAndRender();
		const admission = deferred<ReturnType<typeof waitingSnapshot>>();
		api.submitGuestGeneration.mockReturnValueOnce(admission.promise);
		const first = trial.actions.submit("first-token");
		const second = trial.actions.submit("second-token");
		for (let index = 0; index < 8; index++) await Promise.resolve();
		expect(api.submitGuestGeneration).toHaveBeenCalledTimes(1);
		admission.resolve(waitingSnapshot());
		await Promise.all([first, second]);
	});
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-08-28T00:00:00.000Z"));
		hookRuntime.reset();
		vi.clearAllMocks();
		analytics.capture
			.mockReset()
			.mockReturnValue({ enabled: false, context: null, capturedAt: Date.now() });
		analytics.guestAdmitted.mockResolvedValue("blocked");
		visibilityState = "visible";
		vi.stubGlobal("window", {
			setTimeout: (callback: () => void, delay?: number) => setTimeout(callback, delay),
			clearTimeout: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
			location: { assign: locationAssign, href: "https://app.test/create" },
		});
		const visibility = new EventTarget();
		vi.stubGlobal("document", {
			addEventListener: visibility.addEventListener.bind(visibility),
			removeEventListener: visibility.removeEventListener.bind(visibility),
			dispatchEvent: visibility.dispatchEvent.bind(visibility),
			get visibilityState() {
				return visibilityState;
			},
			getElementById: vi.fn(() => null),
		});
	});

	afterEach(() => {
		hookRuntime.reset();
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("reuses the in-flight anonymous eligibility request across a Strict Mode effect remount", async () => {
		const eligibility = deferred<ReturnType<typeof eligibleDraft>>();
		api.getGuestEligibility.mockReturnValue(eligibility.promise);

		renderHook();
		hookRuntime.unmount({ forgetDependencies: true });
		renderHook();
		await Promise.resolve();
		expect(api.getGuestEligibility).toHaveBeenCalledTimes(1);

		eligibility.resolve(eligibleDraft());
		const trial = await settleAndRender();
		expect(trial.draft).toEqual({
			sourceAssetId: "source-1",
			prompt: "Keep the subject",
			productKey: "image-nano-banana-2-lite" as const,
			skuKey: "nano-banana-2-lite-1k",
			aspectRatio: "auto",
		});
		expect(trial.prompt).toBe("Keep the subject");
	});

	it("uses one result route after either a guest claim or registered link", async () => {
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			claimedDraft: null,
			job: waitingSnapshot(),
		});
		let trial = renderHook();
		trial = await settleAndRender();
		expect(trial.view.state).toBe("waiting");
		expect(api.getGuestJob).not.toHaveBeenCalled();

		hookRuntime.reset();
		vi.clearAllMocks();
		api.completeGuestLinkIntent.mockResolvedValue({
			mode: "RESULT",
			job: readySnapshot({ jobId: "linked-job-1", previewUrl: "https://private.test/registered" }),
			returnPath: "/try",
			expiresAt: "2026-08-28T00:10:00.000Z",
		});
		trial = renderHook(true);
		trial = await settleAndRender(true);
		expect(trial.view.state).toBe("ready");
		expect(api.completeGuestLinkIntent).toHaveBeenCalledWith({});
		expect(trial.view.jobId).toBe("linked-job-1");
		expect(api.getGuestJob).not.toHaveBeenCalled();
		expect(trial.resultUrl).toBe("https://private.test/registered");
		expect(api.getGuestAssetAccessUrl).not.toHaveBeenCalled();
		expect(api.getGuestEligibility).not.toHaveBeenCalled();
	});

	it.each([
		[undefined, "/create"],
		["/blog/1980s-ai-photo?preset=studio-portrait", "/blog/1980s-ai-photo?preset=studio-portrait"],
		["/effects/1980s-ai-photo?preset=studio-portrait", "/create"],
		["/effects/1980s-ai-photo?preset=studio-portrait&prompt=private", "/create"],
		["/blog/1980s-ai-photo?preset=studio-portrait&prompt=private", "/create"],
		["/blog/unregistered-photo-idea?preset=studio-portrait", "/create"],
		["https://evil.test/effects/portrait?preset=studio-portrait", "/create"],
		["https://evil.test/blog/1980s-ai-photo?preset=studio-portrait", "/create"],
	])(
		"returns a linked draft to its validated editor without submitting: %s",
		async (returnPath, expected) => {
			api.completeGuestLinkIntent.mockResolvedValue({
				mode: "DRAFT",
				draftId: "draft-1",
				returnPath: "/try",
			});
			renderHook(true, returnPath);
			await settleAndRender(true, returnPath);
			expect(locationAssign).toHaveBeenCalledWith(expected);
			expect(api.submitGuestGeneration).not.toHaveBeenCalled();
			expect(api.getGuestJob).not.toHaveBeenCalled();
		},
	);

	it("preserves the completed result when a lifetime trial is already used", async () => {
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			eligible: false,
			job: readySnapshot({ jobId: "guest-first-job" }),
			trialAllowance: { limit: 1, remaining: 0, resetsAt: null },
		});
		renderHook();
		const trial = await settleAndRender();
		expect(trial.canSubmit).toBe(false);
		expect(trial.view.jobId).toBe("guest-first-job");
		expect(api.getGuestJob).not.toHaveBeenCalled();
	});

	it("uses an opaque guest hint for one fresh authorized read, even during an older poll", async () => {
		const sockets: Socket[] = [];
		class Socket {
			send = vi.fn();
			close = vi.fn();
			onmessage?: (event: { data: string }) => void;
			constructor(readonly url: string) {
				sockets.push(this);
			}
			message(message: object) {
				this.onmessage?.({ data: JSON.stringify({ jobId: "guest-job-1", ...message }) });
			}
		}
		vi.stubGlobal("WebSocket", Socket);
		const waiting = { ...waitingSnapshot(), eventsEnabled: true };
		const slow = deferred<typeof waiting>();
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			claimedDraft: null,
			job: waiting,
		});
		api.getGuestJob.mockReturnValueOnce(slow.promise).mockResolvedValue(readySnapshot());
		await settleAndRender();
		expect(sockets).toHaveLength(1);
		const socket = sockets[0]!;
		expect(socket.url).toBe(
			"wss://app.test/api/media/jobs/guest-job-1/events?audience=guest&protocol=2",
		);
		const ticket = {
			protocol: 2,
			expiresAt: Date.now() + 60_000,
			expiresInMs: 60_000,
			latest: null,
		};
		socket.message({ type: "ready", ...ticket });
		expect(socket.send).not.toHaveBeenCalled();
		const hint = { type: "job-updated", eventId: "mju_" + "a".repeat(64), previewUrl: "untrusted" };
		socket.message({ ...hint, jobId: "someone-else" });
		await vi.advanceTimersByTimeAsync(2_499);
		expect(api.getGuestJob).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		socket.message(hint);
		socket.message(hint);
		await settleAndRender();
		expect(api.getGuestJob).toHaveBeenCalledTimes(1);
		slow.resolve(waiting);
		await vi.advanceTimersByTimeAsync(0);
		const trial = await settleAndRender();
		expect(api.getGuestJob).toHaveBeenCalledTimes(2);
		expect(trial.view.state).toBe("ready");
		expect(socket.close).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(10_000);
		expect(socket.send).not.toHaveBeenCalled();
		expect(api.getGuestJob).toHaveBeenCalledTimes(2);
		expect(sockets).toHaveLength(1);
	});

	it("polls only while visible and nonterminal, then clears polling on unmount", async () => {
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			claimedDraft: null,
			job: waitingSnapshot(),
		});
		api.getGuestJob.mockResolvedValue(waitingSnapshot());
		renderHook();
		await settleAndRender();

		await vi.advanceTimersByTimeAsync(2_500);
		await settleAndRender();
		expect(api.getGuestJob).toHaveBeenCalledTimes(1);
		visibilityState = "hidden";
		document.dispatchEvent(new Event("visibilitychange"));
		await vi.advanceTimersByTimeAsync(2_500);
		expect(api.getGuestJob).toHaveBeenCalledTimes(1);

		hookRuntime.unmount();
		visibilityState = "visible";
		document.dispatchEvent(new Event("visibilitychange"));
		await vi.advanceTimersByTimeAsync(5_000);
		expect(api.getGuestJob).toHaveBeenCalledTimes(1);
	});

	it("reads once on overdue foreground, never overlaps or restarts a terminal read", async () => {
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			claimedDraft: null,
			job: waitingSnapshot(),
		});
		const slow = deferred<ReturnType<typeof readySnapshot>>();
		api.getGuestJob.mockReturnValueOnce(slow.promise);
		await settleAndRender();
		function visible(state: DocumentVisibilityState) {
			visibilityState = state;
			document.dispatchEvent(new Event("visibilitychange"));
		}
		visible("hidden");
		await vi.advanceTimersByTimeAsync(100);
		visible("visible");
		await vi.advanceTimersByTimeAsync(1_000);
		expect(api.getGuestJob).not.toHaveBeenCalled();
		visible("hidden");
		await vi.advanceTimersByTimeAsync(10_000);
		expect(api.getGuestJob).not.toHaveBeenCalled();
		visible("visible");
		await vi.advanceTimersByTimeAsync(0);
		expect(api.getGuestJob).toHaveBeenCalledTimes(1);
		visible("hidden");
		visible("visible");
		await vi.advanceTimersByTimeAsync(5_000);
		expect(api.getGuestJob).toHaveBeenCalledTimes(1);
		slow.resolve(readySnapshot());
		expect((await settleAndRender()).view.state).toBe("ready");
		visible("hidden");
		visible("visible");
		await vi.advanceTimersByTimeAsync(10_000);
		expect(api.getGuestJob).toHaveBeenCalledTimes(1);
	});

	it("advances a waiting estimate to delayed without another poll", async () => {
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			claimedDraft: null,
			job: waitingSnapshot({ estimateExpiresAt: "2026-08-28T00:00:01.000Z" }),
		});
		renderHook();
		let trial = await settleAndRender();
		expect(trial.view.state).toBe("waiting");

		await vi.advanceTimersByTimeAsync(1_025);
		trial = renderHook();
		expect(trial.view.state).toBe("delayed");
		expect(api.getGuestJob).not.toHaveBeenCalled();
	});

	it("reuses only the public selection from the same guest job", async () => {
		const selection = {
			productKey: "image-gpt-image-2",
			skuKey: "gpt-image-2-1k",
			aspectRatio: "1:1",
		};
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			claimedDraft: null,
			job: {
				...waitingSnapshot({ linkReady: true }),
				versionSelection: selection,
				toolPrompt: "preset",
			},
		});
		api.getGuestJob.mockResolvedValueOnce(readySnapshot({ linkReady: false, previewUrl: null }));
		await settleAndRender();
		await vi.advanceTimersByTimeAsync(2_500);
		const trial = await settleAndRender();
		expect(api.getGuestJob).toHaveBeenCalledOnce();
		expect(api.getGuestJob.mock.calls[0]?.[0]).toEqual({ jobId: "guest-job-1", knownInput: true });
		expect(trial.resultSelection).toEqual(selection);
		expect(trial.resultPrompt).toBe("preset");
		expect(trial.view).toMatchObject({ state: "ready", linkReady: false });
		expect(trial.resultUrl).toBeNull();
	});

	it.each(["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"])("stops polling after %s", async (code) => {
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			claimedDraft: null,
			job: { ...waitingSnapshot(), toolPrompt: "preset" },
		});
		api.getGuestJob.mockRejectedValueOnce({ code });
		await settleAndRender();
		await vi.advanceTimersByTimeAsync(2_500);
		const trial = await settleAndRender();
		expect(trial.errorKey).toBe("eligibility");
		expect(trial.view.jobId).toBeUndefined();
		expect(trial.resultPrompt).toBeUndefined();
		expect(trial.canSubmit).toBe(false);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(api.getGuestJob).toHaveBeenCalledTimes(1);
	});

	it("keeps only one slow poll across the estimate deadline and resumes after a failure", async () => {
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			claimedDraft: null,
			job: waitingSnapshot({ estimateExpiresAt: "2026-08-28T00:00:03.000Z" }),
		});
		const slow = deferred<ReturnType<typeof waitingSnapshot>>();
		api.getGuestJob
			.mockReturnValueOnce(slow.promise)
			.mockResolvedValue(waitingSnapshot({ stage: "EDITING" }));
		await settleAndRender();
		await vi.advanceTimersByTimeAsync(3_100);
		expect(renderHook().view.state).toBe("delayed");
		await vi.advanceTimersByTimeAsync(4_500);
		expect(api.getGuestJob).toHaveBeenCalledTimes(1);
		slow.reject(new Error("offline"));
		expect((await settleAndRender()).errorKey).toBe("eligibility");
		await vi.advanceTimersByTimeAsync(2_500);
		expect(api.getGuestJob).toHaveBeenCalledTimes(2);
		const recovered = renderHook();
		expect(recovered.view.state).toBe("editing");
		expect(recovered.errorKey).toBeUndefined();
	});

	it("discards a late anonymous poll after the registered result is ready", async () => {
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			claimedDraft: null,
			job: waitingSnapshot(),
		});
		const slow = deferred<ReturnType<typeof waitingSnapshot>>();
		api.getGuestJob.mockReturnValueOnce(slow.promise);
		await settleAndRender();
		await vi.advanceTimersByTimeAsync(2_500);
		api.completeGuestLinkIntent.mockResolvedValue({ mode: "RESULT", job: readySnapshot() });
		api.getGuestAssetAccessUrl.mockResolvedValue({ url: "https://private.test/registered" });
		expect((await settleAndRender(true)).view.state).toBe("ready");
		expect(api.getGuestJob.mock.calls[0]![1].signal.aborted).toBe(true);
		slow.resolve(waitingSnapshot());
		expect((await settleAndRender(true)).view.state).toBe("ready");
		await vi.advanceTimersByTimeAsync(5_000);
		expect(api.getGuestJob).toHaveBeenCalledTimes(1);
	});

	it("expires a terminal ready result on its server deadline", async () => {
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			claimedDraft: null,
			job: readySnapshot({ resultExpiresAt: "2026-08-28T00:00:01.000Z" }),
		});
		api.getGuestAssetAccessUrl.mockResolvedValue({ url: "https://private.test/inline" });
		renderHook();
		let trial = await settleAndRender();
		expect(trial.view.state).toBe("ready");

		await vi.advanceTimersByTimeAsync(1_025);
		trial = renderHook();
		expect(trial.view.state).toBe("expired");
	});

	it("retries transient private preview access and keeps signed URLs in memory", async () => {
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			claimedDraft: null,
			job: readySnapshot({ previewUrl: null }),
		});
		api.getGuestAssetAccessUrl
			.mockRejectedValueOnce(new Error("temporary signing failure"))
			.mockResolvedValueOnce({ url: "https://private.test/recovered" });
		renderHook();
		let trial = await settleAndRender();
		expect(trial.errorKey).toBe("access");
		expect(trial.resultUrl).toBeNull();

		expect(api.getGuestAssetAccessUrl).not.toHaveBeenCalled();
		await trial.actions.retryAccess();
		expect(renderHook().errorKey).toBe("access");
		await trial.actions.retryAccess();
		trial = await settleAndRender();
		expect(trial.resultUrl).toBe("https://private.test/recovered");
		expect(trial.errorKey).toBeUndefined();
		expect(api.getGuestAssetAccessUrl).toHaveBeenCalledTimes(2);
	});

	it("keeps an approved preview in memory and does not poll eligibility or access after success", async () => {
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			claimedDraft: null,
			job: readySnapshot({ trialConsumed: false }),
		});
		const trial = await settleAndRender();
		expect(trial.resultUrl).toBe("https://private.test/inline");
		await vi.advanceTimersByTimeAsync(15_000);
		expect(api.getGuestEligibility).toHaveBeenCalledExactlyOnceWith({});
		expect(api.getGuestAssetAccessUrl).not.toHaveBeenCalled();
		trial.actions.previewFailed();
		expect(renderHook().resultUrl).toBeNull();
		expect(renderHook().errorKey).toBe("access");
		expect(api.getGuestAssetAccessUrl).not.toHaveBeenCalled();
	});

	it("requests a separate attachment URL for download", async () => {
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			claimedDraft: null,
			job: readySnapshot(),
		});
		api.getGuestAssetAccessUrl.mockImplementation(
			({ disposition }: { disposition: "inline" | "attachment" }) =>
				Promise.resolve({
					url:
						disposition === "inline"
							? "https://private.test/inline"
							: "https://private.test/attachment",
				}),
		);
		renderHook();
		const trial = await settleAndRender();
		expect(trial.resultUrl).toBe("https://private.test/inline");
		expect(api.getGuestEligibility).toHaveBeenCalledTimes(1);
		expect(api.getGuestAssetAccessUrl).not.toHaveBeenCalled();
		await trial.actions.download();
		expect(analytics.downloaded).toHaveBeenCalledExactlyOnceWith("guest-job-1");
		expect(api.getGuestAssetAccessUrl).toHaveBeenCalledTimes(1);

		expect(api.getGuestAssetAccessUrl).toHaveBeenLastCalledWith({
			jobId: "guest-job-1",
			assetId: "output-1",
			disposition: "attachment",
		});
		expect(locationAssign).toHaveBeenCalledWith("https://private.test/attachment");
	});

	it("persists the guest link intent before navigating to account creation", async () => {
		api.getGuestEligibility.mockResolvedValue(eligibleDraft());
		api.beginGuestLinkIntent.mockResolvedValue({});
		renderHook();
		const trial = await settleAndRender();
		await trial.actions.beginLink("signup");

		expect(api.beginGuestLinkIntent).toHaveBeenCalledWith(
			expect.objectContaining({
				capabilityVersion: "guest-v12",
				deviceId: "device-1",
				returnPath: "/try",
			}),
		);
		expect(locationAssign).toHaveBeenCalledWith("/signup?redirectTo=%2Ftry");
	});
	it("claims the original guest result through the usual login before offering a private next-photo draft", async () => {
		api.getGuestEligibility.mockResolvedValue({
			...eligibleDraft(),
			claimedDraft: null,
			job: readySnapshot(),
		});
		api.getGuestAssetAccessUrl.mockResolvedValue({ url: "https://private.test/result" });
		api.beginGuestLinkIntent.mockResolvedValue({});
		renderHook();
		const trial = await settleAndRender();
		const id = "12345678-1234-4123-8123-123456789012";
		await trial.actions.beginLink("login", id);
		expect(api.beginGuestLinkIntent).toHaveBeenCalledWith(
			expect.objectContaining({ jobId: "guest-job-1", returnPath: "/try" }),
		);
		expect(locationAssign).toHaveBeenCalledWith(
			"/login?redirectTo=" + encodeURIComponent("/try?nextPhoto=" + id),
		);
		expect(api.submitGuestGeneration).not.toHaveBeenCalled();
	});

	it("does not retry a spent guest trial and preserves the account handoff", async () => {
		api.getGuestEligibility.mockResolvedValue(eligibleDraft());
		api.beginGuestLinkIntent.mockResolvedValue({});
		api.submitGuestGeneration.mockRejectedValueOnce({
			code: "CONFLICT",
			data: { code: "GUEST_TRIAL_UNAVAILABLE" },
		});
		renderHook();
		let trial = await settleAndRender();
		await trial.actions.submit("token-one");
		trial = renderHook();

		expect(trial.errorKey).toBe("trialExhausted");
		expect(trial.moderationError).toBeNull();
		expect(trial.canSubmit).toBe(false);
		await trial.actions.submit("token-two");
		expect(api.submitGuestGeneration).toHaveBeenCalledOnce();
		expect(analytics.guestAdmitted).not.toHaveBeenCalled();

		await trial.actions.beginLink("signup");
		expect(api.beginGuestLinkIntent).toHaveBeenCalledWith(
			expect.objectContaining({ sourceAssetId: "source-1", returnPath: "/try" }),
		);
		expect(locationAssign).toHaveBeenCalledWith("/signup?redirectTo=%2Ftry");
	});

	it.each([
		["FORBIDDEN", "REGION_EXCLUDED", "regionExcluded", false],
		["FORBIDDEN", "REGION_UNVERIFIED", "regionUnverified", false],
		["FORBIDDEN", "GUEST_EDIT_UNAVAILABLE", "eligibility", false],
		["CONFLICT", "IDEMPOTENCY_CONFLICT", "eligibility", false],
		["FORBIDDEN", "TURNSTILE_EXPIRED", "turnstile", true],
		["TOO_MANY_REQUESTS", "RATE_LIMITED", "submit", true],
	] as const)(
		"skips discovery after a confirmed %s / %s",
		async (code, message, expected, canRetry) => {
			const inlineDraft = { ...eligibleDraft().claimedDraft, capabilityVersion: "guest-v12" };
			api.submitGuestGeneration.mockRejectedValueOnce({
				code,
				message,
				data: { code: message },
			});
			let trial = await settleAndRender(false, undefined, { inlineDraft });
			await trial.actions.submit("token-one");
			trial = renderHook(false, undefined, { inlineDraft });
			expect(trial.errorKey).toBe(expected);
			expect(trial.canSubmit).toBe(canRetry);
			expect(api.getGuestEligibility).not.toHaveBeenCalled();
			expect(api.getGuestJob).not.toHaveBeenCalled();
			if (canRetry) {
				api.submitGuestGeneration.mockResolvedValueOnce(waitingSnapshot());
				await trial.actions.submit("token-two");
				const [first, second] = api.submitGuestGeneration.mock.calls;
				expect(second![0].idempotencyKey).toBe(first![0].idempotencyKey);
			}
		},
	);

	it.each([false, true])("recovers an existing inline job if available: %s", async (hasJob) => {
		const inlineDraft = { ...eligibleDraft().claimedDraft, capabilityVersion: "guest-v12" };
		api.submitGuestGeneration.mockRejectedValueOnce({
			code: "CONFLICT",
			data: { code: "GUEST_TRIAL_UNAVAILABLE" },
		});
		api.getGuestEligibility.mockResolvedValueOnce({
			eligible: false,
			reason: "EXISTING_TRIAL",
			job: hasJob ? waitingSnapshot() : null,
			trialAllowance: { remaining: 0, limit: 1, resetsAt: null },
		});

		let trial = await settleAndRender(false, undefined, { inlineDraft });
		await trial.actions.submit("token-one");
		trial = renderHook(false, undefined, { inlineDraft });

		expect(api.submitGuestGeneration).toHaveBeenCalledOnce();
		expect(trial.canSubmit).toBe(false);
		expect(trial.errorKey).toBe(hasJob ? undefined : "trialExhausted");
		expect(api.getGuestJob).not.toHaveBeenCalled();
		if (hasJob) expect(trial.view.jobId).toBe("guest-job-1");
	});

	it("allows a failed submit to retry with a fresh one-time Turnstile token", async () => {
		api.getGuestEligibility.mockResolvedValue(eligibleDraft());
		api.submitGuestGeneration
			.mockRejectedValueOnce(new Error("temporary admission failure"))
			.mockResolvedValueOnce(waitingSnapshot());
		renderHook();
		let trial = await settleAndRender();
		await trial.actions.submit("token-one");
		trial = renderHook();
		expect(trial.errorKey).toBe("submit");
		expect(trial.submitErrorNonce).toBe(1);
		expect(trial.submissionLocked).toBe(true);

		await trial.actions.submit("token-two");
		trial = renderHook();
		expect(
			api.submitGuestGeneration.mock.calls.map(([input]) => ({
				productKey: input.productKey,
				skuKey: input.skuKey,
				turnstileToken: input.turnstileToken,
			})),
		).toEqual([
			{
				productKey: "image-nano-banana-2-lite",
				skuKey: "nano-banana-2-lite-1k",
				turnstileToken: "token-one",
			},
			{
				productKey: "image-nano-banana-2-lite",
				skuKey: "nano-banana-2-lite-1k",
				turnstileToken: "token-two",
			},
		]);
		expect(trial.view.state).toBe("waiting");
		expect(api.submitGuestGeneration.mock.calls[0]![0].idempotencyKey).toBe(
			api.submitGuestGeneration.mock.calls[1]![0].idempotencyKey,
		);
	});
	it("captures guest attribution before device lookup and preserves it through a delayed admission", async () => {
		api.getGuestEligibility.mockResolvedValue(eligibleDraft());
		renderHook();
		const trial = await settleAndRender();
		const originalAttribution = {
			enabled: true,
			capturedAt: Date.now(),
			context: {
				effect_id: "effect-a",
				preset_id: "portrait",
				preset_version: 1,
				internal_source: "blog",
				entry_path: "/blog/photo-idea-a",
			},
		};
		analytics.capture.mockReturnValue(originalAttribution);
		const deviceLookup = deferred<string>();
		const admission = deferred<ReturnType<typeof waitingSnapshot>>();
		device.getGuestDeviceId.mockReturnValueOnce(deviceLookup.promise);
		api.submitGuestGeneration.mockReturnValueOnce(admission.promise);
		const pending = trial.actions.submit("fresh-token");
		expect(analytics.capture).toHaveBeenCalledTimes(1);
		analytics.capture.mockReturnValue({
			enabled: true,
			capturedAt: Date.now(),
			context: {
				...originalAttribution.context,
				effect_id: "effect-b",
				entry_path: "/blog/photo-idea-b",
			},
		});
		deviceLookup.resolve("device-1");
		await Promise.resolve();
		admission.resolve(waitingSnapshot());
		await pending;
		expect(analytics.guestAdmitted).toHaveBeenCalledWith("guest-job-1", originalAttribution);
	});
	it.each([
		"CONTENT_NOT_ALLOWED",
		"CONTENT_REVIEW_REQUIRED",
		"TEXT_LANGUAGE_UNSUPPORTED",
		"SAFETY_CHECK_UNAVAILABLE",
	])("preserves safe feedback for a guest %s denial", async (code) => {
		api.getGuestEligibility.mockResolvedValue(eligibleDraft());
		api.submitGuestGeneration.mockRejectedValue(
			Object.assign(new Error(code), { data: { moderationReason: "sexualContent" } }),
		);
		renderHook();
		let trial = await settleAndRender();
		await trial.actions.submit("token-one");
		trial = renderHook();
		expect(trial).toHaveProperty("moderationError", {
			outcome:
				code === "CONTENT_NOT_ALLOWED"
					? "blocked"
					: code === "CONTENT_REVIEW_REQUIRED"
						? "review"
						: code === "TEXT_LANGUAGE_UNSUPPORTED"
							? "unsupportedLanguage"
							: "unavailable",
			reason: code === "CONTENT_NOT_ALLOWED" ? "sexualContent" : null,
		});
		expect(trial.canSubmit).toBe(true);
		expect(trial.prompt).toBe("Keep the subject");
		trial.setPrompt("A blue jacket and dark jeans");
		trial = renderHook();
		expect(trial.moderationError).toBeNull();
		expect(trial.prompt).toBe("A blue jacket and dark jeans");
		expect(api.submitGuestGeneration).toHaveBeenCalledTimes(1);
		await trial.actions.submit("token-two");
		const [first, second] = api.submitGuestGeneration.mock.calls;
		expect(second![0].idempotencyKey).not.toBe(first![0].idempotencyKey);
		expect(second![0].sourceAssetId).toBe(first![0].sourceAssetId);
		expect(second![0].prompt).toBe("A blue jacket and dark jeans");
	});
});

function renderHook(
	registered = false,
	effectReturnPath?: string,
	options: { inlineDraft?: InlineGuestDraft; preset?: GuestToolPreset } = {},
) {
	hookRuntime.beginRender();
	const trial = useGuestTrial({ registered, effectReturnPath, ...options });
	hookRuntime.flushEffects();
	return trial;
}

async function settleAndRender(
	registered = false,
	effectReturnPath?: string,
	options: { inlineDraft?: InlineGuestDraft; preset?: GuestToolPreset } = {},
) {
	let trial = renderHook(registered, effectReturnPath, options);
	for (let cycle = 0; cycle < 3; cycle += 1) {
		for (let index = 0; index < 8; index += 1) await Promise.resolve();
		trial = renderHook(registered, effectReturnPath, options);
	}
	return trial;
}

function eligibleDraft() {
	return {
		eligible: true,
		reason: "AVAILABLE",
		capabilityVersion: "guest-v12",
		job: null,
		claimedDraft: {
			sourceAssetId: "source-1",
			prompt: "Keep the subject",
			productKey: "image-nano-banana-2-lite" as const,
			skuKey: "nano-banana-2-lite-1k" as const,
			aspectRatio: "auto" as const,
		},
	};
}

function waitingSnapshot(override: Partial<ReturnType<typeof snapshot>> = {}) {
	return snapshot({ stage: "WAITING", ...override });
}

function readySnapshot(override: Partial<ReturnType<typeof snapshot>> = {}) {
	return snapshot({
		stage: "READY",
		resultAssetId: "output-1",
		previewUrl: "https://private.test/inline",
		watermarked: true,
		...override,
	});
}

function snapshot(
	override: Partial<{
		jobId: string;
		stage: "WAITING" | "EDITING" | "FINISHING" | "READY" | "REJECTED" | "FAILED" | "EXPIRED";
		projectedDispatchAt: string;
		estimateExpiresAt: string;
		resultExpiresAt: string;
		resultAssetId: string | null;
		previewUrl: string | null;
		watermarked: boolean;
		trialConsumed: boolean;
		linkReady: boolean;
	}> = {},
) {
	return {
		jobId: "guest-job-1",
		stage: "WAITING" as const,
		projectedDispatchAt: "2026-08-28T00:00:05.000Z",
		estimateExpiresAt: "2026-08-28T00:00:30.000Z",
		resultExpiresAt: "2026-08-28T00:10:00.000Z",
		resultAssetId: null,
		watermarked: false,
		trialConsumed: true,
		linkReady: true,
		...override,
	};
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((onResolve, onReject) => {
		resolve = onResolve;
		reject = onReject;
	});
	return { promise, resolve, reject };
}
