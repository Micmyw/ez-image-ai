import { call } from "@orpc/server";
import { auth } from "@repo/auth";
import type { GuestEligibilitySnapshot } from "@repo/database";
import { runWithCloudflareFreeEligibility } from "@repo/utils/free-eligibility";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getGuestEligibility } from "./get-guest-eligibility";

const mocks = vi.hoisted(() => ({
	query: vi.fn(),
	job: vi.fn(),
	readGuestBrowserSubject: vi.fn(),
	resolveGuestCapability: vi.fn(),
}));

vi.mock("@repo/database/media-guest-job-status", () => ({ getGuestJobSnapshot: mocks.job }));
vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database/client", () => ({ getSnapshotReader: () => ({ $queryRaw: mocks.query }) }));
vi.mock("../lib/guest-browser", () => ({ readGuestBrowserSubject: mocks.readGuestBrowserSubject }));
vi.mock("../lib/guest-capability", () => ({
	resolveGuestCapability: mocks.resolveGuestCapability,
}));

function snapshot(change: Partial<GuestEligibilitySnapshot> = {}) {
	mocks.query.mockResolvedValue([
		{
			trialUsed: false,
			linkInProgress: false,
			activeJobId: null,
			trialJobId: null,
			draft: validDraft(),
			...change,
		} satisfies GuestEligibilitySnapshot,
	]);
}

function validDraft() {
	return {
		sourceAssetId: "guest-source-1",
		productKey: "image-nano-banana-2-lite",
		prompt: "Replace the background with a violet studio",
		skuKey: "nano-banana-2-lite-1k",
		aspectRatio: "16:9",
		background: null,
	};
}

function request(country: string | undefined, responseHeaders = new Headers()) {
	return runWithCloudflareFreeEligibility(country, () =>
		call(
			getGuestEligibility,
			{},
			{
				context: { headers: new Headers({ "cf-ipcountry": "US" }), responseHeaders },
			},
		),
	);
}

describe("getGuestEligibility claimed draft recovery", () => {
	afterEach(() => vi.unstubAllEnvs());
	beforeEach(() => {
		vi.stubEnv("GUEST_MEDIA_ENABLED", "true");
		vi.stubEnv("GUEST_PROMOTION_PERIOD", "launch-1");
		vi.clearAllMocks();
		mocks.job.mockImplementation(async ({ jobId, ownerId }) => {
			expect(ownerId).toBe("guest-1");
			return {
				jobId,
				stage: "WAITING",
				projectedDispatchAt: new Date(),
				estimateExpiresAt: new Date(),
				resultExpiresAt: new Date(Date.now() + 120_000),
				approvedResult: null,
				trialConsumed: true,
				linkReady: false,
			};
		});
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "guest-1", isAnonymous: true },
			session: { id: "guest-session-1", userId: "guest-1" },
		} as never);
		mocks.resolveGuestCapability.mockReturnValue({
			config: { enabled: true, promotionPeriod: "launch-1" },
			snapshot: {
				version: "guest-v7",
				enabled: true,
				disabledProducts: ["image-minimax-h3"],
			},
		});
		mocks.readGuestBrowserSubject.mockReturnValue("b".repeat(64));
		snapshot();
	});

	it.each(["CN", "BR", "IN", undefined])(
		"withholds new eligibility in %s but returns the existing result and draft",
		async (country) => {
			snapshot({ trialUsed: true, trialJobId: "existing-result" });
			await expect(request(country)).resolves.toMatchObject({
				eligible: false,
				reason: country ? "REGION_EXCLUDED" : "REGION_UNVERIFIED",
				job: { jobId: "existing-result", stage: "WAITING" },
				trialAllowance: { remaining: 0 },
				claimedDraft: { sourceAssetId: "guest-source-1" },
			});
		},
	);

	it("returns public draft fields from just one owner and signed browser query", async () => {
		const responseHeaders = new Headers();
		const result = await request("US", responseHeaders);
		expect(result).toMatchObject({
			eligible: true,
			reason: "AVAILABLE",
			claimedDraft: {
				sourceAssetId: "guest-source-1",
				prompt: "Replace the background with a violet studio",
				skuKey: "nano-banana-2-lite-1k",
				aspectRatio: "16:9",
			},
		});
		expect(responseHeaders.get("Cache-Control")).toBe("no-store");
		expect(JSON.stringify(result)).not.toMatch(
			/claimHash|claimToken|objectKey|signed|raw|provider/i,
		);
		expect(mocks.query).toHaveBeenCalledOnce();
		expect(mocks.job).not.toHaveBeenCalled();
		expect(mocks.query.mock.calls[0]).toEqual(
			expect.arrayContaining([
				"guest-1",
				"launch-1",
				[`browser:${"b".repeat(64)}`, "owner:guest-1"],
			]),
		);
	});

	it("restores the selected GPT Image 2 1K background without making higher tiers guest eligible", async () => {
		const draft = {
			...validDraft(),
			productKey: "image-gpt-image-2",
			skuKey: "gpt-image-2-1k",
			background: "transparent",
		};
		snapshot({ draft });
		await expect(request("US")).resolves.toMatchObject({ eligible: true, claimedDraft: draft });
		snapshot({ draft: { ...draft, skuKey: "gpt-image-2-2k" } });
		await expect(request("US")).resolves.toMatchObject({ claimedDraft: null });
	});

	it.each([
		[
			{ trialUsed: true, trialJobId: "consumed", linkInProgress: true },
			"EXISTING_TRIAL",
			"consumed",
			0,
		],
		[{ trialUsed: true }, "EXISTING_TRIAL", null, 0],
		[{ activeJobId: "yesterday", trialJobId: "older" }, "EXISTING_TRIAL", "yesterday", 1],
		[{ linkInProgress: true }, "LINK_IN_PROGRESS", null, 1],
	] as const)(
		"preserves recovery and refusal precedence for %j",
		async (change, reason, existingJobId, remaining) => {
			snapshot(change);
			await expect(request("US")).resolves.toMatchObject({
				eligible: false,
				reason,
				job: existingJobId ? { jobId: existingJobId } : null,
				trialAllowance: { limit: 1, remaining, resetsAt: null },
				claimedDraft: { sourceAssetId: "guest-source-1" },
			});
		},
	);

	it("uses just the authenticated owner when the browser is unverified", async () => {
		mocks.readGuestBrowserSubject.mockReturnValue(null);
		snapshot({ trialUsed: true, trialJobId: "own" });
		await expect(request("US")).resolves.toMatchObject({
			eligible: false,
			reason: "BROWSER_UNVERIFIED",
			job: { jobId: "own", stage: "WAITING" },
		});
		expect(mocks.query.mock.calls[0]).toContainEqual(["owner:guest-1"]);
	});

	it.each([
		["retired model", { productKey: "image-fast", skuKey: null }],
		["legacy paid product", { productKey: "image-quality" }],
		["current paid product", { productKey: "image-gpt-image-2" }],
		["wrong current SKU", { skuKey: "gpt-image-2-2k" }],
		["missing current SKU", { skuKey: null }],
		["aspect ratio outside the Nano matrix", { aspectRatio: "2:1" }],
		["missing source", { sourceAssetId: "" }],
		["empty prompt", { prompt: "   " }],
		["invalid prompt", { prompt: 42 }],
		["unsupported background", { background: "transparent" }],
	] as const)("does not expose an invalid claimed draft: %s", async (_case, override) => {
		snapshot({ draft: { ...validDraft(), ...override } });
		await expect(request("US")).resolves.toMatchObject({ claimedDraft: null });
	});

	it("never offers a trial for an unavailable selection but still restores the owner's accepted job", async () => {
		mocks.resolveGuestCapability.mockReturnValue({
			config: { enabled: true, promotionPeriod: "launch-1" },
			snapshot: {
				version: "only-gpt",
				enabled: true,
				disabledProducts: ["image-nano-banana-2-lite", "image-minimax-h3"],
			},
		});
		await expect(request("US")).resolves.toMatchObject({
			eligible: false,
			reason: "DISABLED",
			trialAllowance: { remaining: 0 },
			claimedDraft: { productKey: "image-nano-banana-2-lite" },
		});
		snapshot({ draft: null, trialUsed: true, trialJobId: "accepted" });
		mocks.resolveGuestCapability.mockReturnValue({
			config: { enabled: true, promotionPeriod: "launch-1" },
			snapshot: { version: "closed", enabled: false, disabledProducts: [] },
		});
		await expect(request("US")).resolves.toMatchObject({
			eligible: false,
			job: { jobId: "accepted", stage: "WAITING" },
			trialAllowance: { remaining: 0 },
		});
	});

	it("withholds the owner's result and draft on a runtime shutdown", async () => {
		mocks.resolveGuestCapability.mockReturnValue({
			config: { enabled: false, promotionPeriod: "launch-1" },
		});
		snapshot({ trialJobId: "private-job", draft: validDraft() });
		await expect(request("US")).resolves.toMatchObject({
			reason: "DISABLED",
			job: null,
			claimedDraft: null,
		});
	});

	it("does not return an inaccessible job or probe another reader", async () => {
		snapshot({ trialUsed: true, trialJobId: "withdrawn" });
		mocks.job.mockResolvedValueOnce(null);
		await expect(request("US")).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.job).toHaveBeenCalledOnce();
	});

	it("rejects a principal no longer anonymous at the time of the read", async () => {
		mocks.query.mockResolvedValue([]);
		await expect(request("US")).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});
	it("returns a disabled snapshot without loading a draft", async () => {
		vi.stubEnv("GUEST_MEDIA_ENABLED", "false");
		await expect(request("US")).resolves.toMatchObject({ reason: "DISABLED", claimedDraft: null });
		expect(mocks.query).not.toHaveBeenCalled();
		expect(mocks.resolveGuestCapability).not.toHaveBeenCalled();
	});
});
