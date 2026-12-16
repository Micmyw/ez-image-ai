import { call } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ enforce: vi.fn(), lookup: vi.fn(), create: vi.fn() }));
vi.mock("@repo/auth", () => ({
	auth: {
		api: { getSession: async () => ({ user: { id: "owner" }, session: { id: "session" } }) },
	},
}));
vi.mock("@repo/database/client", () => ({ getRequestSqlDatabase: () => ({}), db: {} }));
vi.mock("@repo/database/media-editor", () => ({
	createGenerationJobTransaction: fixture.create,
	findGenerationSubmissionQuote: fixture.lookup,
	recordGrowthEvent: vi.fn(),
	unexpiredStorageReservations: () => ({}),
	effectiveMediaStorageLimit: async (_owner: unknown, maximum: bigint) => maximum,
	ensureFreeMonthlyCreditGrant: vi.fn(),
	hasMatchingFreeMonthlyCreditGrant: vi.fn(),
	findEffectivePaidSubscription: vi.fn(),
}));
vi.mock("@repo/jobs", () => ({ resolveDatabaseDispatchRoute: vi.fn() }));
vi.mock("@repo/jobs/orchestration/client", () => ({ dispatchJob: vi.fn() }));
vi.mock("@repo/logs", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../lib/rate-limit", () => ({ enforceMediaRateLimit: fixture.enforce }));

import { generationSubmissionIdentity } from "../lib/generation-submission-identity";
import { submitGeneration } from "./submit-generation";

const input = {
	productKey: "image-nano-banana-2-lite" as const,
	expectedCredits: "5",
	input: {
		kind: "text-to-image" as const,
		prompt: "A bright lamp",
		skuKey: "nano-banana-2-lite-1k" as const,
		aspectRatio: "auto" as const,
	},
	idempotencyKey: "accepted-pass-request",
	fundingSource: "IMAGE_PASS" as const,
};

describe("submit HTTP flood guard with pass replay", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		fixture.enforce.mockRejectedValue(new Error("duplicate flood token"));
		const { quoteId, fingerprint } = generationSubmissionIdentity("owner", input);
		fixture.lookup.mockResolvedValue({
			recentRejection: null,
			quote: {
				id: quoteId,
				ownerId: "owner",
				productKey: input.productKey,
				credits: 5n,
				expiresAt: new Date(0),
				inputSnapshot: { submissionFingerprint: fingerprint },
				pricingSnapshot: { fundingSource: "IMAGE_PASS" },
				continuationEventIds: [],
				job: {
					id: "accepted-job",
					idempotencyKey: input.idempotencyKey,
					parentJobId: null,
					status: "PROVIDER_RUNNING",
					version: 1,
					createdAt: new Date("2026-12-12T01:00:00Z"),
					creditsReserved: 0n,
					fundingSource: "IMAGE_PASS",
				},
			},
		});
	});
	it("counts the incoming request once before returning an accepted pass without another reservation", async () => {
		await expect(
			call(submitGeneration, input, { context: { headers: new Headers() } }),
		).resolves.toMatchObject({
			replayed: true,
			job: {
				id: "accepted-job",
				fundingSource: "IMAGE_PASS",
				creditsReserved: "0",
				imagePassUnits: 1,
			},
		});
		expect(fixture.enforce).not.toHaveBeenCalled();
		expect(fixture.lookup.mock.calls[0]?.[4]).toMatchObject({ action: "media:generation" });
		expect(fixture.lookup).toHaveBeenCalledOnce();
		expect(fixture.create).not.toHaveBeenCalled();
	});
	it("honors a flood denial before the replay lookup without settling or creating another job", async () => {
		fixture.lookup.mockRejectedValueOnce(new Error("RATE_LIMITED"));
		await expect(
			call(submitGeneration, input, { context: { headers: new Headers() } }),
		).rejects.toMatchObject({ code: "BAD_REQUEST", message: "RATE_LIMITED" });
		expect(fixture.lookup).toHaveBeenCalledOnce();
		expect(fixture.enforce).not.toHaveBeenCalled();
		expect(fixture.create).not.toHaveBeenCalled();
	});
});
