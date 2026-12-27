import { call } from "@orpc/server";
import { dispatchJob } from "@repo/jobs/orchestration/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@repo/jobs/orchestration/client", () => ({ dispatchJob: vi.fn().mockResolvedValue({}) }));

vi.mock("@repo/auth", () => ({
	auth: { api: { getSession: vi.fn() } },
}));

vi.mock("@repo/database/media-editor", () => ({
	beginGuestLinkIntentTransaction: vi.fn(),
	completeGuestLinkIntentTransaction: vi.fn(),
	resolveGuestRuntimeConfigOverride: vi.fn(),
}));

vi.mock("@repo/database/client", () => ({ db: {}, getSnapshotReader: () => ({}) }));
const snapshot = vi.hoisted(() => vi.fn());
vi.mock("@repo/database/media-guest-job-status", () => ({ getGuestJobSnapshot: snapshot }));

import { auth } from "@repo/auth";
import { completeGuestLinkIntentTransaction } from "@repo/database/media-editor";

import { completeGuestLinkIntent } from "./complete-guest-link-intent";

const linkToken = "a".repeat(43);

describe("completeGuestLinkIntent", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "registered-user", isAnonymous: false },
			session: { id: "registered-session" },
		} as never);
	});

	it("retains the durable intent cookie when completion fails so the registered session can retry", async () => {
		vi.mocked(completeGuestLinkIntentTransaction).mockRejectedValue(
			new Error("database unavailable"),
		);
		const responseHeaders = new Headers();

		await expect(
			call(
				completeGuestLinkIntent,
				{},
				{
					context: {
						headers: new Headers({ cookie: `media_guest_link_intent=${linkToken}` }),
						responseHeaders,
					},
				},
			),
		).rejects.toThrow("database unavailable");

		expect(responseHeaders.get("set-cookie")).toBeNull();
	});

	it("clears the one-time intent cookie after completion commits", async () => {
		vi.mocked(completeGuestLinkIntentTransaction).mockResolvedValue({
			mode: "DRAFT",
			draftId: "draft-1",
			returnPath: "/create",
		});
		const responseHeaders = new Headers();

		await expect(
			call(
				completeGuestLinkIntent,
				{},
				{
					context: {
						headers: new Headers({ cookie: `media_guest_link_intent=${linkToken}` }),
						responseHeaders,
					},
				},
			),
		).resolves.toEqual({ mode: "DRAFT", draftId: "draft-1", returnPath: "/create" });

		expect(responseHeaders.get("set-cookie")).toContain("Max-Age=0");
		const claimedCookie = responseHeaders
			.getSetCookie()
			.find((value) => value.startsWith("media_claimed_draft="));
		expect(claimedCookie).toContain("media_claimed_draft=draft-1");
		expect(claimedCookie).toContain("HttpOnly");
		expect(claimedCookie).toContain("SameSite=Lax");
		expect(claimedCookie).toContain("Path=/create;");
		expect(claimedCookie).toContain("Max-Age=86400");
	});
	it("keeps result-only grants on /try without creating an editor draft cookie", async () => {
		vi.mocked(completeGuestLinkIntentTransaction).mockResolvedValue({
			mode: "RESULT",
			jobId: "guest-job-1",
			returnPath: "/try",
			expiresAt: new Date(Date.now() + 60_000),
		});
		snapshot.mockResolvedValueOnce({
			jobId: "guest-job-1",
			stage: "EDITING",
			projectedDispatchAt: new Date(),
			estimateExpiresAt: new Date(),
			resultExpiresAt: new Date(Date.now() + 60_000),
			approvedResult: null,
			trialConsumed: true,
			linkReady: false,
		});
		const responseHeaders = new Headers();
		const result = await call(
			completeGuestLinkIntent,
			{},
			{
				context: {
					headers: new Headers({ cookie: `media_guest_link_intent=${linkToken}` }),
					responseHeaders,
				},
			},
		);
		expect(result).toMatchObject({
			mode: "RESULT",
			job: { jobId: "guest-job-1", stage: "EDITING" },
			returnPath: "/try",
		});
		expect(snapshot).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ jobId: "guest-job-1", registeredUserId: "registered-user" }),
			expect.anything(),
		);
		expect(responseHeaders.get("set-cookie")).toContain("Max-Age=0");
		expect(responseHeaders.getSetCookie().join("\n")).not.toContain("media_claimed_draft");
	});
	it("leaves a committed grant retryable when its first read fails", async () => {
		vi.mocked(completeGuestLinkIntentTransaction).mockResolvedValueOnce({
			mode: "RESULT",
			jobId: "guest-job-1",
			returnPath: "/try",
			expiresAt: new Date(Date.now() + 60_000),
		});
		snapshot.mockRejectedValueOnce(new Error("unreachable"));
		const responseHeaders = new Headers();
		await expect(
			call(
				completeGuestLinkIntent,
				{},
				{
					context: {
						headers: new Headers({ cookie: `media_guest_link_intent=${linkToken}` }),
						responseHeaders,
					},
				},
			),
		).rejects.toThrow("unreachable");
		expect(responseHeaders.get("set-cookie")).toBeNull();
	});

	it("retains only the public preparation state when linking a pending input draft", async () => {
		const preparation = { promotionId: "copy-1", status: "COPYING" as const };
		vi.mocked(completeGuestLinkIntentTransaction).mockResolvedValue({
			mode: "DRAFT",
			draftId: "draft-1",
			returnPath: "/create",
			preparation,
		} as never);
		await expect(
			call(
				completeGuestLinkIntent,
				{},
				{
					context: {
						headers: new Headers({ cookie: `media_guest_link_intent=${linkToken}` }),
						responseHeaders: new Headers(),
					},
				},
			),
		).resolves.toEqual({ mode: "DRAFT", draftId: "draft-1", returnPath: "/create", preparation });
		expect(dispatchJob).toHaveBeenCalledWith(
			"media-copy-account-input",
			{ promotionId: "copy-1" },
			expect.objectContaining({ idempotencyKey: "account-input-copy:copy-1" }),
		);
		expect(vi.mocked(completeGuestLinkIntentTransaction).mock.invocationCallOrder[0]).toBeLessThan(
			vi.mocked(dispatchJob).mock.invocationCallOrder[0]!,
		);
	});
	it.each(["/blog/1980s-ai-photo", "/effects/1980s-ai-photo"])(
		"scopes a claimed preset draft from %s to its canonical registered article",
		async (pathname) => {
			vi.mocked(completeGuestLinkIntentTransaction).mockResolvedValue({
				mode: "DRAFT",
				draftId: "draft-1",
				returnPath: "/try",
			});
			const responseHeaders = new Headers();
			await call(
				completeGuestLinkIntent,
				{},
				{
					context: {
						headers: new Headers({
							cookie: `media_guest_link_intent=${linkToken}; media_effect_return=${encodeURIComponent(`${pathname}?preset=studio-portrait`)}`,
						}),
						responseHeaders,
					},
				},
			);
			const claimedCookie = responseHeaders
				.getSetCookie()
				.find((value) => value.startsWith("media_claimed_draft="));
			expect(claimedCookie).toContain("Path=/blog/1980s-ai-photo;");
			expect(claimedCookie).toContain("HttpOnly");
			expect(claimedCookie).toContain("SameSite=Lax");
			expect(claimedCookie).toContain("Max-Age=86400");
		},
	);
	it.each([
		["/photo-to-figurine?lang=de&look=guitar", "/photo-to-figurine"],
		["/what-animal-do-i-look-like-ai?look=leopard", "/what-animal-do-i-look-like-ai"],
		["/what-animal-do-i-look-like-ai", "/what-animal-do-i-look-like-ai"],
		["/reference-image-editor", "/reference-image-editor"],
	])("scopes the claimed draft cookie to the tool path for %s", async (returnTo, path) => {
		vi.mocked(completeGuestLinkIntentTransaction).mockResolvedValue({
			mode: "DRAFT",
			draftId: "draft-1",
			returnPath: "/try",
		});
		const responseHeaders = new Headers();
		await call(
			completeGuestLinkIntent,
			{},
			{
				context: {
					headers: new Headers({
						cookie: `media_guest_link_intent=${linkToken}; media_effect_return=${encodeURIComponent(returnTo)}`,
					}),
					responseHeaders,
				},
			},
		);
		expect(
			responseHeaders.getSetCookie().find((value) => value.startsWith("media_claimed_draft=")),
		).toContain(`Path=${path};`);
	});
	it.each([
		"/reference-image-editor?asset=private",
		"/reference-image-editor/another",
		"/photo-to-figurine?look=unknown",
		"/what-animal-do-i-look-like-ai?look=guitar",
		"/what-animal-do-i-look-like-ai?look=cat&look=fox",
		"/what-animal-do-i-look-like-ai?look=fox&asset=private",
		"/photo-to-figurine?look=camera&look=guitar",
		"/photo-to-figurine?look=guitar&asset=private",
		"/blog/unregistered-photo-idea?preset=studio-portrait",
		"/effects/unregistered-photo-idea?preset=studio-portrait",
		"/blog/1980s-ai-photo?preset=studio-portrait&prompt=private",
		"/blog/1980s-ai-photo?preset=studio-portrait&preset=neon-street",
		"/blog/1980s-ai-photo?preset=studio-portrait#private",
		"https://attacker.example/blog/1980s-ai-photo?preset=studio-portrait",
	])(
		"does not widen claimed draft cookie scope for an unsafe article return: %s",
		async (returnTo) => {
			vi.mocked(completeGuestLinkIntentTransaction).mockResolvedValue({
				mode: "DRAFT",
				draftId: "draft-1",
				returnPath: "/create",
			});
			const responseHeaders = new Headers();
			await call(
				completeGuestLinkIntent,
				{},
				{
					context: {
						headers: new Headers({
							cookie: `media_guest_link_intent=${linkToken}; media_effect_return=${encodeURIComponent(returnTo)}`,
						}),
						responseHeaders,
					},
				},
			);
			expect(
				responseHeaders.getSetCookie().find((value) => value.startsWith("media_claimed_draft=")),
			).toContain("Path=/create;");
		},
	);
	it("ignores a corrupt effect return cookie after a successful draft transfer", async () => {
		vi.mocked(completeGuestLinkIntentTransaction).mockResolvedValue({
			mode: "DRAFT",
			draftId: "draft-1",
			returnPath: "/create",
		});
		const responseHeaders = new Headers();
		await expect(
			call(
				completeGuestLinkIntent,
				{},
				{
					context: {
						headers: new Headers({
							cookie: `media_guest_link_intent=${linkToken}; media_effect_return=%GG`,
						}),
						responseHeaders,
					},
				},
			),
		).resolves.toMatchObject({ mode: "DRAFT" });
		expect(
			responseHeaders.getSetCookie().find((value) => value.startsWith("media_claimed_draft=")),
		).toContain("Path=/create;");
	});
});
