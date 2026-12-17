import { call } from "@orpc/server";
import type { TemporaryReference } from "@repo/config";
import { runWithMediaJobEvents, type MediaJobHub } from "@repo/jobs/realtime/context";
import { jobEventsFixture } from "@repo/jobs/realtime/job-events.fixture";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ session: vi.fn(), status: vi.fn() }));
vi.mock("@repo/auth", () => ({ auth: { api: { getSession: mocks.session } } }));
vi.mock("@repo/database/media-temporary-reference-status", () => ({
	getTemporaryReferenceStatus: mocks.status,
}));
vi.mock("@repo/database/client", () => ({ db: {}, getSnapshotReader: () => ({}) }));

import { signTemporaryReference } from "../lib/temporary-reference-token";
import { getTemporaryReferenceStatus } from "./get-temporary-reference-status";

const reference: TemporaryReference = {
	v: 1,
	ownerId: "reference-owner",
	assetId: "83c3d232-19aa-4be3-9eed-c88a73456789",
	contentType: "image/png",
	bytes: 100,
	checksum: "a".repeat(64),
	createdAt: new Date().toISOString(),
	expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
};
// Both timestamps must have the same millisecond component for a signed one-day receipt.
reference.expiresAt = new Date(Date.parse(reference.createdAt) + 86_400_000).toISOString();
const invoke = (
	input: unknown = { assetId: reference.assetId, token: signTemporaryReference(reference) },
	signal?: AbortSignal,
) =>
	call(getTemporaryReferenceStatus, input as never, {
		context: { headers: new Headers() },
		signal,
	});

describe("temporary reference review status", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("BETTER_AUTH_SECRET", "temporary-reference-status-test");
		mocks.session.mockResolvedValue({
			user: { id: reference.ownerId },
			session: { id: "reference-session" },
		});
	});
	afterEach(() => vi.unstubAllEnvs());

	describe("private pending reference notifications", () => {
		const pending = { status: "PENDING", moderationStatus: null, reasonCode: null };
		const approved = { ...pending, status: "APPROVED" };
		const watch = (fetch: MediaJobHub["fetch"], signal?: AbortSignal) =>
			runWithMediaJobEvents(jobEventsFixture({ fetch }), () => invoke(undefined, signal));
		function listener() {
			const socket = Object.assign(new EventTarget(), { accept: vi.fn(), close: vi.fn() });
			const fetch = vi.fn(async () => ({ status: 101, webSocket: socket }) as unknown as Response);
			return { socket, fetch };
		}
		beforeEach(() => {
			vi.useFakeTimers();
			vi.setSystemTime(Date.parse(reference.createdAt) + 1_000);
			vi.stubEnv("MEDIA_JOB_EVENTS_ENABLED", "true");
			mocks.status.mockResolvedValue(pending);
		});
		afterEach(() => {
			vi.useRealTimers();
			mocks.status.mockReset();
			mocks.session.mockReset();
		});

		it("checks the same receipt on wake and returns only an authenticated verdict", async () => {
			const { fetch, socket } = listener();
			mocks.status.mockResolvedValueOnce(pending).mockResolvedValueOnce({
				status: "UNAVAILABLE",
				moderationStatus: "REJECTED",
				reasonCode: "SEXUAL_CONTENT",
			});
			const result = watch(fetch);
			await vi.advanceTimersByTimeAsync(155);
			expect(fetch).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					method: "GET",
					url: `https://hub/guest-review?assetId=${reference.assetId}`,
				}),
			);
			expect(mocks.status).toHaveBeenCalledOnce();
			socket.dispatchEvent(new Event("close"));
			await expect(result).resolves.toEqual({
				status: "REJECTED",
				moderationReason: "sexualContent",
			});
			expect(mocks.status.mock.calls[1]).toEqual(mocks.status.mock.calls[0]);
			expect(mocks.session).toHaveBeenCalledTimes(2);
			expect(socket.close).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		});

		it("only listens after an authorized pending read and never takes a hint as a verdict", async () => {
			const fetch = vi.fn(async () => new Response(null, { status: 204 }));
			mocks.status.mockResolvedValueOnce(null).mockResolvedValueOnce(approved);
			await expect(watch(fetch)).rejects.toMatchObject({ code: "NOT_FOUND" });
			await expect(watch(fetch)).resolves.toMatchObject({ status: "APPROVED" });
			expect(fetch).not.toHaveBeenCalled();
			await expect(watch(fetch)).resolves.toMatchObject({ status: "PENDING" });
			expect(fetch).toHaveBeenCalledOnce();
			expect(mocks.status).toHaveBeenCalledTimes(4);
			expect(vi.getTimerCount()).toBe(0);
		});

		it.each([
			null,
			{ user: { id: "other" }, session: { id: "reference-session" } },
			{ user: { id: reference.ownerId }, session: { id: "replaced" } },
			{ user: { id: reference.ownerId, isAnonymous: true }, session: { id: "reference-session" } },
		])("denies a decision after a change of session or principal (%j)", async (current) => {
			mocks.session
				.mockResolvedValueOnce({
					user: { id: reference.ownerId },
					session: { id: "reference-session" },
				})
				.mockResolvedValueOnce(current);
			mocks.status.mockResolvedValueOnce(pending).mockResolvedValueOnce(approved);
			await expect(watch(async () => new Response(null, { status: 204 }))).rejects.toMatchObject({
				code: "UNAUTHORIZED",
			});
		});

		it("uses bounded safety reads on a lost notification and releases the listener", async () => {
			const { fetch, socket } = listener();
			const result = watch(fetch);
			await vi.advanceTimersByTimeAsync(1999);
			expect(mocks.status).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(8001);
			await expect(result).resolves.toMatchObject({ status: "PENDING" });
			expect(mocks.status).toHaveBeenCalledTimes(6);
			expect(mocks.session).toHaveBeenCalledOnce();
			expect(fetch).toHaveBeenCalledOnce();
			expect(socket.close).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		});

		it("uses five-second recovery reads for older pending uploads", async () => {
			vi.setSystemTime(Date.parse(reference.createdAt) + 20_000);
			const { fetch, socket } = listener();
			const result = watch(fetch);
			await vi.advanceTimersByTimeAsync(4999);
			expect(mocks.status).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(5001);
			await expect(result).resolves.toMatchObject({ status: "PENDING" });
			expect(mocks.status).toHaveBeenCalledTimes(3);
			expect(socket.close).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		});

		it.each([1_000, 21_000])(
			"keeps the final notification window when SQL takes time (age %i)",
			async (age) => {
				vi.setSystemTime(Date.parse(reference.createdAt) + age);
				const { fetch, socket } = listener();
				mocks.status.mockResolvedValueOnce(pending).mockImplementationOnce(async () => {
					await new Promise((resolve) => setTimeout(resolve, 250));
					return pending;
				});
				const result = watch(fetch);
				await vi.advanceTimersByTimeAsync(9_500);
				expect(socket.close).not.toHaveBeenCalled();
				mocks.status.mockResolvedValueOnce(approved);
				socket.dispatchEvent(new Event("close"));
				await expect(result).resolves.toMatchObject({ status: "APPROVED" });
				expect(mocks.status).toHaveBeenCalledTimes(age >= 20_000 ? 3 : 6);
				expect(mocks.session).toHaveBeenCalledTimes(2);
				expect(socket.close).toHaveBeenCalledOnce();
				expect(vi.getTimerCount()).toBe(0);
			},
		);

		it("skips missed recovery slots instead of issuing back-to-back reads after slow SQL", async () => {
			const { fetch } = listener();
			mocks.status.mockResolvedValueOnce(pending).mockImplementationOnce(async () => {
				await new Promise((resolve) => setTimeout(resolve, 2_750));
				return pending;
			});
			const result = watch(fetch);
			await vi.advanceTimersByTimeAsync(5_999);
			expect(mocks.status).toHaveBeenCalledTimes(2);
			await vi.advanceTimersByTimeAsync(1);
			expect(mocks.status).toHaveBeenCalledTimes(3);
			await vi.advanceTimersByTimeAsync(4_000);
			await expect(result).resolves.toMatchObject({ status: "PENDING" });
			expect(mocks.status).toHaveBeenCalledTimes(5);
			expect(vi.getTimerCount()).toBe(0);
		});

		it("accepts a cold signed-in listener without postponing the first safety read", async () => {
			const { fetch, socket } = listener();
			mocks.status.mockResolvedValueOnce(pending).mockResolvedValueOnce(approved);
			const result = watch(async () => {
				await new Promise((resolve) => setTimeout(resolve, 850));
				return fetch();
			});
			await vi.advanceTimersByTimeAsync(1_999);
			expect(socket.accept).toHaveBeenCalledOnce();
			expect(socket.close).not.toHaveBeenCalled();
			expect(mocks.status).toHaveBeenCalledOnce();
			await vi.advanceTimersByTimeAsync(1);
			await expect(result).resolves.toMatchObject({ status: "APPROVED" });
			expect(mocks.status).toHaveBeenCalledTimes(2);
			expect(socket.close).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		});

		it("rechecks a wake that races the final pending snapshot", async () => {
			const { fetch, socket } = listener();
			vi.setSystemTime(Date.parse(reference.createdAt) + 21_000);
			mocks.status
				.mockResolvedValueOnce(pending)
				.mockResolvedValueOnce(pending)
				.mockImplementationOnce(async () => {
					socket.dispatchEvent(new Event("close"));
					return pending;
				})
				.mockResolvedValueOnce(approved);
			const result = watch(fetch);
			await vi.advanceTimersByTimeAsync(10_000);
			await expect(result).resolves.toMatchObject({ status: "APPROVED" });
			expect(mocks.status).toHaveBeenCalledTimes(4);
			expect(socket.close).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		});

		it.each(["disconnect", "timeout"])("closes a late upgrade after %s", async (reason) => {
			const { socket, fetch } = listener();
			const controller = new AbortController();
			let finish!: () => void;
			const pendingUpgrade = new Promise<void>((resolve) => {
				finish = resolve;
			});
			const result = watch(async () => {
				await pendingUpgrade;
				return fetch();
			}, controller.signal);
			await vi.advanceTimersByTimeAsync(1);
			if (reason === "disconnect") {
				controller.abort();
				await expect(result).rejects.toThrow();
			} else {
				await vi.advanceTimersByTimeAsync(999);
				await expect(result).resolves.toMatchObject({ status: "PENDING" });
			}
			expect(vi.getTimerCount()).toBe(0);
			finish();
			await vi.advanceTimersByTimeAsync(0);
			expect(socket.accept).toHaveBeenCalledOnce();
			expect(socket.close).toHaveBeenCalledOnce();
			expect(mocks.status).toHaveBeenCalledOnce();
		});

		it("returns promptly when disabled or when the private listener is full", async () => {
			const fetch = vi.fn(async () => new Response(null, { status: 429 }));
			await expect(watch(fetch)).resolves.toMatchObject({ status: "PENDING" });
			vi.stubEnv("MEDIA_JOB_EVENTS_ENABLED", "false");
			await expect(watch(fetch)).resolves.toMatchObject({ status: "PENDING" });
			expect(fetch).toHaveBeenCalledOnce();
			expect(mocks.status).toHaveBeenCalledTimes(2);
			expect(vi.getTimerCount()).toBe(0);
		});

		it("stops on disconnect before reading again", async () => {
			const { fetch, socket } = listener();
			const controller = new AbortController();
			const result = expect(watch(fetch, controller.signal)).rejects.toThrow();
			await vi.advanceTimersByTimeAsync(1);
			controller.abort();
			await result;
			expect(mocks.status).toHaveBeenCalledOnce();
			expect(socket.close).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		});

		it("fails closed if the upload expires during a wait", async () => {
			const { fetch, socket } = listener();
			vi.setSystemTime(Date.parse(reference.expiresAt) - 300);
			const result = expect(watch(fetch)).rejects.toMatchObject({ code: "NOT_FOUND" });
			await vi.advanceTimersByTimeAsync(5000);
			await result;
			expect(mocks.status).toHaveBeenCalledOnce();
			expect(socket.close).toHaveBeenCalledOnce();
			expect(vi.getTimerCount()).toBe(0);
		});
	});

	it.each(["NOT_STARTED", "PENDING", "APPROVED", "UNAVAILABLE"])(
		"returns only the public %s state with private cache headers",
		async (status) => {
			mocks.status.mockResolvedValue({
				status,
				moderationStatus: null,
				reasonCode: null,
				objectKey: "private/key",
				providerTaskId: "private-provider-task",
			});
			const responseHeaders = new Headers();
			expect(
				await call(
					getTemporaryReferenceStatus,
					{
						assetId: reference.assetId,
						token: signTemporaryReference(reference),
					},
					{ context: { headers: new Headers(), responseHeaders } },
				),
			).toEqual({
				status,
				moderationReason: null,
			});
			expect(mocks.status).toHaveBeenCalledWith(
				expect.objectContaining({
					ownerId: reference.ownerId,
					reference,
				}),
				{},
			);
			expect(responseHeaders.get("Cache-Control")).toBe("private, no-store");
		},
	);

	it.each([
		["REJECTED", "SEEAPI_CONTENT_NOT_ALLOWED", "REJECTED", "restrictedContent"],
		["REJECTED", "SEXUAL_CONTENT", "REJECTED", "sexualContent"],
		["REJECTED", "ADMIN_CONTENT_REJECTED", "REJECTED", "restrictedContent"],
		["ERROR", "MODERATION_TIMEOUT", "UNAVAILABLE", null],
		["REJECTED", "PRIVATE_UNKNOWN_REASON", "UNAVAILABLE", null],
	])(
		"distinguishes %s/%s from technical review failures",
		async (moderationStatus, reasonCode, status, moderationReason) => {
			mocks.status.mockResolvedValue({ status: "UNAVAILABLE", moderationStatus, reasonCode });
			expect(await invoke()).toEqual({ status, moderationReason });
		},
	);

	it("does not treat historical rejection during a pending review as current rejection", async () => {
		mocks.status.mockResolvedValue({
			status: "PENDING",
			moderationStatus: "REJECTED",
			reasonCode: "SEEAPI_CONTENT_NOT_ALLOWED",
		});
		expect(await invoke()).toEqual({ status: "PENDING", moderationReason: null });
	});

	it("keeps pure uploads queryable when optional pre-review configuration is unavailable", async () => {
		vi.stubEnv("MEDIA_SAFETY_ADAPTER", "disabled");
		mocks.status.mockResolvedValue({
			status: "NOT_STARTED",
			moderationStatus: null,
			reasonCode: null,
		});
		expect(await invoke()).toEqual({ status: "NOT_STARTED", moderationReason: null });
		expect(mocks.status).toHaveBeenCalledWith(
			expect.objectContaining({ verification: expect.objectContaining({ provider: null }) }),
			{},
		);
	});

	it.each(["owner", "asset", "expired", "signature"])(
		"rejects a mismatched %s receipt before reading state",
		async (kind) => {
			const value = { ...reference };
			if (kind === "owner") value.ownerId = "other-owner";
			if (kind === "asset") value.assetId = "6bfbf956-70b6-4629-98e6-e3c42b07d837";
			if (kind === "expired") {
				value.expiresAt = new Date(Date.now() - 1000).toISOString();
				value.createdAt = new Date(Date.parse(value.expiresAt) - 86_400_000).toISOString();
			}
			const token = signTemporaryReference(value) + (kind === "signature" ? ".forged" : "");
			await expect(invoke({ assetId: reference.assetId, token })).rejects.toMatchObject({
				code: "NOT_FOUND",
			});
			expect(mocks.status).not.toHaveBeenCalled();
		},
	);

	it("uses NOT_FOUND for deleted, expired or mismatched immutable database state", async () => {
		mocks.status.mockResolvedValue(null);
		await expect(invoke()).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it.each(["ownerId", "objectKey", "providerTaskId"])(
		"rejects a client-supplied %s",
		async (field) => {
			await expect(
				invoke({
					assetId: reference.assetId,
					token: signTemporaryReference(reference),
					[field]: "private",
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(mocks.status).not.toHaveBeenCalled();
		},
	);

	it.each([null, { user: { id: "guest", isAnonymous: true }, session: { id: "guest-session" } }])(
		"requires a registered session",
		async (session) => {
			mocks.session.mockResolvedValue(session);
			await expect(invoke()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
			expect(mocks.status).not.toHaveBeenCalled();
		},
	);
});
