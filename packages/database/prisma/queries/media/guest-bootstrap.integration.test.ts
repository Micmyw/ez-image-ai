import { randomUUID } from "node:crypto";

import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createSnapshotReader } from "../../client";
import { PrismaClient } from "../../generated/client";
import { requestSql } from "../../request-sql";
import {
	canRecoverGuestDraftClaim,
	claimGuestGenerationDraftTransaction,
	finalizeGuestDraftFromReadyUploadTransaction,
} from "./drafts";
import {
	acquireGuestBootstrapPrincipalLease,
	bindGuestBootstrapPrincipalLease,
	cleanupGuestBootstrapPrincipalLease,
	consumeGuestBootstrap,
	createGuestMediaUploadIntentTransaction,
} from "./guest-bootstrap";
import { GUEST_PRINCIPAL_CAPACITY_CONFIG_KEY } from "./guest-capacity";
import {
	readGuestUploadReview,
	readGuestRuntimeSwitches,
	resolveGuestRuntimeConfigOverride,
} from "./guest-runtime";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const DATABASE_URL = process.env.DATABASE_URL;
const TEST_MAXIMUM_OUTSTANDING_BOOTSTRAPS = Number.MAX_SAFE_INTEGER;

let client: PrismaClient;
let principalClient: PrismaClient;
const createdBootstrapIds: string[] = [];
const createdDraftIds: string[] = [];
const createdUserIds: string[] = [];

async function waitForDatabaseLockWaiters(expectedCount: number) {
	const deadline = Date.now() + 5_000;
	while (Date.now() < deadline) {
		const [result] = await client.$queryRaw<Array<{ count: bigint }>>`
			SELECT COUNT(*)::bigint AS "count"
			FROM pg_stat_activity
			WHERE datname = current_database()
				AND pid <> pg_backend_pid()
				AND wait_event_type = 'Lock'
		`;
		if (Number(result?.count ?? 0n) >= expectedCount) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error(`Timed out waiting for ${expectedCount} database lock waiters`);
}

describe("guest bootstrap consumption", () => {
	beforeAll(() => {
		const connectionString = safeTestDatabaseUrl();
		client = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
		principalClient = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
	});

	it("uses identical browser and model switch projections on a direct snapshot", async ({
		onTestFinished,
	}) => {
		const reader = createSnapshotReader(safeTestDatabaseUrl());
		onTestFinished(() => reader.$disconnect());
		const keys = ["media.generation.enabled", "media.model.image-gpt-2.enabled"];
		const lookup = { browserSubjectHash: randomUUID() };
		const expected = await readGuestRuntimeSwitches(client, keys, lookup);
		expect(expected.trialUsed).toBe(false);
		await expect(readGuestRuntimeSwitches(reader, keys, lookup)).resolves.toEqual(expected);
	});

	afterAll(async () => {
		if (createdBootstrapIds.length) {
			await client.guestSessionBootstrap.deleteMany({ where: { id: { in: createdBootstrapIds } } });
		}
		if (createdDraftIds.length) {
			await client.generationDraft.deleteMany({ where: { id: { in: createdDraftIds } } });
		}
		if (createdUserIds.length) {
			await client.user.deleteMany({ where: { id: { in: createdUserIds } } });
		}
		await Promise.all([client?.$disconnect(), principalClient?.$disconnect()]);
	});

	it("reads current guest policy, original activation and active model stops in one snapshot", async () => {
		await client.$transaction(async (tx) => {
			await tx.$executeRaw`CREATE TEMP TABLE runtime_config_override (
				"configKey" text, version int, "createdAt" timestamptz DEFAULT now(), value jsonb,
				active boolean DEFAULT true, "revertedAt" timestamptz
			) ON COMMIT DROP`;
			const guest = "media.guestGeneration.enabled";
			const product = "media.model.image-gpt-image-2.enabled";
			const keys = ["media.generation.enabled", product];
			const metadata = JSON.stringify({
				enabled: true,
				abuseHmacInitialActivation: true,
				abuseHmacKeyVersion: "first",
				abuseHmacKeyIdentity: "a".repeat(64),
			});
			await tx.$executeRaw`INSERT INTO runtime_config_override ("configKey",version,value,active)
				VALUES (${product},2,'false',true), ('media.generation.enabled',3,'false',false),
				('unrelated',4,'false',true)`;
			expect(await readGuestRuntimeSwitches(tx, keys)).toEqual({
				override: null,
				disabledKeys: [product],
			});
			await tx.$executeRaw`INSERT INTO runtime_config_override ("configKey",version,value)
				VALUES (${guest},5,${metadata}::jsonb)`;
			expect(await resolveGuestRuntimeConfigOverride(tx)).toMatchObject({
				version: 5,
				abuseHmacInitialActivation: true,
			});
			await tx.$executeRaw`UPDATE runtime_config_override SET "revertedAt"=now(), active=false WHERE version=5`;
			await tx.$executeRaw`INSERT INTO runtime_config_override ("configKey",version,value)
				VALUES (${guest},6,${metadata}::jsonb),('media.generation.enabled',7,'false')`;
			await tx.$executeRaw`CREATE TEMPORARY TABLE guest_trial_entitlement
				(LIKE public.guest_trial_entitlement INCLUDING ALL) ON COMMIT DROP`;
			const browserSubjectHash = "a".repeat(64);
			expect((await readGuestRuntimeSwitches(tx, keys, { browserSubjectHash })).trialUsed).toBe(
				false,
			);
			await tx.$executeRaw`INSERT INTO pg_temp.guest_trial_entitlement ("subjectKey","trialId")
				VALUES (${"browser:" + browserSubjectHash}, 'receipt')`;
			expect((await readGuestRuntimeSwitches(tx, keys, { browserSubjectHash })).trialUsed).toBe(
				true,
			);
			const changed = await readGuestRuntimeSwitches(tx, keys);
			expect(changed).not.toHaveProperty("trialUsed");
			expect(changed.override).toMatchObject({ version: 6, abuseHmacInitialActivation: false });
			expect(changed.disabledKeys.sort()).toEqual(keys);
		});
	});

	it("returns policy only at decision and bounds verification retry hints", async () => {
		const fixture = await createReadyGuestUploadFixture(`review-time-${randomUUID()}`);
		await client.$transaction(async (tx) => {
			await tx.$executeRaw`CREATE TEMP TABLE runtime_config_override (
				"configKey" text, version int, "createdAt" timestamptz DEFAULT now(), value jsonb,
				active boolean DEFAULT true, "revertedAt" timestamptz
			) ON COMMIT DROP`;
			const key = "media.generation.enabled";
			await tx.$executeRaw`INSERT INTO runtime_config_override ("configKey",version,value)
				VALUES (${key},1,'false'), ('media.guestGeneration.enabled',2,'true')`;
			await expect(readGuestUploadReview(fixture, tx, [key])).resolves.toMatchObject({
				state: "DECIDED",
				switches: { disabledKeys: [key], override: { version: 2 } },
			});
			await tx.$executeRaw`UPDATE media_asset SET status='VERIFYING',"verificationNextAttemptAt"=now()+interval '5 seconds'
				WHERE id=${fixture.assetId}`;
			await expect(readGuestUploadReview(fixture, tx, [key])).resolves.toEqual({
				state: "VERIFYING",
				retryAfterMs: 1000,
			});
			await tx.$executeRaw`UPDATE media_asset SET "verificationNextAttemptAt"=NULL WHERE id=${fixture.assetId}`;
			await expect(readGuestUploadReview(fixture, tx, [key])).resolves.toEqual({
				state: "VERIFYING",
				retryAfterMs: 500,
			});
			// Anchor the simulated receipt to each statement, even on a slow test runner.
			await tx.$executeRaw`CREATE TEMP VIEW media_upload_session AS
				SELECT id,"assetId","tokenHash","guestCompletionConsumedAt","guestCapabilityVersion",
					"guestOriginHash","guestExpectedSha256",status,"expiresAt",statement_timestamp() AS "completedAt"
				FROM public.media_upload_session`;
			const read = () => readGuestUploadReview(fixture, tx, [key]);
			// A task already accepted by the reviewer still uses its regular interval.
			await expect(read()).resolves.toEqual({ state: "VERIFYING", retryAfterMs: 500 });
			await tx.$executeRaw`UPDATE media_asset SET "verificationProviderTaskId"=NULL WHERE id=${fixture.assetId}`;
			await expect(read()).resolves.toEqual({ state: "VERIFYING", retryAfterMs: 150 });
			await tx.$executeRaw`UPDATE media_asset SET "verificationNextAttemptAt"=clock_timestamp()+interval '5 seconds'
				WHERE id=${fixture.assetId}`;
			await expect(read()).resolves.toEqual({ state: "VERIFYING", retryAfterMs: 1000 });
			await tx.$executeRaw`DROP VIEW pg_temp.media_upload_session`;
		});
	});

	it("reads pending and decided uploads through a request snapshot without caching an earlier decision", async ({
		onTestFinished,
	}) => {
		const reader = createSnapshotReader(safeTestDatabaseUrl());
		onTestFinished(() => reader.$disconnect());
		const fixture = await createReadyGuestUploadFixture(`snapshot-${randomUUID()}`);
		const keys = ["media.generation.enabled"];
		const read = () => readGuestUploadReview(fixture, reader, keys);
		await expect(read()).resolves.toEqual(await readGuestUploadReview(fixture, client, keys));
		await expect(
			readGuestUploadReview({ ...fixture, originHash: "wrong" }, reader, keys),
		).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
		await client.mediaAsset.update({
			where: { id: fixture.assetId },
			data: { status: "VERIFYING" },
		});
		await expect(read()).resolves.toEqual({ state: "VERIFYING", retryAfterMs: 500 });
	});
	it("reads the latest refusal without a transaction, token consumption or bootstrap", async ({
		onTestFinished,
	}) => {
		const fixture = await createReadyGuestUploadFixture(`blocked-${randomUUID()}`);
		const providerTaskId = randomUUID();
		const where = { id: fixture.assetId };
		await client.mediaAsset.update({
			where,
			data: {
				status: "VERIFYING",
				verificationGeneration: 2,
				verificationValidUntil: null,
				verificationProviderTaskId: providerTaskId,
			},
		});
		await client.assetModerationResult.create({
			data: {
				assetId: fixture.assetId,
				assetChecksum: fixture.expectedSha256,
				verificationGeneration: 2,
				attemptNumber: 1,
				evidenceKind: "INPUT",
				provider: fixture.verification.provider,
				providerTaskId,
				ruleVersion: fixture.verification.ruleVersion,
				policyVersion: fixture.verification.policyVersion,
				status: "REJECTED",
				reasonCode: "GRAPHIC_CONTENT",
				categories: {},
				rawEnvelope: {},
			},
		});
		await client.mediaAsset.update({ where, data: { status: "QUARANTINED" } });
		const reader = createSnapshotReader(safeTestDatabaseUrl());
		onTestFinished(() => reader.$disconnect());
		const hint = await readGuestUploadReview(fixture, reader, []);
		expect(hint).toMatchObject({ state: "BLOCKED", switches: { disabledKeys: [] } });
		const request = {
			...fixture,
			blocked: hint.state === "BLOCKED",
			claimTokenHash: randomUUID(),
			consumedTokenHash: randomUUID(),
			maximumOutstandingBootstraps: 10,
			expiresAt: new Date(Date.now() + 60_000),
			productKey: "image-minimax-h3",
			skuKey: "minimax-h3-1k",
			prompt: "Preserve this photo",
		} as const;
		const database = requestSql(reader.getPool());
		const transaction = vi.spyOn(database, "$transaction");
		const read = vi.spyOn(database, "$queryRaw");
		const run = (patch = {}) =>
			finalizeGuestDraftFromReadyUploadTransaction({ ...request, ...patch }, database);
		await expect(run()).rejects.toThrow("GUEST_UPLOAD_CONTENT_REJECTED");
		expect(read).toHaveBeenCalledOnce();
		for (const field of [
			"originHash",
			"assetId",
			"ownerId",
			"expectedSha256",
			"completionTokenHash",
			"capabilityVersion",
		]) {
			await expect(run({ [field]: "different" })).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
			await expect(
				finalizeGuestDraftFromReadyUploadTransaction(
					{ ...request, blocked: false, [field]: "different" },
					client,
				),
			).rejects.toThrow("GUEST_UPLOAD_UNAVAILABLE");
		}
		expect(transaction).not.toHaveBeenCalled();
		expect(await client.generationDraft.count({ where: { assetId: fixture.assetId } })).toBe(0);
		expect(
			await client.guestSessionBootstrap.count({ where: { sourceAssetId: fixture.assetId } }),
		).toBe(0);
		expect(
			await client.mediaUploadSession.findUniqueOrThrow({ where: { id: fixture.sessionId } }),
		).toMatchObject({
			tokenHash: fixture.completionTokenHash,
			guestCompletionConsumedAt: null,
		});
	});
	it("claims a reviewed new upload for an existing guest and replays without transferring twice", async () => {
		const ownerId = await createPrincipalFixture(`${randomUUID()}@anonymous.invalid`);
		const otherOwnerId = await createPrincipalFixture(`${randomUUID()}@anonymous.invalid`);
		for (let upload = 0; upload < 2; upload++) {
			const fixture = await createReadyGuestUploadFixture(`existing-guest-${randomUUID()}`);
			await expect(readGuestUploadReview(fixture, client, [])).resolves.toMatchObject({
				state: "DECIDED",
				switches: { disabledKeys: [] },
			});
			for (const invalid of [
				{ completionTokenHash: "invalid" },
				{ ownerId: "another" },
				{ assetId: "another" },
				{ originHash: "invalid" },
				{ capabilityVersion: "invalid" },
				{ expectedSha256: "invalid" },
				{ now: new Date(Date.now() + 24 * 60 * 60_000) },
			])
				await expect(readGuestUploadReview({ ...fixture, ...invalid }, client, [])).rejects.toThrow(
					"GUEST_UPLOAD_UNAVAILABLE",
				);
			const claimTokenHash = randomUUID().replaceAll("-", "").padEnd(64, "0");
			const settings = {
				productKey: "image-minimax-h3",
				skuKey: "minimax-h3-1k",
				prompt: "Change the background to a forest",
				aspectRatio: "auto",
				outputFormat: "png",
			} as const;
			const draft = await finalizeGuestDraftFromReadyUploadTransaction(
				{
					...fixture,
					maximumOutstandingBootstraps: TEST_MAXIMUM_OUTSTANDING_BOOTSTRAPS,
					claimTokenHash,
					consumedTokenHash: randomUUID().replaceAll("-", "").padEnd(64, "0"),
					...settings,
					expiresAt: new Date(Date.now() + 30 * 60_000),
				},
				client,
			);
			const input = {
				claimTokenHash,
				userId: ownerId,
				expectedAssetId: fixture.assetId,
				selection: {
					productKey: settings.productKey,
					input: {
						kind: "image-to-image",
						prompt: settings.prompt,
						skuKey: settings.skuKey,
						aspectRatio: settings.aspectRatio,
						outputFormat: settings.outputFormat,
					},
				},
				allowedProductKeys: ["image-minimax-h3"] as const,
			};
			const receipt = { ...fixture, ...settings, claimTokenHash };
			const reservationWhere = { referenceKey: `media-upload:${fixture.sessionId}` };
			const reservation = await client.storageUsageReservation.findUniqueOrThrow({
				where: reservationWhere,
			});
			await expect(readGuestUploadReview(fixture, client, [])).resolves.toMatchObject({
				state: "CONSUMED",
			});
			const before = await client.generationDraft.findUniqueOrThrow({ where: { id: draft.id } });
			expect(
				await Promise.all([
					canRecoverGuestDraftClaim(receipt, client),
					canRecoverGuestDraftClaim(receipt, principalClient),
				]),
			).toEqual([true, true]);
			expect(
				await canRecoverGuestDraftClaim({ ...receipt, claimTokenHash: "0".repeat(64) }, client),
			).toBe(false);
			expect(
				await canRecoverGuestDraftClaim({ ...receipt, expectedSha256: "f".repeat(64) }, client),
			).toBe(false);
			expect(await canRecoverGuestDraftClaim({ ...receipt, ownerId: otherOwnerId }, client)).toBe(
				false,
			);
			expect(
				await canRecoverGuestDraftClaim({ ...receipt, prompt: "changed prompt" }, client),
			).toBe(false);
			expect(await canRecoverGuestDraftClaim({ ...receipt, aspectRatio: "1:1" }, client)).toBe(
				false,
			);
			expect(
				await canRecoverGuestDraftClaim(
					{ ...receipt, verification: { ...fixture.verification, ruleVersion: "replaced" } },
					client,
				),
			).toBe(false);
			expect(await client.generationDraft.findUnique({ where: { id: draft.id } })).toEqual(before);
			await client.generationDraft.update({
				where: { id: draft.id },
				data: { expiresAt: new Date(Date.now() - 1000) },
			});
			expect(await canRecoverGuestDraftClaim(receipt, client)).toBe(false);
			await client.generationDraft.update({
				where: { id: draft.id },
				data: { expiresAt: before.expiresAt },
			});
			if (upload === 1) {
				const lostCommitResponse = {
					$queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
						await client.$queryRaw(strings, ...values);
						throw Object.assign(new Error("SIMULATED_LOST_COMMIT_RESPONSE"), { code: "P2028" });
					}),
				};
				await expect(
					claimGuestGenerationDraftTransaction(input, lostCommitResponse as never),
				).rejects.toThrow("SIMULATED_LOST_COMMIT_RESPONSE");
				expect(lostCommitResponse.$queryRaw).toHaveBeenCalledTimes(1);
				expect(
					await client.generationDraft.findUniqueOrThrow({ where: { id: draft.id } }),
				).toMatchObject({ status: "SUBMITTED", ownerId });
			}
			const claims = await Promise.all([
				claimGuestGenerationDraftTransaction(input, client),
				claimGuestGenerationDraftTransaction(input, client),
			]);
			await expect(
				claimGuestGenerationDraftTransaction({ ...input, userId: otherOwnerId }, client),
			).rejects.toThrow("DRAFT_UNAVAILABLE");
			expect(claims.map((claim) => claim.id)).toEqual([draft.id, draft.id]);
			expect(claims.map((claim) => claim.input.sourceAssetId)).toEqual([
				fixture.assetId,
				fixture.assetId,
			]);
			expect(
				await client.storageUsageReservation.findUniqueOrThrow({ where: reservationWhere }),
			).toEqual({
				...reservation,
				ownerId,
			});
			expect(
				await client.storageUsageReservation.count({
					where: { referenceKey: `media-draft:${fixture.assetId}` },
				}),
			).toBe(0);
			expect(await canRecoverGuestDraftClaim(receipt, client)).toBe(false);
			const boundReceipt = { ...receipt, anonymousOwnerId: ownerId };
			expect(await canRecoverGuestDraftClaim(boundReceipt, client)).toBe(true);
			for (const changed of [
				{ anonymousOwnerId: otherOwnerId },
				{ prompt: "changed prompt" },
				{ expectedSha256: "0".repeat(64) },
				{ claimTokenHash: "0".repeat(64) },
			]) {
				expect(await canRecoverGuestDraftClaim({ ...boundReceipt, ...changed }, client)).toBe(
					false,
				);
			}
			expect(await client.mediaAsset.findUnique({ where: { id: fixture.assetId } })).toMatchObject({
				ownerId,
				status: "READY",
			});
			expect(await client.generationDraft.findUnique({ where: { id: draft.id } })).toMatchObject({
				ownerId,
				status: "SUBMITTED",
			});
			expect(
				await client.guestSessionBootstrap.findUnique({ where: { claimHash: claimTokenHash } }),
			).toMatchObject({ ownerId, completedAt: expect.any(Date), version: 1 });
			expect(await client.generationJob.count({ where: { ownerId } })).toBe(0);
			expect(await client.creditLedgerEntry.count({ where: { account: { ownerId } } })).toBe(0);
		}
	});

	it("uses only a matching asset and the stored draft, and does not advance fences on replay", async () => {
		const { input, draft, fixture } = await createReviewedClaim();
		const readFences = () =>
			client.mediaOwnerStorageFence.findMany({
				where: { ownerType: "USER", ownerId: { in: [fixture.ownerId, input.userId] } },
				orderBy: { ownerId: "asc" },
			});
		const before = await readFences();
		await expect(
			claimGuestGenerationDraftTransaction({ ...input, expectedAssetId: randomUUID() }, client),
		).rejects.toThrow("DRAFT_UNAVAILABLE");
		expect(await readFences()).toEqual(before);
		expect(
			await client.guestSessionBootstrap.findUniqueOrThrow({
				where: { claimHash: input.claimTokenHash },
			}),
		).toMatchObject({ ownerId: null, version: 0 });
		expect(
			await client.generationDraft.findUniqueOrThrow({ where: { id: draft.id } }),
		).toMatchObject({ ownerId: fixture.ownerId, status: "ACTIVE" });
		const changedHint = {
			...input.selection,
			input: { ...input.selection.input, prompt: "Different client hint" },
		};
		await expect(
			claimGuestGenerationDraftTransaction({ ...input, selection: changedHint }, client),
		).rejects.toThrow("DRAFT_UNAVAILABLE");
		expect(await readFences()).toEqual(before);
		const claimed = await claimGuestGenerationDraftTransaction(input, client);
		expect(claimed.input).toMatchObject({
			prompt: input.selection.input.prompt,
			sourceAssetId: fixture.assetId,
		});
		const after = await readFences();
		expect(after).toHaveLength(2);
		for (const fence of after)
			expect(fence.revision).toBe(
				(before.find((row) => row.ownerId === fence.ownerId)?.revision ?? 0n) + 1n,
			);
		await expect(claimGuestGenerationDraftTransaction(input, client)).resolves.toEqual(claimed);
		expect(await readFences()).toEqual(after);
	});

	it("reuses the binding already committed by anonymous sign-in", async () => {
		const { input, fixture } = await createReviewedClaim();
		await client.guestSessionBootstrap.update({
			where: { claimHash: input.claimTokenHash },
			data: { ownerId: input.userId, completedAt: new Date(), version: { increment: 1 } },
		});
		const binding = () =>
			client.guestSessionBootstrap.findUniqueOrThrow({
				where: { claimHash: input.claimTokenHash },
			});
		const before = await binding();
		const claimed = await claimGuestGenerationDraftTransaction(input, client);
		expect(await binding()).toEqual(before);
		expect(claimed.input.sourceAssetId).toBe(fixture.assetId);
	});

	it("serializes two drafts at one owner's last available quota slot", async () => {
		const first = await createReviewedClaim();
		const second = await createReviewedClaim();
		const userId = first.input.userId;
		const { bytes } = await client.storageUsageReservation.findUniqueOrThrow({
			where: { referenceKey: `media-upload:${first.fixture.sessionId}` },
		});
		vi.stubEnv("MEDIA_MAX_STORAGE_BYTES", bytes.toString());
		try {
			const results = await Promise.allSettled([
				claimGuestGenerationDraftTransaction(first.input, client),
				claimGuestGenerationDraftTransaction({ ...second.input, userId }, principalClient),
			]);
			expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
			expect(results.find((r) => r.status === "rejected")?.reason.message).toBe(
				"STORAGE_QUOTA_EXCEEDED",
			);
			expect(
				await client.storageUsageReservation.aggregate({
					where: { ownerId: userId, ownerType: "USER" },
					_sum: { bytes: true },
				}),
			).toMatchObject({ _sum: { bytes } });
			const loser = results[0]?.status === "rejected" ? first : second;
			expect(
				await client.generationDraft.findUniqueOrThrow({ where: { id: loser.draft.id } }),
			).toMatchObject({ status: "ACTIVE", ownerId: loser.fixture.ownerId });
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("rolls back the binding, ownership and quota when the READY trigger rejects superseded evidence", async () => {
		const { input, draft, fixture } = await createReviewedClaim();
		const original = await client.assetModerationResult.findFirstOrThrow({
			where: { assetId: fixture.assetId },
		});
		await client.assetModerationResult.create({
			data: {
				assetId: fixture.assetId,
				assetChecksum: original.assetChecksum,
				verificationGeneration: original.verificationGeneration,
				attemptNumber: original.attemptNumber + 1,
				evidenceKind: "INPUT",
				provider: original.provider,
				providerTaskId: randomUUID(),
				ruleVersion: original.ruleVersion,
				policyVersion: original.policyVersion,
				status: "REJECTED",
				reasonCode: "REJECT",
				categories: {},
				rawEnvelope: {},
			},
		});
		await expect(claimGuestGenerationDraftTransaction(input, client)).rejects.toThrow(
			/READY media asset requires latest approved moderation evidence/,
		);
		expect(
			await client.guestSessionBootstrap.findUniqueOrThrow({
				where: { claimHash: input.claimTokenHash },
			}),
		).toMatchObject({ ownerId: null, version: 0 });
		expect(
			await client.generationDraft.findUniqueOrThrow({ where: { id: draft.id } }),
		).toMatchObject({ ownerId: fixture.ownerId, status: "ACTIVE" });
		expect(
			await client.mediaAsset.findUniqueOrThrow({ where: { id: fixture.assetId } }),
		).toMatchObject({ ownerId: fixture.ownerId, status: "READY" });
		expect(
			await client.storageUsageReservation.findUniqueOrThrow({
				where: { referenceKey: `media-upload:${fixture.sessionId}` },
			}),
		).toMatchObject({ ownerId: fixture.ownerId });
	});

	it("restricts the database function to the application role and its owner", async () => {
		const [access] = await client.$queryRaw<
			Array<{ exposed: boolean; invoker: boolean; app: boolean }>
		>`
			SELECT EXISTS (SELECT FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
                WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE')
				OR EXISTS (SELECT FROM pg_roles r WHERE r.rolname IN ('anon','authenticated','service_role')
					AND has_function_privilege(r.oid, p.oid, 'execute')) AS exposed,
				NOT p.prosecdef AS invoker, NOT EXISTS (SELECT FROM pg_roles r WHERE r.rolname = 'ezpic_app'
					AND NOT has_function_privilege(r.oid, p.oid, 'execute')) AS app
			FROM pg_proc p WHERE p.oid = 'public.claim_reviewed_guest_draft_v1'::regproc`;
		expect(access).toEqual({ exposed: false, invoker: true, app: true });
	});

	it("waits for the claim lock in one statement while another guest claims independently", async () => {
		const [held, independent] = await Promise.all([createReviewedClaim(), createReviewedClaim()]);
		const blocker = new Client({ connectionString: safeTestDatabaseUrl() });
		await blocker.connect();
		const databaseTiming = vi.fn();
		try {
			await blocker.query("BEGIN");
			await blocker.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
				held.input.claimTokenHash,
			]);
			const claimIndependently = async () => {
				await waitForDatabaseLockWaiters(1);
				await expect(
					claimGuestGenerationDraftTransaction(independent.input, principalClient),
				).resolves.toMatchObject({
					id: independent.draft.id,
					input: { sourceAssetId: independent.fixture.assetId },
				});
				expect(
					await client.generationDraft.findUniqueOrThrow({ where: { id: held.draft.id } }),
				).toMatchObject({
					status: "ACTIVE",
					ownerId: held.fixture.ownerId,
				});
			};
			const [claim, other, release] = await Promise.allSettled([
				claimGuestGenerationDraftTransaction(held.input, client, databaseTiming),
				claimIndependently(),
				blocker.query("SELECT pg_sleep(6.1)").then(() => blocker.query("COMMIT")),
			]);
			if (release.status === "rejected") throw release.reason;
			if (other.status === "rejected") throw other.reason;
			expect(claim).toMatchObject({
				status: "fulfilled",
				value: { id: held.draft.id, input: { sourceAssetId: held.fixture.assetId } },
			});
		} finally {
			await blocker.end();
		}
		expect(databaseTiming).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ claimLockMs: expect.any(Number) }),
		);
		for (const { input, fixture } of [held, independent]) {
			expect(
				await client.mediaAsset.findUniqueOrThrow({ where: { id: fixture.assetId } }),
			).toMatchObject({ ownerId: input.userId, status: "READY", checksum: fixture.expectedSha256 });
		}
	}, 20_000);

	it("rolls back a quota refusal and accepts the same reviewed upload after capacity returns", async () => {
		const { input, fixture, draft } = await createReviewedClaim();
		const where = { referenceKey: `media-upload:${fixture.sessionId}` };
		const reservation = await client.storageUsageReservation.findUniqueOrThrow({ where });
		const evidence = await client.assetModerationResult.findMany({
			where: { assetId: fixture.assetId },
		});
		vi.stubEnv("MEDIA_MAX_STORAGE_BYTES", "1");
		try {
			await expect(claimGuestGenerationDraftTransaction(input, client)).rejects.toThrow(
				"STORAGE_QUOTA_EXCEEDED",
			);
			expect(
				await client.guestSessionBootstrap.findUniqueOrThrow({
					where: { claimHash: input.claimTokenHash },
				}),
			).toMatchObject({ ownerId: null, completedAt: null, version: 0 });
			expect(
				await client.generationDraft.findUniqueOrThrow({ where: { id: draft.id } }),
			).toMatchObject({ ownerId: fixture.ownerId, assetId: fixture.assetId, status: "ACTIVE" });
			expect(await client.storageUsageReservation.findUniqueOrThrow({ where })).toEqual(
				reservation,
			);
			expect(
				await client.mediaAsset.findUniqueOrThrow({ where: { id: fixture.assetId } }),
			).toMatchObject({ ownerId: fixture.ownerId, status: "READY" });
		} finally {
			vi.unstubAllEnvs();
		}
		await expect(claimGuestGenerationDraftTransaction(input, client)).resolves.toMatchObject({
			id: draft.id,
			input: { sourceAssetId: fixture.assetId },
		});
		expect(
			await client.assetModerationResult.findMany({ where: { assetId: fixture.assetId } }),
		).toEqual(evidence);
		expect(await client.storageUsageReservation.findUniqueOrThrow({ where })).toEqual({
			...reservation,
			ownerId: input.userId,
		});
	});

	it("gives a contested draft and its original reservation to exactly one guest", async () => {
		const { input, fixture, draft } = await createReviewedClaim();
		const other = await createPrincipalFixture(`${randomUUID()}@anonymous.invalid`);
		const owners = [input.userId, other];
		const results = await Promise.allSettled(
			owners.map((userId) => claimGuestGenerationDraftTransaction({ ...input, userId }, client)),
		);
		const winner = results.findIndex((result) => result.status === "fulfilled");
		expect(winner).toBeGreaterThanOrEqual(0);
		expect(results[winner]).toMatchObject({
			value: { id: draft.id, input: { sourceAssetId: fixture.assetId } },
		});
		expect(results[1 - winner]).toMatchObject({
			status: "rejected",
			reason: { message: "DRAFT_UNAVAILABLE" },
		});
		const ownerId = owners[winner];
		expect(
			await client.guestSessionBootstrap.findUniqueOrThrow({
				where: { claimHash: input.claimTokenHash },
			}),
		).toMatchObject({ ownerId, version: 1 });
		expect(
			await client.storageUsageReservation.findUniqueOrThrow({
				where: { referenceKey: `media-upload:${fixture.sessionId}` },
			}),
		).toMatchObject({ ownerId });
		expect(
			await client.mediaAsset.findUniqueOrThrow({ where: { id: fixture.assetId } }),
		).toMatchObject({ ownerId });
	});

	it("checks the newest active capacity after locking and fails closed on invalid settings", async ({
		onTestFinished,
	}) => {
		const reader = createSnapshotReader(safeTestDatabaseUrl());
		onTestFinished(() => reader.$disconnect());
		const database = requestSql(reader.getPool());
		const fixture = await createBootstrapFixture();
		await createPrincipalFixture(`${randomUUID()}@anonymous.invalid`);
		const input = guestConsumeInput(fixture);
		const lease = (maximumTemporaryPrincipals: number | null) =>
			acquireGuestBootstrapPrincipalLease(
				{ ...input, limits: { ...input.limits, maximumTemporaryPrincipals } },
				database,
			);
		await database.$executeRaw`CREATE TEMP TABLE runtime_config_override (
			"configKey" text, version int GENERATED ALWAYS AS IDENTITY, value jsonb,
			active boolean DEFAULT true, "revertedAt" timestamptz
		)`;
		const set = (value: unknown) => database.$executeRaw`
			INSERT INTO runtime_config_override ("configKey",value)
			VALUES (${GUEST_PRINCIPAL_CAPACITY_CONFIG_KEY},${JSON.stringify(value)}::jsonb)`;
		await set(1);
		await database.$executeRaw`INSERT INTO runtime_config_override ("configKey",value,active,"revertedAt")
			VALUES (${GUEST_PRINCIPAL_CAPACITY_CONFIG_KEY},'999',false,NULL),
				(${GUEST_PRINCIPAL_CAPACITY_CONFIG_KEY},'999',true,now())`;
		await expect(lease(null)).rejects.toThrow("GUEST_TEMPORARY_PRINCIPAL_CAP_EXCEEDED");
		for (const invalid of [null, 0, -1, 0.5, 1.5, "200", true, {}, Number.MAX_SAFE_INTEGER + 1]) {
			await set(invalid);
			await expect(lease(null)).rejects.toThrow("GUEST_PRINCIPAL_CAPACITY_INVALID");
		}
		expect(
			await client.guestSessionBootstrap.findUniqueOrThrow({ where: { id: fixture.bootstrapId } }),
		).toMatchObject({
			version: 0,
			principalLeaseToken: null,
			principalLeaseExpiresAt: null,
		});
		await set(Number.MAX_SAFE_INTEGER);
		const issued = await lease(1);
		onTestFinished(() => cleanupGuestBootstrapPrincipalLease({ ...input, ...issued }, client));
		expect(issued.leaseVersion).toBe(1);
	});
	it("creates one anonymous principal when the same bootstrap is claimed concurrently", async () => {
		const fixture = await createBootstrapFixture();
		const createPrincipal = vi.fn(async ({ email }: { email: string }) => {
			await new Promise((resolve) => setTimeout(resolve, 75));
			const userId = `guest_${randomUUID().replaceAll("-", "")}`;
			createdUserIds.push(userId);
			await principalClient.user.create({
				data: {
					id: userId,
					name: "Anonymous",
					email,
					emailVerified: false,
					isAnonymous: true,
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			});
			await principalClient.session.create({
				data: {
					id: randomUUID(),
					token: randomUUID(),
					userId,
					expiresAt: new Date(Date.now() + 60_000),
					createdAt: new Date(),
					updatedAt: new Date(),
				},
			});
			return { userId, value: userId };
		});

		const results = await Promise.allSettled(
			Array.from({ length: 32 }, () =>
				consumeGuestBootstrap(
					{
						claimHash: fixture.claimHash,
						expectedOrigin: "https://app.test",
						origin: "https://app.test",
						principalEmail: fixture.principalEmail,
						promotionPeriod: fixture.promotionPeriod,
						limits: guestBoundaryLimits(),
					},
					createPrincipal,
					client,
				),
			),
		);

		const successes = results.filter((result) => result.status === "fulfilled");
		expect(successes).toHaveLength(1);
		const userId = successes[0]!.value.userId;
		for (const result of results)
			if (result.status === "rejected") {
				expect(["GUEST_BOOTSTRAP_IN_PROGRESS", "GUEST_BOOTSTRAP_UNAVAILABLE"]).toContain(
					result.reason.message,
				);
			}
		expect(createPrincipal).toHaveBeenCalledOnce();
		expect(await client.session.count({ where: { userId } })).toBe(1);
		// Losing requests neither poll nor advance the winner's version.
		expect(
			await client.guestSessionBootstrap.findUnique({ where: { claimHash: fixture.claimHash } }),
		).toMatchObject({ ownerId: userId, completedAt: expect.any(Date), version: 2 });
	});

	it("makes bootstrap creation wait for the same claim fence used by lease operations", async () => {
		const claimHash = randomUUID().replaceAll("-", "").padEnd(64, "0");
		const promotionPeriod = `integration-${randomUUID()}`;
		const fixture = await createReadyGuestUploadFixture(promotionPeriod);
		let lockHeld!: () => void;
		const lockHeldSignal = new Promise<void>((resolve) => {
			lockHeld = resolve;
		});
		let releaseLock!: () => void;
		const lockRelease = new Promise<void>((resolve) => {
			releaseLock = resolve;
		});
		const blocker = client.$transaction(async (tx) => {
			await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${claimHash}, 0))`;
			lockHeld();
			await lockRelease;
		});
		await lockHeldSignal;
		const writer = finalizeGuestDraftFromReadyUploadTransaction(
			{
				...fixture,
				claimTokenHash: claimHash,
				consumedTokenHash: randomUUID(),
				maximumOutstandingBootstraps: TEST_MAXIMUM_OUTSTANDING_BOOTSTRAPS,
				expiresAt: new Date(Date.now() + 60_000),
				productKey: "image-minimax-h3",
				skuKey: "minimax-h3-1k",
				prompt: "Preserve this photo",
			},
			principalClient,
		);
		try {
			await waitForDatabaseLockWaiters(1);
			expect(await client.guestSessionBootstrap.count({ where: { claimHash } })).toBe(0);
		} finally {
			releaseLock();
			await blocker;
		}
		const draft = await writer;
		expect(await client.guestSessionBootstrap.findUnique({ where: { claimHash } })).toMatchObject({
			claimedDraftId: draft.id,
		});
	});

	it("recovers an orphan after cleanup failure and rejects the old owner's late bind after takeover", async () => {
		const fixture = await createBootstrapFixture();
		const leaseStartedAt = new Date();
		const firstLease = await acquireGuestBootstrapPrincipalLease(
			guestConsumeInput(fixture, { now: leaseStartedAt }),
			client,
			{ leaseDurationMs: 50 },
		);

		const oldUserId = await createPrincipalFixture(fixture.principalEmail);
		await expect(
			bindGuestBootstrapPrincipalLease(
				{
					claimHash: fixture.claimHash,
					principalEmail: fixture.principalEmail,
					leaseToken: firstLease.leaseToken,
					leaseVersion: firstLease.leaseVersion,
					userId: `missing_${randomUUID()}`,
					now: new Date(leaseStartedAt.getTime() + 1),
				},
				client,
			),
		).rejects.toThrow();

		await expect(
			bindGuestBootstrapPrincipalLease(
				{
					claimHash: fixture.claimHash,
					principalEmail: "different@anonymous.invalid",
					leaseToken: firstLease.leaseToken,
					leaseVersion: firstLease.leaseVersion,
					userId: oldUserId,
					now: new Date(leaseStartedAt.getTime() + 1),
				},
				client,
			),
		).rejects.toThrow("GUEST_BOOTSTRAP_LEASE_LOST");
		expect(
			(
				await client.guestSessionBootstrap.findUniqueOrThrow({
					where: { claimHash: fixture.claimHash },
				})
			).ownerId,
		).toBeNull();

		const unavailableCleanupClient = {
			$transaction: vi.fn().mockRejectedValue(new Error("simulated cleanup outage")),
		};
		await expect(
			cleanupGuestBootstrapPrincipalLease(
				{
					claimHash: fixture.claimHash,
					leaseToken: firstLease.leaseToken,
					leaseVersion: firstLease.leaseVersion,
					principalEmail: fixture.principalEmail,
				},
				unavailableCleanupClient as never,
			),
		).rejects.toThrow("simulated cleanup outage");
		await expect(client.user.count({ where: { id: oldUserId } })).resolves.toBe(1);

		const takeover = await acquireGuestBootstrapPrincipalLease(
			guestConsumeInput(fixture, { now: new Date(leaseStartedAt.getTime() + 51) }),
			client,
			{ leaseDurationMs: 1_000 },
		);

		await expect(client.user.count({ where: { id: oldUserId } })).resolves.toBe(0);
		await expect(client.session.count({ where: { userId: oldUserId } })).resolves.toBe(0);

		await expect(
			bindGuestBootstrapPrincipalLease(
				{
					claimHash: fixture.claimHash,
					principalEmail: fixture.principalEmail,
					leaseToken: firstLease.leaseToken,
					leaseVersion: firstLease.leaseVersion,
					userId: oldUserId,
					now: new Date(leaseStartedAt.getTime() + 52),
				},
				client,
			),
		).rejects.toThrow("GUEST_BOOTSTRAP_LEASE_LOST");

		const replacementUserId = await createPrincipalFixture(fixture.principalEmail);
		await bindGuestBootstrapPrincipalLease(
			{
				claimHash: fixture.claimHash,
				principalEmail: fixture.principalEmail,
				leaseToken: takeover.leaseToken,
				leaseVersion: takeover.leaseVersion,
				userId: replacementUserId,
				now: new Date(leaseStartedAt.getTime() + 53),
			},
			client,
		);
		await expect(
			client.user.count({ where: { email: fixture.principalEmail, isAnonymous: true } }),
		).resolves.toBe(1);
		await expect(client.session.count({ where: { userId: replacementUserId } })).resolves.toBe(1);
		await expect(
			client.guestSessionBootstrap.findUnique({
				where: { claimHash: fixture.claimHash },
				select: {
					ownerId: true,
					completedAt: true,
					principalLeaseToken: true,
					principalLeaseExpiresAt: true,
				},
			}),
		).resolves.toEqual({
			ownerId: replacementUserId,
			completedAt: expect.any(Date),
			principalLeaseToken: null,
			principalLeaseExpiresAt: null,
		});
	});

	it("rejects origin, expiry, and caps before creating any principal", async () => {
		const createPrincipal = vi.fn();
		const originFixture = await createBootstrapFixture();

		await expect(
			consumeGuestBootstrap(
				{
					claimHash: originFixture.claimHash,
					expectedOrigin: "https://app.test",
					origin: "https://evil.test",
					principalEmail: originFixture.principalEmail,
					promotionPeriod: originFixture.promotionPeriod,
					limits: guestBoundaryLimits(1),
				},
				createPrincipal,
				client,
			),
		).rejects.toThrow("FORBIDDEN_ORIGIN");

		const expiryBoundary = new Date(Date.now() + 1_000);
		const expiredFixture = await createBootstrapFixture({ expiresAt: expiryBoundary });
		await expect(
			consumeGuestBootstrap(
				{
					claimHash: expiredFixture.claimHash,
					expectedOrigin: "https://app.test",
					origin: "https://app.test",
					principalEmail: expiredFixture.principalEmail,
					promotionPeriod: expiredFixture.promotionPeriod,
					limits: guestBoundaryLimits(1),
					now: new Date(expiryBoundary.getTime() + 1),
				},
				createPrincipal,
				client,
			),
		).rejects.toThrow("GUEST_BOOTSTRAP_UNAVAILABLE");

		const cappedFixture = await createBootstrapFixture();
		await expect(
			consumeGuestBootstrap(
				{
					claimHash: cappedFixture.claimHash,
					expectedOrigin: "https://app.test",
					origin: "https://app.test",
					principalEmail: cappedFixture.principalEmail,
					promotionPeriod: cappedFixture.promotionPeriod,
					limits: {
						...guestBoundaryLimits(1),
						maximumGlobalRequestsPerMinute: 0,
					},
				},
				createPrincipal,
				client,
			),
		).rejects.toThrow("GUEST_TEMPORARY_USER_CAP_EXCEEDED");
		expect(createPrincipal).not.toHaveBeenCalled();
	});

	it("uses the explicit global admission limit instead of queue depth during bootstrap", async () => {
		const fixture = await createBootstrapFixture();
		const createPrincipal = vi.fn(async ({ email }: { email: string }) => {
			const userId = await createPrincipalFixture(email);
			return { userId, value: userId };
		});

		await expect(
			consumeGuestBootstrap(
				{
					...guestConsumeInput(fixture),
					limits: {
						...guestConsumeInput(fixture).limits,
						maximumGlobalRequestsPerMinute: 0,
					},
				},
				createPrincipal,
				client,
			),
		).rejects.toThrow("GUEST_TEMPORARY_USER_CAP_EXCEEDED");
		expect(createPrincipal).not.toHaveBeenCalled();
		expect(
			await client.guestSessionBootstrap.findUniqueOrThrow({
				where: { claimHash: fixture.claimHash },
			}),
		).toMatchObject({
			principalLeaseToken: null,
			principalLeaseExpiresAt: null,
			version: 0,
			ownerId: null,
		});
	});

	it("enforces the total-temporary-principal cap before identity creation", async () => {
		const createPrincipal = vi.fn(async ({ email }: { email: string }) => {
			const userId = await createPrincipalFixture(email);
			return { userId, value: userId };
		});
		const existingUserId = await createPrincipalFixture(
			`existing-${randomUUID()}@anonymous.invalid`,
		);
		const principalTarget = await createBootstrapFixture();
		await expect(
			consumeGuestBootstrap(
				{
					...guestConsumeInput(principalTarget),
					limits: {
						...guestConsumeInput(principalTarget).limits,
						maximumTemporaryPrincipals: 1,
					},
				},
				createPrincipal,
				client,
			),
		).rejects.toThrow("GUEST_TEMPORARY_PRINCIPAL_CAP_EXCEEDED");
		expect(existingUserId).toBeTruthy();
		expect(createPrincipal).not.toHaveBeenCalled();
	});

	it("allows shared upload networks while retaining boundary-global capacity", async () => {
		await client.guestAbuseBucket.deleteMany({ where: { scope: { startsWith: "guest-upload" } } });
		const limits = guestBoundaryLimits(2);
		const first = guestUploadIntentInput("promotion-a", "upload-promotion-a", limits);
		const second = guestUploadIntentInput("promotion-b", "upload-promotion-b", limits);

		await expect(createGuestMediaUploadIntentTransaction(first, client)).resolves.toBeDefined();
		await expect(createGuestMediaUploadIntentTransaction(second, client)).resolves.toBeDefined();
		await expect(
			client.mediaUploadSession.count({
				where: { asset: { ownerId: { in: [first.ownerId, second.ownerId] } } },
			}),
		).resolves.toBe(2);
		const scopes = await client.guestAbuseBucket.findMany({
			where: { subjectHash: "global" },
			select: { scope: true, subjectHash: true, requestCount: true },
		});
		expect(scopes.some(({ scope }) => scope === "guest-upload:global:day")).toBe(false);
		expect(scopes).toEqual(
			expect.arrayContaining([
				{
					scope: "guest-upload:global:minute",
					subjectHash: "global",
					requestCount: 2n,
				},
				{
					scope: "guest-upload:global:hour",
					subjectHash: "global",
					requestCount: 2n,
				},
			]),
		);
		await expect(
			client.guestAbuseBucket.findFirst({
				where: { scope: "guest-upload:global:minute", subjectHash: "global" },
				select: { requestCount: true },
			}),
		).resolves.toEqual({ requestCount: 2n });
	});

	it.each(["", "bad:scope", "x".repeat(65)])(
		"rejects invalid upload promotion scope %j before writing rows",
		async (promotionPeriod) => {
			const input = guestUploadIntentInput("invalid-promotion", promotionPeriod);

			await expect(createGuestMediaUploadIntentTransaction(input, client)).rejects.toThrow(
				"GUEST_UPLOAD_CONFIGURATION_INVALID",
			);
			await expect(
				Promise.all([
					client.mediaAsset.count({ where: { ownerId: input.ownerId } }),
					client.guestAbuseBucket.count({ where: { subjectHash: input.sessionId } }),
				]),
			).resolves.toEqual([0, 0]);
		},
	);

	it("keeps upload global capacity cross-promotion and creates no rejected upload rows", async () => {
		await client.guestAbuseBucket.deleteMany({ where: { scope: { startsWith: "guest-upload" } } });
		const first = guestUploadIntentInput("global-a", "upload-global-a", {
			...guestBoundaryLimits(100),
			maximumGlobalRequestsPerMinute: 1,
		});
		const rejected = guestUploadIntentInput("global-b", "upload-global-b", {
			...guestBoundaryLimits(100),
			maximumGlobalRequestsPerMinute: 1,
		});

		await createGuestMediaUploadIntentTransaction(first, client);
		await expect(createGuestMediaUploadIntentTransaction(rejected, client)).rejects.toMatchObject({
			message: "GUEST_UPLOAD_RATE_LIMITED",
			retryAt: expect.any(Number),
		});
		await expect(
			Promise.all([
				client.mediaAsset.count({ where: { ownerId: rejected.ownerId } }),
				client.mediaUploadSession.count({ where: { asset: { ownerId: rejected.ownerId } } }),
				client.storageUsageReservation.count({ where: { ownerId: rejected.ownerId } }),
				client.auditLog.count({ where: { actorUserId: rejected.ownerId } }),
			]),
		).resolves.toEqual([0, 0, 0, 0]);
		await expect(
			client.guestAbuseBucket.findFirst({
				where: { scope: "guest-upload:global:minute", subjectHash: "global" },
				select: { requestCount: true },
			}),
		).resolves.toEqual({ requestCount: 1n });
	});

	it("allows shared bootstrap networks while retaining boundary-global capacity", async () => {
		await client.guestAbuseBucket.deleteMany({
			where: { scope: { startsWith: "guest-bootstrap" } },
		});
		const first = await createBootstrapFixture({ promotionPeriod: "bootstrap-promotion-a" });
		const second = await createBootstrapFixture({ promotionPeriod: "bootstrap-promotion-b" });
		const createPrincipal = async ({ email }: { email: string }) => {
			const userId = await createPrincipalFixture(email);
			return { userId, value: userId };
		};
		const limits = guestBoundaryLimits(2);

		await expect(
			consumeGuestBootstrap({ ...guestConsumeInput(first), limits }, createPrincipal, client),
		).resolves.toMatchObject({ userId: expect.any(String) });
		await expect(
			consumeGuestBootstrap(
				{
					...guestConsumeInput(second),
					limits,
				},
				createPrincipal,
				client,
			),
		).resolves.toMatchObject({ userId: expect.any(String) });
		const scopes = await client.guestAbuseBucket.findMany({
			where: { subjectHash: "global" },
			select: { scope: true, subjectHash: true, requestCount: true },
		});
		expect(scopes.some(({ scope }) => scope === "guest-bootstrap:global:day")).toBe(false);
		expect(scopes).toEqual(
			expect.arrayContaining([
				{
					scope: "guest-bootstrap:global:minute",
					subjectHash: "global",
					requestCount: 2n,
				},
				{
					scope: "guest-bootstrap:global:hour",
					subjectHash: "global",
					requestCount: 2n,
				},
			]),
		);
		await expect(
			client.guestAbuseBucket.findFirst({
				where: { scope: "guest-bootstrap:global:minute", subjectHash: "global" },
				select: { requestCount: true },
			}),
		).resolves.toEqual({ requestCount: 2n });
	});

	it("keeps bootstrap global capacity cross-promotion", async () => {
		await client.guestAbuseBucket.deleteMany({
			where: { scope: { startsWith: "guest-bootstrap" } },
		});
		const first = await createBootstrapFixture({ promotionPeriod: "bootstrap-global-a" });
		const rejected = await createBootstrapFixture({ promotionPeriod: "bootstrap-global-b" });
		const createPrincipal = async ({ email }: { email: string }) => {
			const userId = await createPrincipalFixture(email);
			return { userId, value: userId };
		};
		const limits = { ...guestBoundaryLimits(100), maximumGlobalRequestsPerMinute: 1 };

		await consumeGuestBootstrap({ ...guestConsumeInput(first), limits }, createPrincipal, client);
		await expect(
			consumeGuestBootstrap({ ...guestConsumeInput(rejected), limits }, createPrincipal, client),
		).rejects.toThrow("GUEST_TEMPORARY_USER_CAP_EXCEEDED");
		await expect(
			client.guestAbuseBucket.findFirst({
				where: { scope: "guest-bootstrap:global:minute", subjectHash: "global" },
				select: { requestCount: true },
			}),
		).resolves.toEqual({ requestCount: 1n });
	});

	it("serializes the total temporary-principal cap across promotions", async () => {
		await client.guestAbuseBucket.deleteMany({
			where: { scope: { startsWith: "guest-bootstrap" } },
		});
		const now = new Date();
		const minuteStart = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
		const minuteEnd = new Date(minuteStart.getTime() + 60_000);
		const blockingScopes = ["guest-bootstrap-global-minute", "guest-bootstrap:global:minute"];
		await client.guestAbuseBucket.createMany({
			data: blockingScopes.map((scope) => ({
				scope,
				subjectHash: "global",
				windowStart: minuteStart,
				windowEnd: minuteEnd,
				expiresAt: new Date(minuteEnd.getTime() + 30 * 24 * 60 * 60_000),
			})),
		});
		const first = await createBootstrapFixture({ promotionPeriod: "principal-cap-a" });
		const second = await createBootstrapFixture({ promotionPeriod: "principal-cap-b" });
		const existingPrincipals = await client.user.count({ where: { isAnonymous: true } });
		const maximumTemporaryPrincipals = existingPrincipals + 1;
		const limits = {
			...guestBoundaryLimits(100),
			maximumTemporaryPrincipals,
		};
		let markRowsLocked!: () => void;
		const rowsLocked = new Promise<void>((resolve) => {
			markRowsLocked = resolve;
		});
		let releaseRows!: () => void;
		const rowsReleased = new Promise<void>((resolve) => {
			releaseRows = resolve;
		});
		const blocker = principalClient.$transaction(async (tx) => {
			for (const scope of blockingScopes) {
				await tx.$queryRaw`SELECT "id" FROM "guest_abuse_bucket" WHERE "scope" = ${scope} AND "subjectHash" = 'global' AND "windowStart" = ${minuteStart} FOR UPDATE`;
			}
			markRowsLocked();
			await rowsReleased;
		});
		await rowsLocked;
		const resultsPromise = Promise.allSettled([
			acquireGuestBootstrapPrincipalLease({ ...guestConsumeInput(first), limits, now }, client, {
				leaseDurationMs: 60_000,
			}),
			acquireGuestBootstrapPrincipalLease({ ...guestConsumeInput(second), limits, now }, client, {
				leaseDurationMs: 60_000,
			}),
		]);
		await waitForDatabaseLockWaiters(2);
		releaseRows();
		const results = await resultsPromise;
		await blocker;

		for (const [index, result] of results.entries()) {
			if (result.status === "fulfilled") {
				const fixture = index === 0 ? first : second;
				await cleanupGuestBootstrapPrincipalLease(
					{
						claimHash: fixture.claimHash,
						leaseToken: result.value.leaseToken,
						leaseVersion: result.value.leaseVersion,
						principalEmail: fixture.principalEmail,
					},
					client,
				);
			}
		}
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		const denied = results.find((result) => result.status === "rejected");
		expect(denied).toMatchObject({
			status: "rejected",
			reason: expect.objectContaining({ message: "GUEST_TEMPORARY_PRINCIPAL_CAP_EXCEEDED" }),
		});
	});

	it("serializes outstanding bootstrap creation across promotions without partial loser writes", async () => {
		const now = new Date();
		const outstandingBefore = await countOutstandingBootstraps(now);
		await createBootstrapFixture({ promotionPeriod: "bootstrap-cap-preseed" });
		const maximumOutstandingBootstraps = outstandingBefore + 2;
		await expect(countOutstandingBootstraps(now)).resolves.toBe(maximumOutstandingBootstraps - 1);
		const fixtures = await Promise.all([
			createReadyGuestUploadFixture("bootstrap-cap-promotion-a"),
			createReadyGuestUploadFixture("bootstrap-cap-promotion-b"),
		]);
		const attempts = fixtures.map((fixture, index) => {
			const claimTokenHash = randomUUID().replaceAll("-", "").padEnd(64, "0");
			const consumedTokenHash = randomUUID().replaceAll("-", "").padEnd(64, "0");
			return {
				fixture,
				claimTokenHash,
				consumedTokenHash,
				run: () =>
					finalizeGuestDraftFromReadyUploadTransaction(
						{
							...fixture,
							consumedTokenHash,
							claimTokenHash,
							maximumOutstandingBootstraps,
							productKey: "image-nano-banana-2-lite",
							skuKey: "nano-banana-2-lite-1k",
							prompt: `Concurrent cap contender ${index}`,
							aspectRatio: "auto",
							expiresAt: new Date(fixture.now.getTime() + 30 * 60_000),
						},
						client,
					),
			};
		});

		const results = await concurrentSettledBarrier(attempts.map((attempt) => attempt.run));

		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
		const loserIndex = results.findIndex((result) => result.status === "rejected");
		expect(results[loserIndex]).toMatchObject({
			status: "rejected",
			reason: expect.objectContaining({ message: "GUEST_OUTSTANDING_BOOTSTRAP_CAP_EXCEEDED" }),
		});
		const loser = attempts[loserIndex]!;
		await expect(
			Promise.all([
				client.generationDraft.count({ where: { claimTokenHash: loser.claimTokenHash } }),
				client.guestSessionBootstrap.count({ where: { claimHash: loser.claimTokenHash } }),
				client.mediaUploadSession.findUniqueOrThrow({
					where: { id: loser.fixture.sessionId },
					select: { tokenHash: true, guestCompletionConsumedAt: true },
				}),
			]),
		).resolves.toEqual([
			0,
			0,
			{ tokenHash: loser.fixture.completionTokenHash, guestCompletionConsumedAt: null },
		]);
		await expect(countOutstandingBootstraps(now)).resolves.toBe(maximumOutstandingBootstraps);
	});

	it("allows a claim to drain an outstanding bootstrap backlog", async () => {
		const blocker = await createBootstrapFixture({ promotionPeriod: "bootstrap-drain-blocker" });
		const target = await createBootstrapFixture({ promotionPeriod: "bootstrap-drain-target" });
		const now = new Date();
		const outstandingBefore = await countOutstandingBootstraps(now);
		expect(outstandingBefore).toBeGreaterThanOrEqual(2);
		const createPrincipal = vi.fn(async ({ email }: { email: string }) => {
			const userId = await createPrincipalFixture(email);
			return { userId, value: userId };
		});

		await expect(
			consumeGuestBootstrap(
				{
					...guestConsumeInput(target),
					now,
				},
				createPrincipal,
				client,
			),
		).resolves.toMatchObject({ userId: expect.any(String) });
		expect(blocker.bootstrapId).toBeTruthy();
		expect(createPrincipal).toHaveBeenCalledOnce();
		await expect(countOutstandingBootstraps(now)).resolves.toBe(outstandingBefore - 1);
	});
});

async function createBootstrapFixture(
	overrides: { expiresAt?: Date; promotionPeriod?: string } = {},
) {
	const bootstrapId = randomUUID();
	const claimHash = randomUUID().replaceAll("-", "").padEnd(64, "0");
	const promotionPeriod = overrides.promotionPeriod ?? `integration-${randomUUID()}`;
	const principalEmail = `guest-${randomUUID()}@anonymous.invalid`;
	createdBootstrapIds.push(bootstrapId);
	const draftId = await createDraftFixture(claimHash);
	await client.guestSessionBootstrap.create({
		data: {
			id: bootstrapId,
			promotionPeriod,
			claimHash,
			idempotencyKey: `bootstrap:${bootstrapId}`,
			claimedDraftId: draftId,
			expiresAt: overrides.expiresAt ?? new Date(Date.now() + 60_000),
		},
	});
	return { bootstrapId, claimHash, principalEmail, promotionPeriod };
}

async function createDraftFixture(claimHash: string): Promise<string> {
	const draftId = randomUUID();
	createdDraftIds.push(draftId);
	await client.generationDraft.create({
		data: {
			id: draftId,
			ownerType: "USER",
			ownerId: `draft_${randomUUID().replaceAll("-", "")}`,
			submittedByUserId: "guest-bootstrap",
			claimTokenHash: claimHash,
			productKey: "image-nano-banana-2-lite",
			inputSnapshot: {
				kind: "image-to-image",
				prompt: "Test",
				skuKey: "nano-banana-2-lite-1k",
				aspectRatio: "auto",
			},
			expiresAt: new Date(Date.now() + 60_000),
		},
	});
	return draftId;
}

function guestConsumeInput(
	fixture: { claimHash: string; principalEmail: string; promotionPeriod: string },
	overrides: { now?: Date } = {},
) {
	return {
		claimHash: fixture.claimHash,
		expectedOrigin: "https://app.test",
		origin: "https://app.test",
		principalEmail: fixture.principalEmail,
		promotionPeriod: fixture.promotionPeriod,
		limits: guestBoundaryLimits(),
		...overrides,
	};
}

function guestBoundaryLimits(maximum = 100) {
	return {
		maximumTemporaryPrincipals: 100,
		maximumGlobalRequestsPerMinute: maximum,
		maximumGlobalRequestsPerHour: maximum,
	};
}

function guestUploadIntentInput(
	label: string,
	promotionPeriod: string,
	abuseLimits = guestBoundaryLimits(),
) {
	const suffix = `${label}-${randomUUID()}`;
	const now = new Date();
	return {
		assetId: `asset-${suffix}`,
		sessionId: `session-${suffix}`,
		finalizationToken: randomUUID(),
		browserSubjectHash: randomUUID().replaceAll("-", "").padEnd(64, "0"),
		ownerType: "USER" as const,
		ownerId: `guest-${suffix}`,
		kind: "INPUT" as const,
		objectKey: `users/guest-${suffix}/assets/asset-${suffix}/original.png`,
		stagingObjectKey: `users/guest-${suffix}/staging/session-${suffix}/upload.png`,
		mimeType: "image/png",
		expectedBytes: 8n,
		completionTokenHash: randomUUID().replaceAll("-", "").padEnd(64, "0"),
		expiresAt: new Date(now.getTime() + 10 * 60_000),
		multipartUploadId: null,
		limits: { maximumActiveSessions: 1, maximumReservedBytes: 10n * 1024n * 1024n },
		capabilityVersion: "guest-v17",
		promotionPeriod,
		originHash: randomUUID().replaceAll("-", "").padEnd(64, "0"),
		expectedSha256: randomUUID().replaceAll("-", "").padEnd(64, "0"),
		deleteAfter: new Date(now.getTime() + 24 * 60 * 60_000),
		abuseLimits,
		abuseEvidenceTtlMs: 30 * 24 * 60 * 60_000,
	};
}

async function createReviewedClaim() {
	const fixture = await createReadyGuestUploadFixture(`claim-${randomUUID()}`);
	const claimTokenHash = randomUUID();
	const draft = await finalizeGuestDraftFromReadyUploadTransaction(
		{
			...fixture,
			claimTokenHash,
			consumedTokenHash: randomUUID(),
			maximumOutstandingBootstraps: TEST_MAXIMUM_OUTSTANDING_BOOTSTRAPS,
			expiresAt: new Date(Date.now() + 30 * 60_000),
			productKey: "image-minimax-h3",
			skuKey: "minimax-h3-1k",
			prompt: "Preserve this photo",
		},
		client,
	);
	const userId = await createPrincipalFixture(`${randomUUID()}@anonymous.invalid`);
	return {
		fixture,
		draft,
		input: {
			claimTokenHash,
			userId,
			allowedProductKeys: ["image-minimax-h3"] as const,
			expectedAssetId: fixture.assetId,
			selection: {
				productKey: "image-minimax-h3",
				input: {
					kind: "image-to-image",
					prompt: "Preserve this photo",
					skuKey: "minimax-h3-1k",
					aspectRatio: "auto",
				},
			},
		},
	};
}

async function createReadyGuestUploadFixture(promotionPeriod: string) {
	const input = guestUploadIntentInput(`ready-${promotionPeriod}`, promotionPeriod);
	await createGuestMediaUploadIntentTransaction(input, client);
	const now = new Date();
	const validUntil = new Date(now.getTime() + 60 * 60_000);
	const verification = {
		provider: "test",
		ruleVersion: "media-safety-rule-v1",
		policyVersion: "media-safety-policy-v1",
		now,
	};
	const providerTaskId = `moderation-${randomUUID()}`;
	await client.mediaAsset.update({
		where: { id: input.assetId },
		data: {
			status: "VERIFYING",
			checksum: input.expectedSha256,
			finalizedAt: now,
			verificationGeneration: 1,
			verificationAttemptCount: 1,
			verificationProvider: verification.provider,
			verificationProviderTaskId: providerTaskId,
			verificationRuleVersion: verification.ruleVersion,
			verificationPolicyVersion: verification.policyVersion,
			verificationValidUntil: validUntil,
		},
	});
	await client.assetModerationResult.create({
		data: {
			assetId: input.assetId,
			assetChecksum: input.expectedSha256,
			verificationGeneration: 1,
			attemptNumber: 1,
			evidenceKind: "INPUT",
			provider: verification.provider,
			providerTaskId,
			ruleVersion: verification.ruleVersion,
			policyVersion: verification.policyVersion,
			status: "APPROVED",
			reasonCode: "ALLOW",
			categories: {},
			rawEnvelope: {},
			validUntil,
			createdAt: now,
		},
	});
	await client.mediaAsset.update({
		where: { id: input.assetId },
		data: { status: "READY" },
	});
	await client.mediaUploadSession.update({
		where: { id: input.sessionId },
		data: {
			status: "COMPLETED",
			finalizationToken: null,
			finalizationLeaseExpiresAt: null,
			completedAt: now,
			stagedTerminalizationToken: null,
		},
	});
	return {
		assetId: input.assetId,
		sessionId: input.sessionId,
		completionTokenHash: input.completionTokenHash,
		ownerId: input.ownerId,
		expectedSha256: input.expectedSha256,
		originHash: input.originHash,
		capabilityVersion: input.capabilityVersion,
		promotionPeriod,
		now,
		verification,
	};
}

async function countOutstandingBootstraps(now: Date) {
	return client.guestSessionBootstrap.count({
		where: { ownerId: null, completedAt: null, expiresAt: { gt: now } },
	});
}

async function concurrentSettledBarrier<T>(operations: Array<() => Promise<T>>) {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const contenders = operations.map(async (operation) => {
		await gate;
		return operation();
	});
	release();
	return Promise.allSettled(contenders);
}

async function createPrincipalFixture(email: string): Promise<string> {
	const userId = `guest_${randomUUID().replaceAll("-", "")}`;
	createdUserIds.push(userId);
	await principalClient.user.create({
		data: {
			id: userId,
			name: "Anonymous",
			email,
			emailVerified: false,
			isAnonymous: true,
			createdAt: new Date(),
			updatedAt: new Date(),
		},
	});
	await principalClient.session.create({
		data: {
			id: randomUUID(),
			token: randomUUID(),
			userId,
			expiresAt: new Date(Date.now() + 60_000),
			createdAt: new Date(),
			updatedAt: new Date(),
		},
	});
	return userId;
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
