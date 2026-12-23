import { call } from "@orpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database/client", () => ({
	db: {},
	getSnapshotReader: () => "reader",
}));
vi.mock("@repo/database/video-retail-eligibility", () => ({
	readVideoCatalogEligibility: vi.fn(),
	videoEligibility: vi.fn(),
}));
vi.mock("@repo/database/video-v1", () => ({ createVideoQuoteRecord: vi.fn() }));
vi.mock("@repo/jobs/video-v1/admission", () => ({
	createVideoJob: vi.fn(),
	getVideoPublicState: vi.fn(),
	listVideoPublicStates: vi.fn(),
	requireVideoAdmission: vi.fn(),
}));
vi.mock("@repo/jobs/video-v1/workflow-binding", () => ({
	getVideoWorkflowReadinessBindings: () => ({
		workflow: true,
		r2: true,
		hyperdrive: true,
		uploadCors: true,
	}),
}));
vi.mock("../media/lib/plan-entitlement", () => ({ loadUserPlanEntitlement: vi.fn() }));
vi.mock("../media/lib/rate-limit", () => ({ enforceMediaRateLimit: vi.fn() }));
vi.mock("../media/lib/storage-limits", () => ({ maximumMediaStorageBytes: vi.fn() }));
vi.mock("./playback", () => ({ createVideoPlayback: vi.fn() }));
vi.mock("./uploads", () => ({ createVideoUpload: vi.fn(), completeVideoUpload: vi.fn() }));
vi.mock("./catalog", () => ({
	buildVideoCatalogModels: vi.fn(),
	hasAvailableVideoModel: vi.fn(() => true),
}));

import { auth } from "@repo/auth";
import { VIDEO_RETAIL_PRICE_VERSION } from "@repo/config/video-pricing.server";
import {
	readVideoCatalogEligibility,
	videoEligibility,
} from "@repo/database/video-retail-eligibility";

import { loadUserPlanEntitlement } from "../media/lib/plan-entitlement";
import { buildVideoCatalogModels, hasAvailableVideoModel } from "./catalog";
import { editorVideoAvailability, videoCatalogPolicy } from "./navigation";
import { videoV1Router } from "./router";

const context = { context: { headers: new Headers() } };
afterEach(() => vi.unstubAllEnvs());
beforeEach(() => {
	vi.clearAllMocks();
	vi.stubEnv("VIDEO_V1_ENABLED", "true");
	vi.stubEnv("VIDEO_V1_ACCESS", "authenticated");
	vi.stubEnv("VIDEO_RETAIL_PRICE_ACCEPTED_VERSION", VIDEO_RETAIL_PRICE_VERSION);
	vi.mocked(auth.api.getSession).mockResolvedValue({
		user: { id: "owner-a", role: "user", isAnonymous: false },
		session: { id: "session" },
	} as never);
	vi.mocked(readVideoCatalogEligibility).mockResolvedValue({
		disabledKeys: new Set(["media.model.video-kling-2-6-v1.enabled"]),
		eligibility: {
			version: "video-annual-eligibility-2026-10-08.1",
			ownerId: "owner-a",
			audience: "annual",
			planKey: "creator",
			subscriptionId: "subscription",
			validUntil: "2026-10-09T00:00:00Z",
		},
	});
});

describe("video navigation read", () => {
	it("returns availability and qualification expiry without building the full price table", async () => {
		const result = await call(videoV1Router.availability, undefined, context);
		expect(result).toEqual({ available: true, pricingValidUntil: "2026-10-09T00:00:00Z" });
		expect(hasAvailableVideoModel).toHaveBeenCalledWith(
			process.env,
			{ workflow: true, r2: true, hyperdrive: true, uploadCors: true },
			true,
			new Set(["media.model.video-kling-2-6-v1.enabled"]),
			expect.objectContaining({ audience: "annual" }),
		);
		expect(readVideoCatalogEligibility).toHaveBeenCalledExactlyOnceWith(
			{
				ownerId: "owner-a",
				checkEligibility: true,
				catalogKeys: expect.arrayContaining([
					"media.generation.enabled",
					"media.video.enabled",
					"media.video.authenticated.enabled",
					"media.model.video-kling-2-6-v1.enabled",
				]),
			},
			"reader",
		);
		expect(buildVideoCatalogModels).not.toHaveBeenCalled();
		expect(loadUserPlanEntitlement).not.toHaveBeenCalled();
	});
	it("keeps administrator access separate from the customer switch", () => {
		const admin = videoCatalogPolicy({ id: "owner-a", role: "admin" });
		expect(admin.query.catalogKeys).toContain("media.video.enabled");
		expect(admin.query.catalogKeys).not.toContain("media.video.authenticated.enabled");
		const policy = videoCatalogPolicy({ id: "owner-a", role: "user" });
		expect(
			editorVideoAvailability(policy, {
				ownerId: "owner-a",
				now: new Date(),
				subscription: null,
				disabledKeys: new Set(["media.video.authenticated.enabled"]),
			}),
		).toEqual({ available: false });
	});
	it("uses an owner-bound editor snapshot and the same pricing and readiness checks", async () => {
		const policy = videoCatalogPolicy({ id: "owner-a", role: "user" });
		const snapshot = {
			ownerId: "owner-a",
			now: new Date(),
			disabledKeys: new Set(["media.model.video-kling-2-6-v1.enabled"]),
			subscription: null,
		};
		vi.mocked(videoEligibility).mockReturnValue({
			version: "video-annual-eligibility-2026-10-08.1",
			ownerId: "owner-a",
			audience: "standard",
			subscriptionId: null,
			planKey: null,
			validUntil: null,
		});
		expect(editorVideoAvailability(policy, snapshot)).toEqual({
			available: true,
			pricingValidUntil: null,
		});
		expect(videoEligibility).toHaveBeenCalledExactlyOnceWith("owner-a", null, snapshot.now);
		expect(hasAvailableVideoModel).toHaveBeenCalledWith(
			process.env,
			policy.bindings,
			true,
			snapshot.disabledKeys,
			expect.objectContaining({ audience: "standard" }),
		);
		vi.mocked(hasAvailableVideoModel).mockReturnValueOnce(false);
		expect(editorVideoAvailability(policy, snapshot).available).toBe(false);
		expect(editorVideoAvailability(policy, undefined)).toEqual({ available: false });
		expect(editorVideoAvailability(policy, { ...snapshot, ownerId: "other" })).toEqual({
			available: false,
		});
		vi.stubEnv("VIDEO_V1_ACCESS", "internal");
		const closed = videoCatalogPolicy({ id: "owner-a", role: "user" });
		expect(closed.query.catalogKeys).toEqual([]);
		expect(editorVideoAvailability(closed, snapshot)).toEqual({ available: false });
		expect(hasAvailableVideoModel).toHaveBeenCalledTimes(2);
		expect(readVideoCatalogEligibility).not.toHaveBeenCalled();
		expect(buildVideoCatalogModels).not.toHaveBeenCalled();
	});
	it("isolates invalid video price settings from the editor account and skips a closed catalog read", async () => {
		vi.stubEnv("VIDEO_RETAIL_PRICE_ACCEPTED_VERSION", "unknown-price");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const policy = videoCatalogPolicy({ id: "owner-a" });
			expect(
				editorVideoAvailability(policy, {
					ownerId: "owner-a",
					now: new Date(),
					disabledKeys: new Set(),
					subscription: null,
				}),
			).toEqual({ available: false });
			expect(warn).toHaveBeenCalledWith("editor_video_unavailable", "Error");
			expect(hasAvailableVideoModel).not.toHaveBeenCalled();
			expect(videoEligibility).not.toHaveBeenCalled();
			vi.stubEnv("VIDEO_V1_ENABLED", "false");
			vi.mocked(readVideoCatalogEligibility).mockResolvedValueOnce({
				disabledKeys: new Set(),
				eligibility: undefined,
			});
			vi.mocked(hasAvailableVideoModel).mockReturnValueOnce(false);
			await expect(call(videoV1Router.availability, undefined, context)).resolves.toEqual({
				available: false,
			});
			expect(readVideoCatalogEligibility).toHaveBeenCalledExactlyOnceWith(
				{ ownerId: "owner-a", catalogKeys: [], checkEligibility: false },
				"reader",
			);
		} finally {
			warn.mockRestore();
		}
	});
	it.each([null, { user: { id: "guest", isAnonymous: true }, session: { id: "guest" } }])(
		"rejects an unauthenticated or anonymous caller",
		async (session) => {
			vi.mocked(auth.api.getSession).mockResolvedValue(session as never);
			await expect(call(videoV1Router.availability, undefined, context)).rejects.toMatchObject({
				code: "UNAUTHORIZED",
			});
			expect(readVideoCatalogEligibility).not.toHaveBeenCalled();
			expect(hasAvailableVideoModel).not.toHaveBeenCalled();
		},
	);
});
