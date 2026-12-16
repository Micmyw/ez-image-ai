import { createHash, randomUUID } from "node:crypto";

import { call } from "@orpc/server";
import type { PrismaClient } from "@repo/database/generated-client";
import { runWithCloudflareFreeEligibility } from "@repo/utils/free-eligibility";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const testEnvironment = vi.hoisted(() => ({
	databaseUrl: process.env.DATABASE_URL,
	testDatabaseUrl: process.env.TEST_DATABASE_URL,
}));

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database/client", async () => {
	const connectionString = safeTestDatabaseUrl(
		testEnvironment.testDatabaseUrl,
		testEnvironment.databaseUrl,
	);
	const [{ PrismaPg }, { PrismaClient }] = await Promise.all([
		import("@prisma/adapter-pg"),
		import("@repo/database/generated-client"),
	]);
	const db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
	return { db, getSnapshotReader: () => db };
});

import { auth } from "@repo/auth";
import { db } from "@repo/database/client";

import { ensureGuestBrowserSubject } from "../lib/guest-browser";
import { getGuestEligibility } from "./get-guest-eligibility";

const client = db as PrismaClient;

describe("getGuestEligibility claimed draft database boundary", () => {
	beforeAll(async () => {
		await client.$connect();
	});

	beforeEach(async () => {
		vi.clearAllMocks();
		vi.stubEnv("GUEST_MEDIA_ENABLED", "true");
		vi.stubEnv("GUEST_PROMOTION_PERIOD", "launch-task-5");
		vi.stubEnv("BETTER_AUTH_SECRET", "test-only-guest-browser-signing-secret-32-bytes");
		await client.$executeRawUnsafe('TRUNCATE TABLE "user" CASCADE');
		vi.stubEnv("MEDIA_GENERATION_ENABLED", "true");
		vi.stubEnv("MEDIA_ENABLED_PROVIDERS", "kie");
		vi.stubEnv("MEDIA_NANO_BANANA_2_LITE_ENABLED", "true");
	});

	afterEach(() => vi.unstubAllEnvs());
	afterAll(async () => {
		await client.$disconnect();
	});

	it("loads only the completed owner's submitted Standard draft relation", async ({
		onTestFinished,
	}) => {
		const policy = await client.runtimeConfigOverride.create({
			data: {
				configKey: "media.guestGeneration.enabled",
				version: 2_026_121_502,
				value: true,
				reason: "guest eligibility",
				createdByUserId: "test:guest-eligibility",
			},
		});
		onTestFinished(async () => {
			await client.runtimeConfigOverride.delete({ where: { id: policy.id } });
		});
		const fixture = await createClaimedDraftFixture();
		const responseHeaders = new Headers();
		ensureGuestBrowserSubject(new Headers(), responseHeaders);
		const headers = new Headers({ cookie: responseHeaders.get("set-cookie")!.split(";")[0]! });
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: fixture.ownerId, isAnonymous: true },
			session: { id: `session-${fixture.ownerId}`, userId: fixture.ownerId },
		} as never);

		const read = () =>
			runWithCloudflareFreeEligibility("US", () =>
				call(getGuestEligibility, {}, { context: { headers } }),
			);
		await expect(read()).resolves.toMatchObject({
			capabilityVersion: expect.stringMatching(/^guest-v2026121502-/),
			eligible: true,
			reason: "AVAILABLE",
			trialAllowance: { limit: 1, remaining: 1, resetsAt: null },
			claimedDraft: {
				sourceAssetId: fixture.assetId,
				prompt: "Replace the background with a violet studio",
			},
		});
		const disabled = await client.runtimeConfigOverride.create({
			data: {
				configKey: "media.model.image-gpt-image-2.enabled",
				version: 2_026_121_503,
				value: false,
				reason: "temporarily disable the draft model",
				createdByUserId: "test:guest-eligibility",
			},
		});
		onTestFinished(async () => {
			await client.runtimeConfigOverride.delete({ where: { id: disabled.id } });
		});
		await expect(read()).resolves.toMatchObject({
			eligible: false,
			reason: "DISABLED",
			trialAllowance: { remaining: 0 },
			claimedDraft: { sourceAssetId: fixture.assetId },
		});
		await client.runtimeConfigOverride.update({
			where: { id: disabled.id },
			data: { active: false },
		});
		await expect(read()).resolves.toMatchObject({ eligible: true, reason: "AVAILABLE" });
		await client.runtimeConfigOverride.update({ where: { id: policy.id }, data: { value: false } });
		await expect(read()).resolves.toMatchObject({
			eligible: false,
			reason: "DISABLED",
			job: null,
			claimedDraft: null,
			trialAllowance: null,
		});
	});
});

async function createClaimedDraftFixture() {
	const suffix = randomUUID();
	const ownerId = `guest-task-5-${suffix}`;
	const assetId = `asset-task-5-${suffix}`;
	const draftId = `draft-task-5-${suffix}`;
	const now = new Date();
	const expiresAt = new Date(now.getTime() + 24 * 60 * 60_000);

	await client.user.create({
		data: {
			id: ownerId,
			name: "Guest",
			email: `${suffix}@anonymous.invalid`,
			emailVerified: false,
			isAnonymous: true,
			createdAt: now,
			updatedAt: now,
		},
	});
	await client.mediaAsset.create({
		data: {
			id: assetId,
			ownerType: "USER",
			ownerId,
			kind: "INPUT",
			status: "VERIFYING",
			retentionClass: "GUEST_TRIAL",
			deleteAfter: expiresAt,
			objectKey: `users/${ownerId}/assets/${assetId}/original.png`,
			mimeType: "image/png",
			byteSize: 1024n,
			checksum: createHash("sha256").update(assetId).digest("hex"),
			finalizedAt: now,
			verificationGeneration: 1,
			verificationAttemptCount: 1,
			verificationProvider: "test",
			verificationProviderTaskId: `moderation-${suffix}`,
			verificationRuleVersion: "media-safety-rule-v1",
			verificationPolicyVersion: "media-safety-policy-v1",
			verificationValidUntil: expiresAt,
		},
	});
	await client.assetModerationResult.create({
		data: {
			assetId,
			assetChecksum: createHash("sha256").update(assetId).digest("hex"),
			verificationGeneration: 1,
			attemptNumber: 1,
			evidenceKind: "INPUT",
			provider: "test",
			providerTaskId: `moderation-${suffix}`,
			ruleVersion: "media-safety-rule-v1",
			policyVersion: "media-safety-policy-v1",
			status: "APPROVED",
			reasonCode: "ALLOW",
			categories: {},
			rawEnvelope: {},
			validUntil: expiresAt,
		},
	});
	await client.mediaAsset.update({ where: { id: assetId }, data: { status: "READY" } });
	await client.generationDraft.create({
		data: {
			id: draftId,
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			claimTokenHash: createHash("sha256").update(draftId).digest("hex"),
			assetId,
			productKey: "image-gpt-image-2",
			inputSnapshot: {
				skuKey: "gpt-image-2-1k",
				aspectRatio: "auto",
				kind: "image-to-image",
				prompt: "Replace the background with a violet studio",
			},
			status: "SUBMITTED",
			expiresAt,
		},
	});
	await client.guestSessionBootstrap.create({
		data: {
			ownerId,
			promotionPeriod: "launch-task-5",
			claimHash: createHash("sha256").update(`claim-${suffix}`).digest("hex"),
			idempotencyKey: `bootstrap-task-5-${suffix}`,
			claimedDraftId: draftId,
			sourceAssetId: assetId,
			expiresAt,
			completedAt: now,
		},
	});

	return { assetId, ownerId };
}

function safeTestDatabaseUrl(value: string | undefined, databaseUrl: string | undefined): string {
	if (!value) throw new Error("BLOCKED_BY_ENVIRONMENT: TEST_DATABASE_URL is required");
	if (databaseUrl && value === databaseUrl) {
		throw new Error("UNSAFE_TEST_DATABASE: TEST_DATABASE_URL must not equal DATABASE_URL");
	}
	const parsed = new URL(value);
	const databaseName = parsed.pathname.slice(1).toLowerCase();
	if (
		!["localhost", "127.0.0.1", "::1"].includes(parsed.hostname) ||
		!/(^|[_-])(test|testing)([_-]|$)/.test(databaseName)
	) {
		throw new Error("UNSAFE_TEST_DATABASE: expected a disposable loopback test database");
	}
	return value;
}
