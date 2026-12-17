import { PrismaPg } from "@prisma/adapter-pg";
import { createRouteGraphSnapshot } from "@repo/ai";
import {
	deleteExpiredImagePhaseOwners,
	readDueVerificationAssets,
	readScheduledWork,
	type ScheduledWork,
} from "@repo/database";
import { createSnapshotReader } from "@repo/database/client";
import { PrismaClient } from "@repo/database/generated-client";
import {
	FINALIZATION_RECOVERY_EXHAUSTED_CODE,
	FINALIZATION_RECOVERY_MAX_ATTEMPTS,
} from "@repo/database/media-finalization-recovery";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isExplicitVideoVerificationTarget } from "../../../../tests/load/video-verification-target";
import {
	FINALIZATION_RECOVERY_EXHAUSTED_ACTION,
	createDatabaseFinalizingGenerationRecoveryStore,
} from "./finalization-recovery-store";
import { recoverFinalizingGenerations } from "./recover-finalizing-generations";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const NOW = new Date("2026-08-24T08:00:00.000Z");
const STALE_BEFORE = new Date("2026-08-24T07:55:00.000Z");
const TEST_PREFIX = `finalization-recovery-${crypto.randomUUID()}`;

const guestTick = {
	now: new Date("2026-12-01T00:10:00Z"),
	guestEnvironmentEnabled: true,
	guestPromotionPeriod: "probe",
	guestRiskBudgetMicros: 100n,
};
let client: PrismaClient;

describe("database finalizing-generation recovery", () => {
	beforeAll(() => {
		assertSafeTestDatabaseUrl(TEST_DATABASE_URL);
		client = new PrismaClient({
			adapter: new PrismaPg({ connectionString: TEST_DATABASE_URL! }),
		});
	});

	afterAll(async () => {
		if (!client) return;
		const jobs = await client.generationJob.findMany({
			where: { ownerId: { startsWith: TEST_PREFIX } },
			select: { id: true },
		});
		const jobIds = jobs.map((job) => job.id);
		await client.$transaction([
			client.outboxEvent.deleteMany({ where: { aggregateId: { in: jobIds } } }),
			client.auditLog.deleteMany({
				where: { targetType: "GENERATION_JOB", targetId: { in: jobIds } },
			}),
			client.generationAttempt.deleteMany({ where: { jobId: { in: jobIds } } }),
			client.creditReservation.deleteMany({ where: { jobId: { in: jobIds } } }),
			client.generationJob.deleteMany({ where: { id: { in: jobIds } } }),
			client.generationQuote.deleteMany({
				where: { ownerId: { startsWith: TEST_PREFIX } },
			}),
			client.creditAccount.deleteMany({
				where: { ownerId: { startsWith: TEST_PREFIX } },
			}),
		]);
		await client.$disconnect();
	});

	it("matches the normal driver on an isolated scheduled read", async ({ onTestFinished }) => {
		const reader = createSnapshotReader(TEST_DATABASE_URL!);
		onTestFinished(() => reader.$disconnect());
		const policy = {
			provider: "seeapi",
			rule: "rule",
			version: "version",
			autoDelete: false,
			fiveMinute: guestTick,
			uploadsAt: new Date(),
		};
		const expected = await readScheduledWork(client, policy);
		await expect(readScheduledWork(reader, policy)).resolves.toEqual(expected);
		const input = { limit: 25, now: new Date() };
		await expect(readDueVerificationAssets(reader, policy, input)).resolves.toEqual(
			await readDueVerificationAssets(client, policy, input),
		);
	});

	it("only omits guest maintenance after a clean expiry and safety snapshot", async () => {
		await client.$transaction(
			async (tx) => {
				for (const table of [
					"guest_media_trial",
					"guest_link_intent",
					"guest_session_bootstrap",
					"guest_abuse_bucket",
					"guest_risk_budget_bucket",
					"guest_result_access_grant",
					"session",
					"user",
					"media_asset",
					"generation_job",
					"generation_attempt",
					"generation_job_asset",
					"runtime_config_override",
					"outbox_event",
				] as const)
					await tx.$executeRawUnsafe(
						`CREATE TEMP TABLE "${table}" ON COMMIT DROP AS SELECT * FROM public."${table}" WITH NO DATA`,
					);
				const due = async (
					expected: boolean,
					options: {
						budget?: bigint | null;
						autoDelete?: boolean;
						enabled?: boolean;
						tick?: boolean;
					} = {},
				) => {
					const { budget = 100n, autoDelete = false, enabled = true, tick = true } = options;
					const { guest } = await readScheduledWork(tx, {
						provider: "seeapi",
						rule: "rule",
						version: "version",
						autoDelete,
						uploadsAt: null,
						fiveMinute: tick
							? { ...guestTick, guestRiskBudgetMicros: budget, guestEnvironmentEnabled: enabled }
							: null,
					});
					expect(guest).toBe(expected);
				};
				const { now } = guestTick;
				await due(false);
				for (const table of [
					"guest_abuse_bucket",
					"guest_risk_budget_bucket",
					"guest_result_access_grant",
				] as const) {
					await tx.$executeRawUnsafe(`INSERT INTO pg_temp.${table} ("expiresAt") VALUES ($1)`, now);
					await due(true, { enabled: false });
					await due(false, { tick: false });
					await tx.$executeRawUnsafe(`DELETE FROM pg_temp.${table}`);
				}
				await tx.$executeRaw`INSERT INTO pg_temp.guest_session_bootstrap ("expiresAt","principalLeaseExpiresAt") VALUES (${now},${now}::timestamp+interval '1 second')`;
				await due(false);
				await tx.$executeRaw`UPDATE pg_temp.guest_session_bootstrap SET "principalLeaseExpiresAt"=${now}`;
				await due(true);
				await tx.$executeRaw`DELETE FROM pg_temp.guest_session_bootstrap`;
				await tx.$executeRaw`INSERT INTO pg_temp."user" (id,"isAnonymous") VALUES ('owner',true)`;
				await tx.$executeRaw`INSERT INTO pg_temp."session" ("userId","expiresAt") VALUES ('owner',${now}::timestamp+interval '1 second')`;
				await tx.$executeRaw`INSERT INTO pg_temp.guest_link_intent ("anonymousOwnerId","expiresAt") VALUES ('owner',${now})`;
				await due(false);
				// The session column is timestamp without time zone. It is still
				// live for one second, including when the connection is east of UTC.
				await tx.$executeRaw`SET LOCAL TIME ZONE 'Asia/Shanghai'`;
				await due(false);
				await tx.$executeRaw`SET LOCAL TIME ZONE 'UTC'`;
				await tx.$executeRaw`UPDATE pg_temp."user" SET "isAnonymous"=false`;
				await due(true);
				await tx.$executeRaw`UPDATE pg_temp."user" SET "isAnonymous"=true`;
				await tx.$executeRaw`DELETE FROM pg_temp."session"`;
				await due(true);
				await tx.$executeRaw`DELETE FROM pg_temp.guest_link_intent`;
				await tx.$executeRaw`INSERT INTO pg_temp."session" ("userId","expiresAt") VALUES ('owner',${now})`;
				await due(true);
				await tx.$executeRaw`DELETE FROM pg_temp."session"`;
				await tx.$executeRaw`INSERT INTO pg_temp.media_asset(id,"retentionClass","deleteAfter","mimeType","verificationEngine",status)
				VALUES ('asset','GUEST_TRIAL',${now},'image/jpeg','legacy','READY')`;
				await due(false);
				await due(true, { autoDelete: true });
				await tx.$executeRaw`INSERT INTO pg_temp.guest_media_trial (id,"ownerId","sourceAssetId","currentJobId","promotionPeriod","riskState","frozenQuotedRiskMicros","expiresAt")
				VALUES ('trial','owner','asset','job','probe','HELD',89,${now})`;
				await due(false); // The paused asset still protects its expired owner.
				await tx.$executeRaw`UPDATE pg_temp.guest_media_trial SET "abuseEvidenceExpiresAt"=${now}`;
				await due(true);
				await tx.$executeRaw`UPDATE pg_temp.guest_media_trial SET "abuseEvidenceDeletedAt"=${now}`;
				await tx.$executeRaw`INSERT INTO pg_temp.generation_job (id,"executionEngine","guestTrialId","serviceClass",status)
				VALUES ('job','legacy','trial','GUEST_SLOW','DISPATCH_QUEUED')`;
				await due(true);
				await tx.$executeRaw`INSERT INTO pg_temp.generation_attempt ("jobId","providerCostMicros") VALUES ('job',89)`;
				await due(false);
				await tx.$executeRaw`INSERT INTO pg_temp.runtime_config_override ("configKey",active,version,value) VALUES
				('media.guestGeneration.enabled',true,1,'true')`;
				await due(false);
				await due(true, { budget: 0n });
				// One micro below the limit must not round up through JSON's Number type.
				const largeBudget = 100_000_000_000_000_000n;
				await tx.$executeRaw`UPDATE pg_temp.guest_media_trial SET "frozenQuotedRiskMicros"=89999999999999999`;
				await due(false, { budget: largeBudget });
				await tx.$executeRaw`UPDATE pg_temp.guest_media_trial SET "frozenQuotedRiskMicros"=90000000000000000`;
				await due(true, { budget: largeBudget });
				await tx.$executeRaw`UPDATE pg_temp.guest_media_trial SET "frozenQuotedRiskMicros"=90,"riskState"='COMMITTED'`;
				await due(true);
				await due(false, { enabled: false });
				await due(false, { budget: null });
				await tx.$executeRaw`UPDATE pg_temp.generation_attempt SET "providerCostMicros"=91`;
				await due(true, { budget: null });
				await tx.$executeRaw`UPDATE pg_temp.generation_attempt SET "providerCostMicros"=90`;
				await tx.$executeRaw`UPDATE pg_temp.generation_job SET "failureCode"='GUEST_WATERMARK_FAILED'`;
				await due(true, { budget: null });
				await tx.$executeRaw`UPDATE pg_temp.runtime_config_override SET value='false'`;
				await due(false);
				await tx.$executeRaw`UPDATE pg_temp.media_asset SET status='DELETED',"deletedAt"=${now}`;
				await due(true);
				// Every unfinished cleanup, including a dead letter, keeps the owner.
				await tx.$executeRaw`INSERT INTO pg_temp.outbox_event ("aggregateId","eventType") VALUES ('asset','MEDIA_OBJECT_DELETE')`;
				const statuses = await tx.$queryRaw<
					Array<{ status: string }>
				>`SELECT unnest(enum_range(NULL::"OutboxEventStatus"))::text AS status`;
				for (const { status } of statuses) {
					await tx.$executeRaw`UPDATE pg_temp.outbox_event SET status=${status}::"OutboxEventStatus"`;
					await due(status === "PROCESSED");
				}
				await tx.$executeRaw`UPDATE pg_temp.outbox_event SET status='PROCESSED'`;
				await tx.$executeRaw`INSERT INTO pg_temp.media_asset (id,status) VALUES ('output','READY')`;
				await tx.$executeRaw`INSERT INTO pg_temp.generation_job_asset ("jobId","assetId") VALUES ('job','output')`;
				await due(false);
				await tx.$executeRaw`UPDATE pg_temp.media_asset SET status='DELETED',"deletedAt"=${now} WHERE id='output'`;
				await due(true);
				await tx.$executeRaw`UPDATE pg_temp.outbox_event SET "aggregateId"='output',status='DEAD_LETTER'`;
				await due(false);
			},
			{ timeout: 20_000 },
		);
	});

	it("skips only proven empty maintenance scopes, including non-Outbox recovery", async () => {
		await client.$transaction(async (tx) => {
			for (const table of [
				"video_execution",
				"video_template_execution",
				"provider_webhook_event",
				"storage_usage_reservation",
				"generation_job",
				"generation_attempt",
				"credit_reservation",
				"image_pass_reservation",
				"payment_event",
				"media_asset",
				"media_output_origin",
				"media_workflow_phase_owner",
				"outbox_event",
				"generation_draft",
				"media_upload_session",
				"growth_event",
				"traffic_aggregate",
				"rate_limit_bucket",
				"guest_media_trial",
				"guest_link_intent",
				"guest_session_bootstrap",
				"guest_abuse_bucket",
				"guest_risk_budget_bucket",
				"guest_result_access_grant",
				"session",
				"user",
				"generation_job_asset",
				"runtime_config_override",
			] as const)
				await tx.$executeRawUnsafe(
					`CREATE TEMP TABLE "${table}" ON COMMIT DROP AS SELECT * FROM public."${table}" WITH NO DATA`,
				);
			const expectWork = async (
				expected: Partial<ScheduledWork> = {},
				{ autoDelete = false, reconcile = false, uploadsAt = null as Date | null } = {},
			) => {
				const work = await readScheduledWork(tx, {
					provider: "seeapi",
					rule: "rule",
					version: "version",
					autoDelete,
					fiveMinute: reconcile ? guestTick : null,
					uploadsAt,
				});
				expect(work).toEqual({
					copies: false,
					outbox: false,
					finalization: false,
					verification: false,
					payments: false,
					reconcile: false,
					guest: false,
					drafts: false,
					uploads: false,
					analytics: false,
					cleanup: false,
					videoRecovery: false,
					videoCleanup: false,
					...expected,
				});
			};
			const quarter = { uploadsAt: new Date("2026-12-01T00:15:00.000Z") };
			await expectWork({}, quarter);
			await tx.$executeRaw`INSERT INTO pg_temp.video_execution (stage) VALUES ('QUEUED')`;
			await expectWork({ videoRecovery: true });
			await tx.$executeRaw`UPDATE pg_temp.video_execution SET stage='READY'`;
			await expectWork();
			await tx.$executeRaw`INSERT INTO pg_temp.provider_webhook_event (provider,status)
				VALUES ('kie-video-v1','RECEIVED')`;
			await expectWork({ videoRecovery: true });
			await tx.$executeRaw`UPDATE pg_temp.provider_webhook_event SET status='PROCESSED'`;
			await expectWork();
			await tx.$executeRaw`INSERT INTO pg_temp.media_asset
				(id,kind,"verificationEngine","objectKey","createdAt",status,"byteSize") VALUES
				('material','INPUT','video-workflow-v1','users/admin/source-templates/key',now()-interval '2 days','READY',11),
				('photo','INPUT','video-workflow-v1','users/test/input',now(),'UPLOADING',12)`;
			await tx.$executeRaw`INSERT INTO pg_temp.media_upload_session (id,"assetId",status,"expiresAt")
				VALUES ('upload','photo','PENDING',now()-interval '3 minutes')`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.media_upload_session SET "expiresAt"=now()-interval '11 minutes'`;
			await expectWork({ videoCleanup: true });
			await tx.$executeRaw`INSERT INTO pg_temp.generation_job_asset ("assetId") VALUES ('photo')`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.media_upload_session SET status='COMPLETED',
				"completedAt"=now()-interval '11 minutes',"stagingObjectKey"='users/test/stage'`;
			await expectWork({ videoCleanup: true });
			await tx.$executeRaw`UPDATE pg_temp.media_upload_session SET "stagingObjectKey"=NULL`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "objectKey"='users/test/input.video-input.png' WHERE id='photo'`;
			await tx.$executeRaw`INSERT INTO pg_temp.storage_usage_reservation ("referenceKey",status,bytes)
				VALUES ('media-upload:upload','COMMITTED',20)`;
			await expectWork({ videoCleanup: true });
			await tx.$executeRaw`UPDATE pg_temp.storage_usage_reservation SET bytes=12`;
			await expectWork();
			await tx.$executeRaw`DELETE FROM pg_temp.generation_job_asset`;
			await tx.$executeRaw`DELETE FROM pg_temp.media_upload_session`;
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "createdAt"=now()-interval '2 days' WHERE id='photo'`;
			await expectWork({ videoCleanup: true });
			await tx.$executeRaw`INSERT INTO pg_temp.video_template_execution ("sceneAssetId") VALUES ('photo')`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "deleteAfter"=now()-interval '1 day' WHERE id='photo'`;
			await expectWork({ videoCleanup: true });
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "videoCleanupCompletedAt"=now() WHERE id='photo'`;
			await expectWork();
			await tx.$executeRaw`INSERT INTO pg_temp.media_asset (id,kind,"verificationEngine","createdAt",status)
				VALUES ('orphan','OUTPUT','video-workflow-v1',now()-interval '31 days','VERIFYING')`;
			await expectWork({ videoCleanup: true });
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET status='READY' WHERE id='orphan'`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "deleteAfter"=now() WHERE id='orphan'`;
			await expectWork({ videoCleanup: true });
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "deleteAfter"=NULL,"deletedAt"=now() WHERE id='orphan'`;
			await expectWork({ videoCleanup: true });
			await tx.$executeRaw`DELETE FROM pg_temp.media_asset`;
			await tx.$executeRaw`INSERT INTO pg_temp.generation_draft (status,"expiresAt") VALUES
				('SUBMITTED',now()-interval '2 years'), ('ACTIVE',${quarter.uploadsAt}::timestamptz+interval '1 second')`;
			await expectWork({}, quarter);
			await tx.$executeRaw`UPDATE pg_temp.generation_draft SET "expiresAt"=${quarter.uploadsAt}`;
			await expectWork({ drafts: true }, quarter);
			await expectWork();
			await tx.$executeRaw`DELETE FROM pg_temp.generation_draft`;
			await tx.$executeRaw`INSERT INTO pg_temp.media_asset (id,"ownerType","verificationEngine") VALUES
				('input','USER','legacy'), ('video','USER','video-workflow-v1'), ('org','ORGANIZATION','legacy')`;
			await tx.$executeRaw`INSERT INTO pg_temp.media_upload_session ("assetId",status,"expiresAt","finalizationLeaseExpiresAt") VALUES
				('video','PENDING',${quarter.uploadsAt},NULL), ('org','PENDING',${quarter.uploadsAt},NULL),
				('input','FINALIZING',${quarter.uploadsAt},${quarter.uploadsAt}::timestamptz+interval '1 second')`;
			await expectWork({}, quarter);
			await tx.$executeRaw`UPDATE pg_temp.media_upload_session SET "finalizationLeaseExpiresAt"=${quarter.uploadsAt}`;
			await expectWork({ uploads: true }, quarter);
			await tx.$executeRaw`UPDATE pg_temp.media_upload_session SET status='PENDING'`;
			await expectWork({ uploads: true }, quarter);
			await tx.$executeRaw`DELETE FROM pg_temp.media_upload_session`;
			await tx.$executeRaw`DELETE FROM pg_temp.media_asset`;
			await tx.$executeRaw`INSERT INTO pg_temp.growth_event ("createdAt") VALUES (now()-interval '91 days')`;
			await expectWork({ analytics: true }, quarter);
			await tx.$executeRaw`DELETE FROM pg_temp.growth_event`;
			await tx.$executeRaw`INSERT INTO pg_temp.traffic_aggregate (hour) VALUES (now()-interval '91 days')`;
			await expectWork({ analytics: true }, quarter);
			await tx.$executeRaw`DELETE FROM pg_temp.traffic_aggregate`;
			await tx.$executeRaw`INSERT INTO pg_temp.rate_limit_bucket (action,"windowEnd") VALUES
				('other',now()-interval '2 days'),('analytics:aggregate',now()-interval '1 hour')`;
			await expectWork({}, quarter);
			await tx.$executeRaw`INSERT INTO pg_temp.rate_limit_bucket (action,"windowEnd") VALUES ('analytics:ingest',now()-interval '2 days')`;
			await expectWork({ analytics: true }, quarter);
			await tx.$executeRaw`INSERT INTO pg_temp.generation_draft (status,"expiresAt") VALUES ('ACTIVE',${quarter.uploadsAt})`;
			await expectWork({ drafts: true, analytics: true }, quarter);
			await expectWork({}, { reconcile: true });
			for (const status of ["SUBMISSION_UNCERTAIN", "SUBMITTED", "RUNNING"]) {
				// Even an unbound attempt with a future deadline must not suppress its sweep.
				await tx.$executeRaw`INSERT INTO pg_temp.generation_attempt ("status","nextReconcileAt") VALUES
					(${status}::"GenerationAttemptStatus", now()+interval '15 minutes')`;
				await expectWork();
				await expectWork({ reconcile: true }, { reconcile: true });
				await tx.$executeRaw`DELETE FROM pg_temp.generation_attempt`;
			}
			await tx.$executeRaw`INSERT INTO pg_temp.generation_attempt ("status") VALUES ('SUCCEEDED')`;
			await expectWork({}, { reconcile: true });
			await tx.$executeRaw`INSERT INTO pg_temp.outbox_event ("eventType","aggregateType","status","availableAt","lastError")
				VALUES ('MEDIA_OBJECT_DELETE','MEDIA_ASSET','PENDING',now(),'MEDIA_IMAGE_AUTOMATIC_DELETION_PAUSED')`;
			await expectWork();
			await expectWork({ cleanup: true }, { autoDelete: true });
			// A matching diagnostic alone cannot park any other scope or event.
			await tx.$executeRaw`INSERT INTO pg_temp.outbox_event ("eventType","aggregateType","status","availableAt","lastError")
				VALUES ('PAYMENT_EVENT_RECEIVED','PAYMENT_EVENT','PENDING',now(),'MEDIA_IMAGE_AUTOMATIC_DELETION_PAUSED'),
					('ACCOUNT_INPUT_COPY_ORPHAN_CHECK','MEDIA_ASSET','PENDING',now(),'MEDIA_IMAGE_AUTOMATIC_DELETION_PAUSED')`;
			await expectWork({ outbox: true, cleanup: true });
			await tx.$executeRaw`DELETE FROM pg_temp.outbox_event WHERE "eventType" IN ('PAYMENT_EVENT_RECEIVED','ACCOUNT_INPUT_COPY_ORPHAN_CHECK')`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.outbox_event SET "lastError"=NULL`;
			await expectWork({ cleanup: true });
			await tx.$executeRaw`INSERT INTO pg_temp.outbox_event ("eventType","status","leasedUntil","availableAt")
				VALUES ('GENERATION_DISPATCH','LEASED',now()+interval '1 hour',now())`;
			await expectWork({ cleanup: true });
			await tx.$executeRaw`UPDATE pg_temp.outbox_event SET "leasedUntil"=now()-interval '1 minute'`;
			await expectWork({ outbox: true, cleanup: true });
			await tx.$executeRaw`UPDATE pg_temp.outbox_event SET "status"='PROCESSED'`;
			await expectWork();
			await tx.$executeRaw`INSERT INTO pg_temp.media_output_origin ("assetId","archiveState") VALUES ('asset','PENDING')`;
			await tx.$executeRaw`INSERT INTO pg_temp.outbox_event (id,"eventType","aggregateType","aggregateId","status","availableAt","lastError","createdAt")
				VALUES ('archive','MEDIA_OUTPUT_ARCHIVE','MEDIA_ASSET','asset','PENDING',now()+interval '1 hour','EXECUTION_IN_PROGRESS:abc',now())`;
			await expectWork({ verification: true });
			await tx.$executeRaw`UPDATE pg_temp.outbox_event SET "lastError"=NULL WHERE id='archive'`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.outbox_event SET status='PROCESSED' WHERE id='archive'`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.outbox_event SET "createdAt"=now()-interval '16 minutes' WHERE id='archive'`;
			await expectWork({ verification: true });
			await tx.$executeRaw`INSERT INTO pg_temp.outbox_event (id,"eventType","aggregateType","aggregateId",status,"availableAt","createdAt")
				VALUES ('retry','MEDIA_OUTPUT_ARCHIVE','MEDIA_ASSET','asset','PENDING',now()+interval '1 hour',now()-interval '16 minutes')`;
			await expectWork();
			await tx.$executeRaw`DELETE FROM pg_temp.outbox_event WHERE id='retry'`;
			await tx.$executeRaw`UPDATE pg_temp.media_output_origin SET "leaseToken"='live', "leasedUntil"=now()+interval '1 hour'`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.media_output_origin SET "leasedUntil"=now()-interval '1 minute'`;
			await expectWork({ verification: true });
			await tx.$executeRaw`DELETE FROM pg_temp.media_output_origin`;
			await expectWork();
			await tx.$executeRaw`INSERT INTO pg_temp.outbox_event ("eventType","status","availableAt","payload")
				VALUES ('ACCOUNT_INPUT_COPY_INTENT','PROCESSED',now(),'{"phase":"READY","uncertainWriter":true}')`;
			await expectWork({ copies: true });
			await tx.$executeRaw`UPDATE pg_temp.outbox_event SET "payload"='{"phase":"COPYING"}'`;
			await expectWork({ copies: true });
			await tx.$executeRaw`UPDATE pg_temp.outbox_event SET "payload"='{"phase":"READY"}'`;
			await expectWork();

			// An old receipt cannot be cleaned while its matching subject is in use.
			await tx.$executeRaw`INSERT INTO pg_temp.media_asset
				(id,"verificationGeneration","verificationLeasedUntil") VALUES ('input',2,now()+interval '1 hour')`;
			await tx.$executeRaw`INSERT INTO pg_temp.generation_attempt
				(id,"reconcileLeasedUntil") VALUES ('attempt',now()+interval '1 hour')`;
			await tx.$executeRaw`INSERT INTO pg_temp.media_workflow_phase_owner
				("phaseKey","phaseKind","subjectId",generation,"leasedUntil") VALUES
				('review','verification','input',2,now()-interval '2 days'),
				('model','generation','attempt',0,now()-interval '2 days')`;
			await expectWork();
			expect(await deleteExpiredImagePhaseOwners({ limit: 100 }, tx)).toBe(0);
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "verificationGeneration"=3 WHERE id='input'`;
			await expectWork({ verification: true });
			expect(await deleteExpiredImagePhaseOwners({ limit: 100 }, tx)).toBe(1);
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.generation_attempt SET "reconcileLeasedUntil"=now() WHERE id='attempt'`;
			await expectWork({ verification: true });
			expect(await deleteExpiredImagePhaseOwners({ limit: 100 }, tx)).toBe(1);
			await tx.$executeRaw`DELETE FROM pg_temp.media_asset WHERE id='input'`;
			await tx.$executeRaw`DELETE FROM pg_temp.generation_attempt WHERE id='attempt'`;
			await expectWork();
			await tx.$executeRaw`INSERT INTO pg_temp.media_asset ("kind","verificationEngine","status","verificationProvider","verificationRuleVersion","verificationPolicyVersion","verificationValidUntil")
				VALUES ('INPUT','legacy','READY','seeapi','rule','version',now()+interval '1 day')`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "verificationPolicyVersion"='historical'`;
			await expectWork({ verification: true });
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "verificationPolicyVersion"='version',"verificationValidUntil"=now()`;
			await expectWork({ verification: true });
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "verificationProvider"='sightengine'`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "verificationProvider"=NULL, "status"='VERIFYING'`;
			await expectWork({ verification: true });
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "verificationLeaseToken"='lease', "verificationLeasedUntil"=now()+interval '5 minutes'`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "verificationLeasedUntil"=now()+interval '2 seconds'`;
			await expectWork({ verification: true });
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "status"='QUARANTINED'`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "verificationLastErrorCode"='LEGACY_EVIDENCE_UNTRUSTED'`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "deletedAt"=now()`;
			await expectWork();
			await tx.$executeRaw`INSERT INTO pg_temp.generation_job
				("id","executionEngine","status","ownerId","fundingSource","creditsReserved","updatedAt","finalizationRetryCount")
				VALUES ('job','legacy','CANCELED','owner','IMAGE_PASS',0,now()-interval '1 day',0),
					('video','video-workflow-v1','FINALIZING','owner','CREDITS',5,now()-interval '1 day',0)`;
			await expectWork();
			await tx.$executeRaw`INSERT INTO pg_temp.image_pass_reservation ("jobId","ownerId","status") VALUES ('job','other','ACTIVE')`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.image_pass_reservation SET "ownerId"='owner'`;
			await expectWork({ finalization: true });
			await tx.$executeRaw`UPDATE pg_temp.generation_job SET "nextFinalizeAt"=now()+interval '10 minutes'`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.generation_job SET "nextFinalizeAt"=now()+interval '2 seconds'`;
			await expectWork({ finalization: true });
			await tx.$executeRaw`DELETE FROM pg_temp.image_pass_reservation`;
			await tx.$executeRaw`UPDATE pg_temp.generation_job SET "fundingSource"='CREDITS',"creditsReserved"=5,"nextFinalizeAt"=NULL`;
			await tx.$executeRaw`INSERT INTO pg_temp.credit_reservation ("jobId","status") VALUES ('job','ACTIVE')`;
			await expectWork({ finalization: true });
			await tx.$executeRaw`INSERT INTO pg_temp.outbox_event ("aggregateType","aggregateId","eventType","status","availableAt")
				VALUES ('GENERATION_JOB','job','GENERATION_SETTLE','PENDING',now()+interval '1 hour')`;
			await expectWork();
			await tx.$executeRaw`UPDATE pg_temp.outbox_event SET status='DEAD_LETTER' WHERE "aggregateId"='job'`;
			await expectWork({ finalization: true });
			await tx.$executeRaw`UPDATE pg_temp.credit_reservation SET "status" = 'RELEASED'`;
			await expectWork();
			await tx.$executeRaw`INSERT INTO pg_temp.payment_event ("status","processingLeasedUntil") VALUES ('PROCESSING',now()+interval '1 minute')`;
			await expectWork({ payments: true });
			await tx.$executeRaw`INSERT INTO pg_temp.generation_job ("id","executionEngine","status","nextFinalizeAt","updatedAt","finalizationRetryCount") VALUES ('new','legacy','FINALIZING',now()+interval '1 minute',now(),0)`;
			await expectWork({ payments: true });
			await tx.$executeRaw`UPDATE pg_temp.generation_job SET "nextFinalizeAt"=NULL WHERE id='new'`;
			await expectWork({ payments: true });
			await tx.$executeRaw`UPDATE pg_temp.generation_job SET "updatedAt"=now()-interval '6 minutes' WHERE id='new'`;
			await tx.$executeRaw`UPDATE pg_temp.payment_event SET "processingLeasedUntil" = now()-interval '1 minute'`;
			await expectWork({ payments: true, finalization: true });
			await tx.$executeRaw`UPDATE pg_temp.generation_job SET "finalizationRetryCount"=8,
				"finalizationErrorCode"='FINALIZATION_RECOVERY_EXHAUSTED' WHERE id='new'`;
			await expectWork({ payments: true });
		});
	});

	it("orders and limits only recoverable reviews across both policy ranges, nulls and transfer fences", async () => {
		await client.$transaction(async (tx) => {
			await tx.$executeRaw`CREATE TEMP TABLE media_asset ON COMMIT DROP AS
				SELECT * FROM public.media_asset WITH NO DATA`;
			// Exercise every prefix of the policy key, including incomplete approvals.
			await tx.$executeRaw`INSERT INTO pg_temp.media_asset
				("id","kind","verificationEngine","status","verificationProvider","verificationRuleVersion",
				 "verificationPolicyVersion","verificationValidUntil","updatedAt")
				SELECT row_number() OVER ()::text,'INPUT','legacy','READY',p,r,v,t,now()
				FROM unnest(ARRAY[NULL,'a','seeapi','z','sightengine-v1']) p
				CROSS JOIN unnest(ARRAY[NULL,'a','rule','z']) r
				CROSS JOIN unnest(ARRAY[NULL,'a','version','z']) v
				CROSS JOIN unnest(ARRAY[NULL,'2020-01-01','2040-01-01']::timestamptz[]) t`;
			await tx.$executeRaw`INSERT INTO pg_temp.media_asset
				("id","kind","verificationEngine","status","verificationLastErrorCode","outputTransferToken",
				"finalizedAt","checksum","byteSize","updatedAt")
				VALUES
				('retired','INPUT','legacy','VERIFYING',NULL,NULL,NULL,NULL,1,now()-interval '2 days'),
				('transferring','OUTPUT','legacy','VERIFYING',NULL,'token',now(),'abc',1,now()-interval '2 days'),
				('unfinished','OUTPUT','legacy','VERIFYING',NULL,NULL,NULL,'abc',1,now()-interval '2 days'),
				('empty','OUTPUT','legacy','VERIFYING',NULL,NULL,now(),'abc',0,now()-interval '2 days'),
				('checksum','OUTPUT','legacy','VERIFYING',NULL,NULL,now(),NULL,1,now()-interval '2 days'),
				('video','INPUT','video-workflow-v1','VERIFYING',NULL,NULL,NULL,NULL,1,now()-interval '2 days'),
				('retry','INPUT','legacy','VERIFYING',NULL,NULL,NULL,NULL,1,now()-interval '1 day'),
				('recheck','INPUT','legacy','QUARANTINED','LEGACY_EVIDENCE_UNTRUSTED',NULL,NULL,NULL,1,now()-interval '1 day')`;
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "verificationProvider"='sightengine-legacy' WHERE "id"='retired'`;
			const policy = { provider: "seeapi", rule: "rule", version: "version" };
			const read = async (limit: number) =>
				(await readDueVerificationAssets(tx, policy, { now: NOW, limit })).map((row) => row.id);
			const expected = await tx.$queryRaw<Array<{ id: string }>>`
				SELECT "id" FROM pg_temp.media_asset WHERE "status"='READY'
				AND ("verificationProvider" IS NULL OR "verificationProvider" NOT LIKE '%sightengine%')
				AND ("verificationValidUntil" <= ${NOW} OR "verificationProvider" <> 'seeapi'
					OR "verificationRuleVersion" <> 'rule' OR "verificationPolicyVersion" <> 'version')
				ORDER BY "updatedAt","id"`;
			const due = ["retry", ...expected.map((row) => row.id)];
			expect(await read(2)).toEqual(due.slice(0, 2));
			expect(await read(300)).toEqual(due);
		});
	});

	it("keeps expired temporary approvals out of minute recovery unless an unsent job needs a decision", async () => {
		await client.$transaction(async (tx) => {
			for (const table of [
				"media_asset",
				"generation_job",
				"generation_job_asset",
				"media_workflow_phase_owner",
				"media_output_origin",
				"outbox_event",
			] as const)
				await tx.$executeRawUnsafe(
					`CREATE TEMP TABLE "${table}" ON COMMIT DROP AS SELECT * FROM public."${table}" WITH NO DATA`,
				);
			const policy = { provider: "seeapi", rule: "rule", version: "version" };
			const check = async (expected: string | undefined) => {
				const work = await readScheduledWork(tx, {
					...policy,
					fiveMinute: null,
					uploadsAt: null,
					autoDelete: false,
				});
				expect(work.verification).toBe(Boolean(expected));
				const batch = await readDueVerificationAssets(tx, policy, { now: new Date(), limit: 1 });
				expect(batch.map((row) => row.id)).toEqual(expected ? [expected] : []);
			};
			await tx.$executeRaw`INSERT INTO pg_temp.media_asset
				(id,kind,"objectKey","verificationEngine",status,"verificationGeneration","verificationProvider",
				 "verificationRuleVersion","verificationPolicyVersion","verificationValidUntil","deleteAfter","updatedAt")
				VALUES ('old','INPUT','users/temporary-references/v1/a/old','legacy','READY',1,'seeapi',
					'rule','version',now()-interval '1 hour',now()-interval '1 day',now()-interval '2 days')`;
			await tx.$executeRaw`INSERT INTO pg_temp.generation_job (id,"executionEngine",status) VALUES
				('done','legacy','SUCCEEDED'),('failed','legacy','FAILED'),('other','video-workflow-v1','RESERVED')`;
			await tx.$executeRaw`INSERT INTO pg_temp.generation_job_asset ("assetId","jobId",role)
				SELECT 'old',id,'INPUT' FROM pg_temp.generation_job`;
			await check(undefined);
			await tx.$executeRaw`UPDATE pg_temp.generation_job SET status='RESERVED' WHERE id='failed'`;
			await check("old");
			await tx.$executeRaw`UPDATE pg_temp.generation_job SET status='DISPATCH_QUEUED' WHERE id='failed'`;
			await check("old");
			await tx.$executeRaw`UPDATE pg_temp.generation_job SET status='FAILED' WHERE id='failed'`;
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "deleteAfter"=NULL,"verificationPolicyVersion"='stale'`;
			await check(undefined);
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "deleteAfter"=now()+interval '1 hour'`;
			await check("old");
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET "deleteAfter"=now()-interval '1 day',status='VERIFYING'`;
			await check("old");
			await tx.$executeRaw`UPDATE pg_temp.media_asset SET status='READY'`;
			await tx.$executeRaw`INSERT INTO pg_temp.media_asset
				(id,kind,"objectKey","verificationEngine",status,"verificationGeneration","updatedAt")
				VALUES ('next','INPUT','account/file','legacy','VERIFYING',2,now())`;
			await tx.$executeRaw`INSERT INTO pg_temp.media_workflow_phase_owner
				("phaseKind","subjectId",generation,"leasedUntil") VALUES
				('verification','next',1,now()+interval '1 hour'),('provider','next',2,now()+interval '1 hour')`;
			await check("next");
			await tx.$executeRaw`UPDATE pg_temp.media_workflow_phase_owner SET generation=2`;
			await check(undefined);
			await tx.$executeRaw`UPDATE pg_temp.media_workflow_phase_owner SET "leasedUntil"=now()-interval '1 second'`;
			await check("next");
		});
	});

	it("scans due or stale FINALIZING jobs and CANCELED jobs with active reservations", async () => {
		const store = createDatabaseFinalizingGenerationRecoveryStore(client);
		const due = await seedCandidate({ nextFinalizeAt: new Date(NOW.getTime() - 1_000) });
		const stale = await seedCandidate({ nextFinalizeAt: null, updatedAt: STALE_BEFORE });
		const canceled = await seedCandidate({ status: "CANCELED", reservationStatus: "ACTIVE" });
		const future = await seedCandidate({ nextFinalizeAt: new Date(NOW.getTime() + 60_000) });
		const fresh = await seedCandidate({ nextFinalizeAt: null, updatedAt: NOW });
		const released = await seedCandidate({
			status: "CANCELED",
			reservationStatus: "RELEASED",
		});

		const candidates = await store.listCandidates({
			limit: 25,
			now: NOW,
			staleBefore: STALE_BEFORE,
		});
		const candidateIds = new Set(candidates.map((candidate) => candidate.jobId));

		expect(candidateIds).toContain(due.jobId);
		expect(candidateIds).toContain(stale.jobId);
		expect(candidateIds).toContain(canceled.jobId);
		expect(candidateIds).not.toContain(future.jobId);
		expect(candidateIds).not.toContain(fresh.jobId);
		expect(candidateIds).not.toContain(released.jobId);
	});

	it("scans an unaudited exhausted job once and excludes an already-audited exhaustion", async () => {
		const store = createDatabaseFinalizingGenerationRecoveryStore(client);
		const unaudited = await seedCandidate({
			finalizationRetryCount: FINALIZATION_RECOVERY_MAX_ATTEMPTS,
		});
		const audited = await seedCandidate({
			finalizationRetryCount: FINALIZATION_RECOVERY_MAX_ATTEMPTS,
			finalizationErrorCode: FINALIZATION_RECOVERY_EXHAUSTED_CODE,
		});

		const candidates = await store.listCandidates({
			limit: 100,
			now: NOW,
			staleBefore: STALE_BEFORE,
		});
		const candidateIds = new Set(candidates.map((candidate) => candidate.jobId));

		expect(candidateIds).toContain(unaudited.jobId);
		expect(candidateIds).not.toContain(audited.jobId);
	});

	it("keeps a durable SETTLE route when any historical settle outbox checkpoint exists", async () => {
		const store = createDatabaseFinalizingGenerationRecoveryStore(client);
		const seeded = await seedCandidate({ succeededAttempt: true });
		await createOutbox(seeded.jobId, "GENERATION_SETTLE", "PROCESSED");

		await expect(
			store.recoverCandidate({ jobId: seeded.jobId }, { now: NOW, staleBefore: STALE_BEFORE }),
		).resolves.toBe("RECOVERED");

		await expect(recoveryOutboxes(seeded.jobId)).resolves.toEqual([
			expect.objectContaining({
				eventType: "GENERATION_SETTLE",
				payload: expect.objectContaining({ recoveryRoute: "SETTLE", recoveryAttempt: 1 }),
			}),
		]);
		await expect(recoveryState(seeded.jobId)).resolves.toMatchObject({
			finalizationRetryCount: 1,
			finalizationErrorCode: "SETTLEMENT_RECOVERY_QUEUED",
		});
	});

	it("routes a successful provider attempt back through FINALIZE when no settle checkpoint exists", async () => {
		const store = createDatabaseFinalizingGenerationRecoveryStore(client);
		const seeded = await seedCandidate({ succeededAttempt: true });

		await expect(
			store.recoverCandidate({ jobId: seeded.jobId }, { now: NOW, staleBefore: STALE_BEFORE }),
		).resolves.toBe("RECOVERED");

		await expect(recoveryOutboxes(seeded.jobId)).resolves.toEqual([
			expect.objectContaining({
				eventType: "GENERATION_FINALIZE_RETRY",
				payload: expect.objectContaining({ recoveryRoute: "FINALIZE", recoveryAttempt: 1 }),
			}),
		]);
	});

	it("routes a job without a successful provider attempt through SETTLE", async () => {
		const store = createDatabaseFinalizingGenerationRecoveryStore(client);
		const seeded = await seedCandidate();

		await expect(
			store.recoverCandidate({ jobId: seeded.jobId }, { now: NOW, staleBefore: STALE_BEFORE }),
		).resolves.toBe("RECOVERED");
		await expect(recoveryOutboxes(seeded.jobId)).resolves.toEqual([
			expect.objectContaining({ eventType: "GENERATION_SETTLE" }),
		]);
	});

	it("always settles a canceled job that still owns an active reservation", async () => {
		const store = createDatabaseFinalizingGenerationRecoveryStore(client);
		const seeded = await seedCandidate({
			status: "CANCELED",
			reservationStatus: "ACTIVE",
			succeededAttempt: true,
		});

		await expect(
			store.recoverCandidate({ jobId: seeded.jobId }, { now: NOW, staleBefore: STALE_BEFORE }),
		).resolves.toBe("RECOVERED");
		await expect(recoveryOutboxes(seeded.jobId)).resolves.toEqual([
			expect.objectContaining({ eventType: "GENERATION_SETTLE" }),
		]);
	});

	it.each(["PENDING", "LEASED"] as const)(
		"skips an active %s event in the selected recovery class without consuming an attempt",
		async (status) => {
			const store = createDatabaseFinalizingGenerationRecoveryStore(client);
			const finalize = await seedCandidate({ succeededAttempt: true });
			const settle = await seedCandidate();
			await createOutbox(finalize.jobId, "GENERATION_FINALIZE", status);
			await createOutbox(settle.jobId, "GENERATION_SETTLE", status);

			await expect(
				Promise.all([
					store.recoverCandidate(
						{ jobId: finalize.jobId },
						{ now: NOW, staleBefore: STALE_BEFORE },
					),
					store.recoverCandidate({ jobId: settle.jobId }, { now: NOW, staleBefore: STALE_BEFORE }),
				]),
			).resolves.toEqual(["SKIPPED", "SKIPPED"]);
			await expect(recoveryState(finalize.jobId)).resolves.toMatchObject({
				finalizationRetryCount: 0,
			});
			await expect(recoveryState(settle.jobId)).resolves.toMatchObject({
				finalizationRetryCount: 0,
			});
			expect(await recoveryOutboxes(finalize.jobId)).toHaveLength(0);
			expect(await recoveryOutboxes(settle.jobId)).toHaveLength(0);
		},
	);

	it.each(["PROCESSED", "DEAD_LETTER"] as const)(
		"allows a new FINALIZE recovery after a %s event",
		async (status) => {
			const store = createDatabaseFinalizingGenerationRecoveryStore(client);
			const seeded = await seedCandidate({ succeededAttempt: true });
			await createOutbox(seeded.jobId, "GENERATION_FINALIZE", status);

			await expect(
				store.recoverCandidate({ jobId: seeded.jobId }, { now: NOW, staleBefore: STALE_BEFORE }),
			).resolves.toBe("RECOVERED");
			await expect(recoveryOutboxes(seeded.jobId)).resolves.toEqual([
				expect.objectContaining({ eventType: "GENERATION_FINALIZE_RETRY" }),
			]);
		},
	);

	it("excludes pending routes before the batch limit, then rechecks new arrivals under lock", async () => {
		const store = createDatabaseFinalizingGenerationRecoveryStore(client);
		const at = { now: NOW, staleBefore: STALE_BEFORE };
		const held = await seedCandidate({ succeededAttempt: true, nextFinalizeAt: new Date(0) });
		const needed = await seedCandidate({ succeededAttempt: true, nextFinalizeAt: new Date(1) });
		await createOutbox(held.jobId, "GENERATION_FINALIZE_RETRY", "LEASED");
		await createOutbox(needed.jobId, "GENERATION_SETTLE", "PROCESSED");
		// Pending FINALIZE cannot suppress an already-established SETTLE checkpoint.
		await createOutbox(needed.jobId, "GENERATION_FINALIZE", "PENDING");
		expect(await store.listCandidates({ limit: 1, ...at })).toEqual([needed]);
		await createOutbox(needed.jobId, "GENERATION_SETTLE", "PENDING");
		await expect(store.recoverCandidate(needed, at)).resolves.toBe("SKIPPED");
		expect((await recoveryState(needed.jobId)).finalizationRetryCount).toBe(0);
	});

	it("creates one outbox event and increments the retry count once under concurrent recovery", async () => {
		const store = createDatabaseFinalizingGenerationRecoveryStore(client);
		const seeded = await seedCandidate({ succeededAttempt: true });

		const outcomes = await Promise.all([
			store.recoverCandidate({ jobId: seeded.jobId }, { now: NOW, staleBefore: STALE_BEFORE }),
			store.recoverCandidate({ jobId: seeded.jobId }, { now: NOW, staleBefore: STALE_BEFORE }),
		]);

		expect(outcomes.sort()).toEqual(["RECOVERED", "SKIPPED"]);
		expect(await recoveryOutboxes(seeded.jobId)).toHaveLength(1);
		await expect(recoveryState(seeded.jobId)).resolves.toMatchObject({
			finalizationRetryCount: 1,
		});
	});

	it("permits the eighth recovery attempt and schedules the next durable backoff", async () => {
		const store = createDatabaseFinalizingGenerationRecoveryStore(client);
		const seeded = await seedCandidate({ succeededAttempt: true, finalizationRetryCount: 7 });

		await expect(
			store.recoverCandidate({ jobId: seeded.jobId }, { now: NOW, staleBefore: STALE_BEFORE }),
		).resolves.toBe("RECOVERED");
		await expect(recoveryState(seeded.jobId)).resolves.toMatchObject({
			finalizationRetryCount: FINALIZATION_RECOVERY_MAX_ATTEMPTS,
			nextFinalizeAt: new Date(NOW.getTime() + 60 * 60_000),
		});
	});

	it("stops after eight attempts and writes the exhaustion audit exactly once", async () => {
		const store = createDatabaseFinalizingGenerationRecoveryStore(client);
		const seeded = await seedCandidate({
			succeededAttempt: true,
			finalizationRetryCount: FINALIZATION_RECOVERY_MAX_ATTEMPTS,
		});

		await expect(
			Promise.all([
				store.recoverCandidate({ jobId: seeded.jobId }, { now: NOW, staleBefore: STALE_BEFORE }),
				store.recoverCandidate({ jobId: seeded.jobId }, { now: NOW, staleBefore: STALE_BEFORE }),
			]),
		).resolves.toEqual(["EXHAUSTED", "EXHAUSTED"]);
		expect(await recoveryOutboxes(seeded.jobId)).toHaveLength(0);
		await expect(recoveryState(seeded.jobId)).resolves.toMatchObject({
			finalizationRetryCount: FINALIZATION_RECOVERY_MAX_ATTEMPTS,
			finalizationErrorCode: FINALIZATION_RECOVERY_EXHAUSTED_CODE,
			nextFinalizeAt: null,
		});
		expect(
			await client.auditLog.count({
				where: {
					action: FINALIZATION_RECOVERY_EXHAUSTED_ACTION,
					targetType: "GENERATION_JOB",
					targetId: seeded.jobId,
				},
			}),
		).toBe(1);
	});

	it("rolls back a failed candidate and continues recovering later candidates", async () => {
		const store = createDatabaseFinalizingGenerationRecoveryStore(client);
		const broken = await seedCandidate({ succeededAttempt: true });
		const healthy = await seedCandidate({ succeededAttempt: true });
		await createOutbox(
			broken.jobId,
			"GENERATION_FINALIZE_RETRY",
			"PROCESSED",
			`generation-recovery:${broken.jobId}:finalize:1`,
		);

		await expect(
			recoverFinalizingGenerations(
				{ limit: 25 },
				{
					...store,
					listCandidates: async () => [{ jobId: broken.jobId }, { jobId: healthy.jobId }],
					now: () => NOW,
				},
			),
		).resolves.toEqual({ scanned: 2, recovered: 1, skipped: 0, exhausted: 0, failed: 1 });
		await expect(recoveryState(broken.jobId)).resolves.toMatchObject({
			finalizationRetryCount: 0,
		});
		await expect(recoveryState(healthy.jobId)).resolves.toMatchObject({
			finalizationRetryCount: 1,
		});
	});
});

interface SeedCandidateOptions {
	status?: "FINALIZING" | "CANCELED";
	reservationStatus?: "ACTIVE" | "SETTLED" | "RELEASED";
	succeededAttempt?: boolean;
	finalizationRetryCount?: number;
	finalizationErrorCode?: string | null;
	nextFinalizeAt?: Date | null;
	updatedAt?: Date;
}

async function seedCandidate(options: SeedCandidateOptions = {}): Promise<{ jobId: string }> {
	const suffix = crypto.randomUUID();
	const ownerId = `${TEST_PREFIX}-${suffix}`;
	const inputSnapshot = {
		kind: "image-to-image",
		prompt: "recovery test",
		sourceAssetId: `asset_${suffix.replaceAll("-", "")}`,
		skuKey: "nano-banana-2-lite-1k",
		aspectRatio: "auto",
	} as const;
	const pricingSnapshot = {
		credits: "5",
		skuKey: "nano-banana-2-lite-1k",
		routeGraph: kieNanoBanana2LiteRouteGraph(),
	} as const;
	const account = await client.creditAccount.create({
		data: { ownerType: "USER", ownerId, reservedCredits: 5n },
	});
	const quote = await client.generationQuote.create({
		data: {
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			productKey: "image-nano-banana-2-lite",
			catalogVersion: "2026-09-07.1",
			pricingVersion: "2026-09-07.1",
			credits: 5n,
			costMicros: 20_000n,
			inputSnapshot,
			pricingSnapshot,
			expiresAt: new Date(NOW.getTime() + 60_000),
		},
	});
	const job = await client.generationJob.create({
		data: {
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			quoteId: quote.id,
			idempotencyKey: `recovery-${suffix}`,
			productKey: "image-nano-banana-2-lite",
			catalogVersion: "2026-09-07.1",
			pricingVersion: "2026-09-07.1",
			creditsReserved: 5n,
			inputSnapshot,
			pricingSnapshot,
			status: options.status ?? "FINALIZING",
			finalizationRetryCount: options.finalizationRetryCount ?? 0,
			finalizationErrorCode: options.finalizationErrorCode,
			nextFinalizeAt:
				options.nextFinalizeAt === undefined
					? new Date(NOW.getTime() - 60_000)
					: options.nextFinalizeAt,
			terminalAt: options.status === "CANCELED" ? NOW : null,
		},
	});
	if (options.reservationStatus !== undefined || options.status !== "CANCELED") {
		await client.creditReservation.create({
			data: {
				accountId: account.id,
				jobId: job.id,
				amount: 5n,
				status: options.reservationStatus ?? "ACTIVE",
			},
		});
	}
	if (options.succeededAttempt) {
		await client.generationAttempt.create({
			data: {
				jobId: job.id,
				attemptNumber: 1,
				provider: "kie",
				providerModelId: "nano-banana-2-lite",
				status: "SUCCEEDED",
				requestSnapshot: {},
				responseSnapshot: { outputs: [] },
				completedAt: NOW,
			},
		});
	}
	if (options.updatedAt) {
		await client.generationJob.update({
			where: { id: job.id },
			data: { updatedAt: options.updatedAt },
		});
	}
	return { jobId: job.id };
}

function kieNanoBanana2LiteRouteGraph() {
	const snapshot = createRouteGraphSnapshot({
		productKey: "image-nano-banana-2-lite",
		catalogVersion: "2026-09-07.1",
		pricingVersion: "2026-09-07.1",
		routes: [
			{
				provider: "kie",
				providerModelId: "nano-banana-2-lite",
				providerCostMicros: 20_000,
				weight: 100,
			},
		],
	});
	return {
		allowedRoutes: snapshot.allowedRoutes.map((route) => ({
			provider: route.provider,
			providerModelId: route.providerModelId,
			providerCostMicros: route.providerCostMicros,
			weight: route.weight,
		})),
		graphFingerprint: snapshot.graphFingerprint,
		maximumRouteCostMicros: snapshot.maximumRouteCostMicros,
	};
}

async function createOutbox(
	jobId: string,
	eventType: string,
	status: "PENDING" | "LEASED" | "PROCESSED" | "DEAD_LETTER",
	dedupeKey = `test-history:${jobId}:${eventType}:${status}:${crypto.randomUUID()}`,
): Promise<void> {
	await client.outboxEvent.create({
		data: {
			eventType,
			aggregateType: "GENERATION_JOB",
			aggregateId: jobId,
			dedupeKey,
			payload: { jobId },
			status,
			...(status === "LEASED"
				? {
						leaseOwner: "integration-test",
						leaseToken: crypto.randomUUID(),
						leasedUntil: new Date(NOW.getTime() + 60_000),
					}
				: {}),
			...(status === "PROCESSED" ? { processedAt: NOW } : {}),
			...(status === "DEAD_LETTER" ? { lastError: "TEST_TERMINAL_FAILURE" } : {}),
		},
	});
}

function recoveryOutboxes(jobId: string) {
	return client.outboxEvent.findMany({
		where: { aggregateId: jobId, dedupeKey: { startsWith: `generation-recovery:${jobId}:` } },
		orderBy: { createdAt: "asc" },
	});
}

function recoveryState(jobId: string) {
	return client.generationJob.findUniqueOrThrow({
		where: { id: jobId },
		select: {
			finalizationRetryCount: true,
			finalizationErrorCode: true,
			nextFinalizeAt: true,
		},
	});
}

function assertSafeTestDatabaseUrl(value: string | undefined): void {
	if (!value) throw new Error("TEST_DATABASE_URL is required");
	const parsed = new URL(value);
	if (
		parsed.hostname !== "127.0.0.1" ||
		(parsed.port !== "55432" && !isExplicitVideoVerificationTarget(parsed)) ||
		!parsed.pathname.toLowerCase().includes("test")
	) {
		throw new Error("TEST_DATABASE_URL must target a test database on 127.0.0.1:55432");
	}
}
