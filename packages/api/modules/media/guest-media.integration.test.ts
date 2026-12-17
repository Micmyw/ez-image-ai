import { createHash, randomUUID } from "node:crypto";

import { PrismaPg } from "@prisma/adapter-pg";
import { MEDIA_VERIFICATION_POLICY_VERSION, MEDIA_VERIFICATION_RULE_VERSION } from "@repo/ai";
import {
	getGuestEligibilitySnapshot,
	getGuestJobSnapshot,
	readGuestRuntimeSwitches,
} from "@repo/database";
import { PrismaClient } from "@repo/database/generated-client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const DATABASE_URL = process.env.DATABASE_URL;

let client: PrismaClient;
const statements: string[] = [];

describe("guest media read and grant boundary", () => {
	beforeAll(async () => {
		const database = new PrismaClient({
			adapter: new PrismaPg({ connectionString: safeTestDatabaseUrl() }),
			log: [{ emit: "event", level: "query" }],
		});
		database.$on("query", (event) => statements.push(event.query));
		client = database;
		await client.$connect();
	});

	beforeEach(async () => {
		await client.$executeRawUnsafe(
			'TRUNCATE TABLE "user", "guest_trial_entitlement", "guest_abuse_bucket", "guest_risk_budget_bucket", "outbox_event", "generation_quote" CASCADE',
		);
	});

	afterAll(async () => {
		await client?.$disconnect();
	});

	it("reads eligibility or allowance in one statement, without sharing jobs through browser receipts", async () => {
		const f = await createReadyGuestResult("eligibility");
		const browserSubjectHash = hash(f.guestId);
		const input = {
			catalogKeys: ["media.generation.enabled"],
			ownerId: f.guestId,
			promotionPeriod: f.promotionPeriod,
			now: f.now,
			browserSubjectHash,
		};
		statements.length = 0;
		await expect(getGuestEligibilitySnapshot(input, client)).resolves.toMatchObject({
			trialUsed: true,
			linkInProgress: true,
			trialJobId: f.jobId,
			activeJobId: null,
			draft: null,
		});
		expect(statements).toHaveLength(1);
		expect(statements[0]).not.toMatch(
			/"claimHash"|"claimTokenHash"|"objectKey"|"deviceHash"|"pricingSnapshot"/,
		);
		statements.length = 0;
		const allowance = (ownerId: string) =>
			readGuestRuntimeSwitches(client, [], { ownerId, browserSubjectHash });
		const used = await allowance(f.guestId);
		expect(used.trialUsed).toBe(true);
		expect(used).not.toHaveProperty("uploadWindows");
		expect(JSON.stringify(used)).not.toContain(f.jobId);
		expect(statements).toHaveLength(1);
		await expect(
			getGuestEligibilitySnapshot({ ...input, promotionPeriod: "later" }, client),
		).resolves.toMatchObject({
			trialUsed: true,
			linkInProgress: false,
			trialJobId: null,
		});
		await expect(
			getGuestEligibilitySnapshot({ ...input, ownerId: f.registeredUserId }, client),
		).resolves.toBeNull();
		const other = { ...input, ownerId: f.otherGuestId };
		await expect(allowance(other.ownerId)).resolves.toMatchObject({ trialUsed: false });
		await client.guestTrialEntitlement.create({
			data: {
				subjectKey: `browser:${browserSubjectHash}`,
				trialId: f.trialId,
				reservedJobId: f.jobId,
			},
		});
		await expect(getGuestEligibilitySnapshot(other, client)).resolves.toMatchObject({
			trialUsed: true,
			linkInProgress: false,
			trialJobId: null,
			activeJobId: null,
			draft: null,
		});
		const browserOnly = await allowance(other.ownerId);
		expect(browserOnly.trialUsed).toBe(true);
		expect(JSON.stringify(browserOnly)).not.toContain(f.jobId);
		await expect(
			getGuestEligibilitySnapshot({ ...other, browserSubjectHash: hash("other") }, client),
		).resolves.toMatchObject({ trialUsed: false });
		await client.guestTrialEntitlement.create({
			data: {
				subjectKey: `owner:${other.ownerId}`,
				trialId: "prior-campaign",
				reservedJobId: null,
			},
		});
		await expect(
			getGuestEligibilitySnapshot({ ...other, browserSubjectHash: hash("other") }, client),
		).resolves.toMatchObject({ trialUsed: true, trialJobId: null });
		await expect(
			readGuestRuntimeSwitches(client, [], {
				ownerId: other.ownerId,
				browserSubjectHash: hash("other"),
			}),
		).resolves.toMatchObject({ trialUsed: true });
	});

	it("recovers only an unused, live draft bound to this guest, asset and campaign", async ({
		onTestFinished,
	}) => {
		const f = await createReadyGuestResult("draft");
		const input = {
			ownerId: f.guestId,
			promotionPeriod: f.promotionPeriod,
			now: f.now,
			catalogKeys: [],
		};
		const policy = await client.runtimeConfigOverride.create({
			data: {
				configKey: "media.guestGeneration.enabled",
				version: 2_026_121_501,
				value: true,
				reason: "guest read test",
				createdByUserId: "test:guest-read",
			},
		});
		onTestFinished(async () => {
			await client.runtimeConfigOverride.delete({ where: { id: policy.id } });
		});
		const draft = await client.generationDraft.create({
			data: {
				ownerType: "USER",
				ownerId: f.guestId,
				submittedByUserId: f.guestId,
				claimTokenHash: hash(f.inputAssetId),
				assetId: f.inputAssetId,
				productKey: "image-gpt-image-2",
				inputSnapshot: {
					kind: "image-to-image",
					skuKey: "gpt-image-2-1k",
					aspectRatio: "auto",
					prompt: "Violet",
					privateValue: "hidden",
				},
				status: "SUBMITTED",
				expiresAt: f.expiresAt,
			},
		});
		const bootstrap = await client.guestSessionBootstrap.create({
			data: {
				ownerId: f.guestId,
				promotionPeriod: f.promotionPeriod,
				claimHash: hash(f.trialId),
				idempotencyKey: f.inputAssetId,
				claimedDraftId: draft.id,
				sourceAssetId: f.inputAssetId,
				createdAt: f.now,
				completedAt: f.now,
				expiresAt: f.expiresAt,
			},
		});
		const read = () => getGuestEligibilitySnapshot(input, client);
		statements.length = 0;
		expect((await read())?.draft).toEqual({
			sourceAssetId: f.inputAssetId,
			productKey: "image-gpt-image-2",
			prompt: "Violet",
			skuKey: "gpt-image-2-1k",
			aspectRatio: "auto",
			background: null,
		});
		expect(statements).toHaveLength(1);
		await expect(
			getGuestEligibilitySnapshot({ ...input, ownerId: f.otherGuestId }, client),
		).resolves.toMatchObject({ draft: null });
		await expect(
			getGuestEligibilitySnapshot({ ...input, promotionPeriod: "later" }, client),
		).resolves.toMatchObject({ draft: null });
		await expect(
			getGuestEligibilitySnapshot({ ...input, now: f.expiresAt }, client),
		).resolves.toMatchObject({ draft: null });
		const baseline = {
			ownerId: f.guestId,
			submittedByUserId: f.guestId,
			assetId: f.inputAssetId,
			productKey: "image-gpt-image-2",
			status: "SUBMITTED" as const,
			expiresAt: f.expiresAt,
		};
		for (const change of [
			{ productKey: "image-fast" },
			{ ownerId: f.otherGuestId },
			{ submittedByUserId: f.otherGuestId },
			{ assetId: f.outputAssetId },
			{ status: "ACTIVE" as const },
			{ expiresAt: new Date(0) },
		]) {
			await client.generationDraft.update({
				where: { id: draft.id },
				data: { ...baseline, ...change },
			});
			await expect(read()).resolves.toMatchObject({ draft: null });
		}
		await client.generationDraft.update({ where: { id: draft.id }, data: baseline });
		await client.guestSessionBootstrap.update({
			where: { id: bootstrap.id },
			data: { ownerId: null, completedAt: null },
		});
		await expect(read()).resolves.toMatchObject({ draft: null });
		await client.guestSessionBootstrap.update({
			where: { id: bootstrap.id },
			data: { ownerId: f.guestId, completedAt: f.now },
		});
		await client.guestMediaTrial.update({
			where: { id: f.trialId },
			data: { sourceBootstrapId: bootstrap.id },
		});
		await expect(read()).resolves.toMatchObject({ draft: null });
	});

	it("projects only the private signing fields for the exact approved guest owner", async () => {
		const fixture = await createReadyGuestResult("snapshot");
		statements.length = 0;
		const snapshot = await getGuestJobSnapshot(
			{
				ownerId: fixture.guestId,
				jobId: fixture.jobId,
				now: fixture.now,
				verification: currentVerification(),
			},
			client,
		);

		expect(statements).toHaveLength(1);
		expect(statements[0]).not.toMatch(/"pricingSnapshot"|"sourceUrl"|"deviceHash"/);
		expect(snapshot).toMatchObject({
			jobId: fixture.jobId,
			stage: "READY",
			approvedResult: {
				id: fixture.outputAssetId,
				objectKey: expect.stringMatching(/watermarked\.png$/),
			},
			trialConsumed: true,
			linkReady: false,
			inputPrompt: "Violet",
		});
		expect(Object.keys(snapshot ?? {}).sort()).toEqual(
			[
				"jobId",
				"stage",
				"projectedDispatchAt",
				"estimateExpiresAt",
				"resultExpiresAt",
				"approvedResult",
				"trialConsumed",
				"linkReady",
				"inputPrompt",
			].sort(),
		);
		await expect(
			getGuestJobSnapshot(
				{
					ownerId: fixture.otherGuestId,
					jobId: fixture.jobId,
					now: fixture.now,
					verification: currentVerification(),
				},
				client,
			),
		).resolves.toBeNull();
	});

	it("returns no result asset id for a non-ready, expired, or non-watermarked output", async () => {
		const fixture = await createReadyGuestResult("snapshot-output-fence", {
			outputVerificationLifetimeMs: 60_000,
		});

		await client.mediaAsset.update({
			where: { id: fixture.outputAssetId },
			data: { status: "VERIFYING" },
		});
		await expect(
			getGuestJobSnapshot(
				{
					ownerId: fixture.guestId,
					jobId: fixture.jobId,
					now: fixture.now,
					verification: currentVerification(),
				},
				client,
			),
		).resolves.toMatchObject({ approvedResult: null });

		await client.mediaAsset.update({
			where: { id: fixture.outputAssetId },
			data: {
				status: "READY",
				watermarkVersion: null,
				watermarkedAt: null,
				cleanStagingDeletedAt: null,
			},
		});
		await expect(
			getGuestJobSnapshot(
				{
					ownerId: fixture.guestId,
					jobId: fixture.jobId,
					now: fixture.now,
					verification: currentVerification(),
				},
				client,
			),
		).resolves.toMatchObject({ approvedResult: null });

		await client.mediaAsset.update({
			where: { id: fixture.outputAssetId },
			data: {
				watermarkVersion: "ezpic-watermark-v1",
				watermarkedAt: fixture.now,
				cleanStagingDeletedAt: fixture.now,
			},
		});
		await expect(
			getGuestJobSnapshot(
				{
					ownerId: fixture.guestId,
					jobId: fixture.jobId,
					now: fixture.outputVerificationExpiresAt,
					verification: currentVerification(),
				},
				client,
			),
		).resolves.toMatchObject({ approvedResult: null });
		await expect(
			getGuestJobSnapshot(
				{
					ownerId: fixture.guestId,
					jobId: fixture.jobId,
					now: fixture.expiresAt,
					verification: currentVerification(),
				},
				client,
			),
		).resolves.toMatchObject({
			stage: "EXPIRED",
			approvedResult: null,
			linkReady: false,
		});
	});

	it.each([
		["provider", { provider: "stale-provider" }],
		["rule", { ruleVersion: "stale-rule" }],
		["policy", { policyVersion: "stale-policy" }],
	] as const)(
		"does not disclose READY when the approved %s boundary is stale",
		async (_case, verification) => {
			const fixture = await createReadyGuestResult(`snapshot-stale-${_case}`, {
				outputVerification: verification,
			});

			await expect(
				getGuestJobSnapshot(
					{
						ownerId: fixture.guestId,
						jobId: fixture.jobId,
						now: fixture.now,
						verification: currentVerification(),
					},
					client,
				),
			).resolves.toMatchObject({ stage: "FINISHING", approvedResult: null });
		},
	);

	it("does not disclose READY when the latest moderation evidence is non-approved", async () => {
		const fixture = await createReadyGuestResult("snapshot-latest-rejected");
		await client.assetModerationResult.create({
			data: {
				assetId: fixture.outputAssetId,
				assetChecksum: hash(`output:snapshot-latest-rejected`),
				verificationGeneration: 2,
				attemptNumber: 1,
				evidenceKind: "OUTPUT",
				provider: "test",
				providerTaskId: `moderation-rejected-${fixture.outputAssetId}`,
				ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
				policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
				status: "REJECTED",
				reasonCode: "POLICY_REJECTED",
				categories: {},
				rawEnvelope: {},
				validUntil: fixture.expiresAt,
			},
		});

		await expect(
			getGuestJobSnapshot(
				{
					ownerId: fixture.guestId,
					jobId: fixture.jobId,
					now: fixture.now,
					verification: currentVerification(),
				},
				client,
			),
		).resolves.toMatchObject({ stage: "FINISHING", approvedResult: null });
	});

	it("authorizes only the exact approved watermarked guest output", async () => {
		const fixture = await createReadyGuestResult("anonymous-access");
		const verification = currentVerification();
		statements.length = 0;
		await expect(
			getGuestJobSnapshot(
				{
					ownerId: fixture.guestId,
					jobId: fixture.jobId,
					assetId: fixture.outputAssetId,
					now: fixture.now,
					verification,
				},
				client,
			),
		).resolves.toMatchObject({
			approvedResult: { id: fixture.outputAssetId, deleteAfter: fixture.expiresAt },
		});
		expect(statements).toHaveLength(1);
		await expect(
			getGuestJobSnapshot(
				{
					ownerId: fixture.otherGuestId,
					jobId: fixture.jobId,
					assetId: fixture.outputAssetId,
					now: fixture.now,
					verification,
				},
				client,
			),
		).resolves.toBeNull();
		await expect(
			getGuestJobSnapshot(
				{
					ownerId: fixture.guestId,
					jobId: fixture.jobId,
					assetId: fixture.inputAssetId,
					now: fixture.now,
					verification,
				},
				client,
			),
		).resolves.toBeNull();
	});

	it("keeps a registered grant exact, expiry-bounded, and out of registered ownership", async () => {
		const fixture = await createReadyGuestResult("registered-grant");
		const verification = currentVerification();

		statements.length = 0;
		await expect(
			getGuestJobSnapshot(
				{
					registeredUserId: fixture.registeredUserId,
					jobId: fixture.jobId,
					now: fixture.now,
					verification: currentVerification(),
				},
				client,
			),
		).resolves.toMatchObject({ jobId: fixture.jobId, stage: "READY" });
		expect(statements).toHaveLength(1);
		await expect(
			getGuestJobSnapshot(
				{
					registeredUserId: fixture.otherGuestId,
					jobId: fixture.jobId,
					now: fixture.now,
					verification,
				},
				client,
			),
		).resolves.toBeNull();
		await expect(
			getGuestJobSnapshot(
				{
					registeredUserId: fixture.registeredUserId,
					jobId: fixture.jobId,
					now: fixture.expiresAt,
					verification,
				},
				client,
			),
		).resolves.toBeNull();
		statements.length = 0;
		await expect(
			getGuestJobSnapshot(
				{
					registeredUserId: fixture.registeredUserId,
					jobId: fixture.jobId,
					assetId: fixture.inputAssetId,
					now: fixture.now,
					verification,
				},
				client,
			),
		).resolves.toBeNull();
		expect(statements).toHaveLength(1);
		await expect(
			getGuestJobSnapshot(
				{
					registeredUserId: fixture.registeredUserId,
					jobId: "other",
					assetId: fixture.outputAssetId,
					now: fixture.now,
					verification,
				},
				client,
			),
		).resolves.toBeNull();
		await expect(
			getGuestJobSnapshot(
				{
					registeredUserId: fixture.registeredUserId,
					jobId: fixture.jobId,
					assetId: fixture.outputAssetId,
					now: fixture.now,
					verification,
				},
				client,
			),
		).resolves.toMatchObject({
			approvedResult: {
				id: fixture.outputAssetId,
				resultExpiresAt: fixture.expiresAt,
				guestGrantId: expect.any(String),
			},
		});
		await expect(
			getGuestJobSnapshot(
				{
					registeredUserId: fixture.registeredUserId,
					jobId: fixture.jobId,
					assetId: fixture.outputAssetId,
					now: fixture.expiresAt,
					verification,
				},
				client,
			),
		).resolves.toBeNull();
		await expect(
			Promise.all([
				client.generationJob.count({ where: { ownerId: fixture.registeredUserId } }),
				client.mediaAsset.count({ where: { ownerId: fixture.registeredUserId } }),
			]),
		).resolves.toEqual([0, 0]);
	});

	it("rejects a registered snapshot when a still-live grant has another trial or expiry", async () => {
		const fixture = await createReadyGuestResult("snapshot-owner");
		const other = await createReadyGuestResult("snapshot-other");
		const read = () =>
			getGuestJobSnapshot(
				{
					registeredUserId: fixture.registeredUserId,
					jobId: fixture.jobId,
					now: fixture.now,
					verification: currentVerification(),
				},
				client,
			);
		const where = {
			guestJobId_registeredUserId: {
				guestJobId: fixture.jobId,
				registeredUserId: fixture.registeredUserId,
			},
		};
		await client.guestResultAccessGrant.update({
			where,
			data: { expiresAt: new Date(fixture.expiresAt.getTime() - 1) },
		});
		await expect(read()).resolves.toBeNull();
		await client.guestResultAccessGrant.update({
			where,
			data: { expiresAt: fixture.expiresAt, trialId: other.trialId },
		});
		await expect(read()).resolves.toBeNull();
	});

	async function createReadyGuestResult(
		label: string,
		options: {
			outputVerificationLifetimeMs?: number;
			outputVerification?: Partial<{
				provider: string;
				ruleVersion: string;
				policyVersion: string;
			}>;
		} = {},
	) {
		const suffix = `${label}-${randomUUID()}`;
		const now = new Date();
		const expiresAt = new Date(now.getTime() + 24 * 60 * 60_000);
		const outputVerificationExpiresAt = new Date(
			now.getTime() + (options.outputVerificationLifetimeMs ?? 24 * 60 * 60_000),
		);
		const guestId = `guest-${suffix}`;
		const otherGuestId = `other-${suffix}`;
		const registeredUserId = `registered-${suffix}`;
		const inputAssetId = `input-${suffix}`;
		const outputAssetId = `output-${suffix}`;
		const inputChecksum = hash(`input:${suffix}`);
		const outputChecksum = hash(`output:${suffix}`);
		const trialId = `trial-${suffix}`;
		const quoteId = `quote-${suffix}`;
		const jobId = `job-${suffix}`;
		const sourceSessionHash = hash(`session:${suffix}`);
		const deviceHash = hash(`device:${suffix}`);

		await client.user.createMany({
			data: [
				user(guestId, true, now),
				user(otherGuestId, true, now),
				user(registeredUserId, false, now),
			],
		});
		await createReadyAsset({
			id: inputAssetId,
			ownerId: guestId,
			kind: "INPUT",
			checksum: inputChecksum,
			expiresAt,
			watermarked: false,
		});
		await client.guestMediaTrial.create({
			data: {
				id: trialId,
				ownerId: guestId,
				promotionPeriod: `period-${suffix}`,
				eligibility: "CONSUMED",
				sponsorCredits: 5n,
				sourceAssetId: inputAssetId,
				sourceSessionHash,
				deviceHash,
				ipHash: hash(`ip:${suffix}`),
				subnetHash: hash(`subnet:${suffix}`),
				capabilityVersion: "guest-v7",
				idempotencyFingerprint: hash(`idempotency:${suffix}`),
				abuseEvidenceExpiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60_000),
				frozenQuotedRiskMicros: 3500n,
				riskState: "COMMITTED",
				providerBoundaryAt: now,
				projectedDispatchAt: now,
				estimateExpiresAt: new Date(now.getTime() + 60_000),
				consumedAt: now,
				expiresAt,
			},
		});
		await client.generationQuote.create({
			data: {
				id: quoteId,
				ownerType: "USER",
				ownerId: guestId,
				submittedByUserId: guestId,
				productKey: "image-fast",
				catalogVersion: "catalog-v1",
				pricingVersion: "pricing-v1",
				credits: 4n,
				costMicros: 3500n,
				inputSnapshot: { kind: "image-to-image", sourceAssetId: inputAssetId, prompt: "Violet" },
				pricingSnapshot: {},
				moderationDecision: "ALLOW",
				moderationProvider: "test",
				moderationRuleVersion: "text-safety-2026-08-14.1",
				moderationReasonCode: "ALLOW",
				inputFingerprint: hash(`quote:${suffix}`),
				expiresAt,
			},
		});
		await client.generationJob.create({
			data: {
				id: jobId,
				ownerType: "USER",
				ownerId: guestId,
				submittedByUserId: guestId,
				quoteId,
				idempotencyKey: `guest-result-${suffix}`,
				productKey: "image-fast",
				catalogVersion: "catalog-v1",
				pricingVersion: "pricing-v1",
				creditsReserved: 4n,
				inputSnapshot: { kind: "image-to-image", sourceAssetId: inputAssetId, prompt: "Violet" },
				pricingSnapshot: {},
				status: "SUCCEEDED",
				serviceClass: "GUEST_SLOW",
				dispatchEligibleAt: now,
				guestTrialId: trialId,
				terminalAt: now,
			},
		});
		await client.guestMediaTrial.update({
			where: { id: trialId },
			data: { consumedJobId: jobId, terminalAt: now, linkedAt: now },
		});
		await createReadyAsset({
			id: outputAssetId,
			ownerId: guestId,
			kind: "OUTPUT",
			checksum: outputChecksum,
			expiresAt,
			verificationExpiresAt: outputVerificationExpiresAt,
			verification: options.outputVerification,
			watermarked: true,
		});
		await client.generationJobAsset.createMany({
			data: [
				{ jobId, assetId: inputAssetId, assetChecksum: inputChecksum, role: "INPUT", position: 0 },
				{
					jobId,
					assetId: outputAssetId,
					assetChecksum: outputChecksum,
					role: "OUTPUT",
					position: 0,
				},
			],
		});
		await client.guestLinkIntent.create({
			data: {
				trialId,
				anonymousOwnerId: guestId,
				promotionPeriod: `period-${suffix}`,
				sourceSessionHash,
				deviceHash,
				returnPath: "/try",
				state: "LINKED",
				tokenHash: hash(`link:${suffix}`),
				idempotencyKey: `link-${suffix}`,
				registeredUserId,
				createdAt: now,
				expiresAt,
				linkedAt: now,
			},
		});
		await client.guestResultAccessGrant.create({
			data: {
				trialId,
				guestJobId: jobId,
				registeredUserId,
				grantTokenHash: hash(`grant:${suffix}`),
				createdAt: now,
				expiresAt,
			},
		});
		return {
			trialId,
			promotionPeriod: `period-${suffix}`,
			now,
			expiresAt,
			guestId,
			otherGuestId,
			registeredUserId,
			inputAssetId,
			outputAssetId,
			jobId,
			outputVerificationExpiresAt,
		};
	}

	async function createReadyAsset(input: {
		id: string;
		ownerId: string;
		kind: "INPUT" | "OUTPUT";
		checksum: string;
		expiresAt: Date;
		verificationExpiresAt?: Date;
		verification?: Partial<{
			provider: string;
			ruleVersion: string;
			policyVersion: string;
		}>;
		watermarked: boolean;
	}) {
		const verificationExpiresAt = input.verificationExpiresAt ?? input.expiresAt;
		const verification = {
			provider: input.verification?.provider ?? "test",
			ruleVersion: input.verification?.ruleVersion ?? MEDIA_VERIFICATION_RULE_VERSION,
			policyVersion: input.verification?.policyVersion ?? MEDIA_VERIFICATION_POLICY_VERSION,
		};
		await client.mediaAsset.create({
			data: {
				id: input.id,
				ownerType: "USER",
				ownerId: input.ownerId,
				kind: input.kind,
				status: "VERIFYING",
				retentionClass: "GUEST_TRIAL",
				deleteAfter: input.expiresAt,
				objectKey: `users/${input.ownerId}/assets/${input.id}/watermarked.png`,
				mimeType: "image/png",
				byteSize: 1024n,
				checksum: input.checksum,
				finalizedAt: new Date(),
				verificationGeneration: 1,
				verificationAttemptCount: 1,
				verificationProvider: verification.provider,
				verificationProviderTaskId: `moderation-${input.id}`,
				verificationRuleVersion: verification.ruleVersion,
				verificationPolicyVersion: verification.policyVersion,
				verificationValidUntil: verificationExpiresAt,
				...(input.watermarked
					? {
							watermarkVersion: "ezpic-watermark-v1",
							watermarkedAt: new Date(),
							cleanStagingDeletedAt: new Date(),
						}
					: {}),
			},
		});
		await client.assetModerationResult.create({
			data: {
				assetId: input.id,
				assetChecksum: input.checksum,
				verificationGeneration: 1,
				attemptNumber: 1,
				evidenceKind: input.kind,
				provider: verification.provider,
				providerTaskId: `moderation-${input.id}`,
				ruleVersion: verification.ruleVersion,
				policyVersion: verification.policyVersion,
				status: "APPROVED",
				reasonCode: "ALLOW",
				categories: {},
				rawEnvelope: {},
				validUntil: verificationExpiresAt,
			},
		});
		await client.mediaAsset.update({
			where: { id: input.id },
			data: { status: "READY" },
		});
	}
});

function user(id: string, isAnonymous: boolean, now: Date) {
	return {
		id,
		name: isAnonymous ? "Guest" : "Registered",
		email: `${id}@example.test`,
		emailVerified: !isAnonymous,
		isAnonymous,
		createdAt: now,
		updatedAt: now,
	};
}

function currentVerification() {
	return {
		provider: "test",
		ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
		policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
	};
}

function hash(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function safeTestDatabaseUrl(): string {
	if (!TEST_DATABASE_URL) throw new Error("BLOCKED_BY_ENVIRONMENT: TEST_DATABASE_URL is required");
	if (DATABASE_URL && TEST_DATABASE_URL === DATABASE_URL) {
		throw new Error("UNSAFE_TEST_DATABASE: TEST_DATABASE_URL must not equal DATABASE_URL");
	}
	const parsed = new URL(TEST_DATABASE_URL);
	const databaseName = parsed.pathname.slice(1).toLowerCase();
	if (
		!["localhost", "127.0.0.1", "::1"].includes(parsed.hostname) ||
		!/(^|[_-])(test|testing)([_-]|$)/.test(databaseName)
	) {
		throw new Error("UNSAFE_TEST_DATABASE: expected a disposable loopback test database");
	}
	return TEST_DATABASE_URL;
}
