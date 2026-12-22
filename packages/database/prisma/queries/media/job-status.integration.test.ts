import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { PrismaPg } from "@prisma/adapter-pg";
import { MOTION_LAYERS } from "@repo/config";
import { IMAGE_PASS_LEGACY_OFFER } from "@repo/config/image-pass";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { isExplicitVideoVerificationTarget } from "../../../../../tests/load/video-verification-target";
import { createSnapshotReader } from "../../client";
import { PrismaClient, type Prisma } from "../../generated/client";
import { getOwnedMediaAssetReadState } from "./assets";
import { getImageFundingBalance } from "./image-passes";
import { ownsMediaJobSubscription } from "./job-notifications";
import {
	listOwnedImageJobs,
	getOwnedGenerationJobStatus,
	getOwnedJobInputSexualContentConfirmation,
} from "./job-status";
import { saveReferencePromptRecord } from "./prompt-records";
import { findGenerationSubmissionQuote } from "./quotes";
import type { MediaDatabaseClient } from "./types";

let client: PrismaClient;
const statements: string[] = [];
const fixtureOwners: string[] = [];
const projectionSamples: Array<{
	label: string;
	queryCount: number;
	wallMs: number;
	payloadBytes: number;
	statements: string[];
}> = [];
const projectionPhase = process.env.STATUS_PROJECTION_PHASE;
beforeAll(() => {
	const url = new URL(process.env.TEST_DATABASE_URL!);
	if (
		url.hostname !== "127.0.0.1" ||
		(url.port !== "55432" && !isExplicitVideoVerificationTarget(url)) ||
		!/test/.test(url.pathname)
	)
		throw new Error("Unsafe database");
	client = new PrismaClient({
		adapter: new PrismaPg({ connectionString: url.toString() }),
		log: [{ emit: "event", level: "query" }],
	});
	(client as any).$on("query", (event: { query: string }) => statements.push(event.query));
});
afterAll(async () => {
	if (!client) return;
	try {
		if (projectionPhase) {
			if (!["baseline", "optimized"].includes(projectionPhase))
				throw new Error("Invalid projection phase");
			const directory = resolve(process.cwd(), "../../.cache/generation-one-second-20261022");
			mkdirSync(directory, { recursive: true });
			writeFileSync(
				resolve(directory, `status-projection-v8-${projectionPhase}-${Date.now()}.json`),
				JSON.stringify(
					{
						scope:
							"isolated PostgreSQL status projection; no session, browser, provider or cloud timing",
						phase: projectionPhase,
						sourceSha256: createHash("sha256")
							.update(readFileSync(resolve(process.cwd(), "prisma/queries/media/job-status.ts")))
							.digest("hex"),
						fixtureOwners,
						samples: projectionSamples,
					},
					null,
					2,
				),
				{ flag: "wx" },
			);
		}
		// The isolated database owns fixture disposal; audit evidence is append-only.
	} finally {
		await client.$disconnect();
	}
});

function incoming(prompt = "A paper landscape") {
	return {
		action: "media:generation" as const,
		leaseId: crypto.randomUUID(),
		fingerprint: "test-fingerprint",
		prompt,
		provider: "seeapi",
		ruleVersion: "test",
		checkDuplicate: true,
	};
}

describe("job status database projection", () => {
	it("limits at 30 requests per owner, action and minute, including replays and denials", async () => {
		const job = await createStatusJob();
		const read = (request: Parameters<typeof findGenerationSubmissionQuote>[4]) =>
			findGenerationSubmissionQuote(job.ownerId, job.quoteId, client, job.productKey, request);
		const action = "media:generation";
		const subjectHash = createHash("sha256").update(`${action}:${job.ownerId}`).digest("hex");
		// Seed the next minute too so crossing a minute boundary never makes this flaky.
		await client.$executeRaw`INSERT INTO rate_limit_bucket (id, action, "subjectHash", "windowStart", "windowEnd", count, "updatedAt")
			SELECT gen_random_uuid()::text, ${action}, ${subjectHash}, m, m + interval '1 minute', 30, now()
			FROM generate_series(date_trunc('minute',now()), date_trunc('minute',now()) + interval '1 minute', interval '1 minute') m`;
		statements.length = 0;
		await expect(read(incoming())).rejects.toThrow("RATE_LIMITED");
		expect(statements).toHaveLength(1);
		expect(
			(await read({ action: "recover", leaseId: crypto.randomUUID() })).quote?.job,
		).toMatchObject({ id: job.id, createdAt: job.createdAt });
		expect(
			(await read({ ...incoming(), action: "media:quote", checkDuplicate: false })).quote?.job?.id,
		).toBe(job.id);
		const counted = await client.rateLimitBucket.aggregate({
			where: { action, subjectHash },
			_sum: { count: true },
		});
		expect(counted._sum.count).toBe(61n);
		await client.rateLimitBucket.updateMany({
			where: { action, subjectHash },
			data: { count: 29n },
		});
		expect((await read(incoming())).quote?.job?.id).toBe(job.id);
	});
	it("lets one review through for a concurrent quote and click, without charging an observer again", async () => {
		const owner = crypto.randomUUID(),
			key = "submit_" + crypto.randomUUID();
		const requests = Array.from({ length: 8 }, (_, i) => ({
			...incoming(),
			action: i % 2 ? ("media:quote" as const) : ("media:generation" as const),
			checkDuplicate: false,
		}));
		const read = (request: Parameters<typeof findGenerationSubmissionQuote>[4]) =>
			findGenerationSubmissionQuote(owner, key, client, "image-fast", request);
		const rows = await Promise.all(requests.map(read));
		const winner = rows.findIndex((row) => !row.busy);
		expect(rows.filter((row) => row.busy)).toHaveLength(7);
		const other = requests[(winner + 1) % requests.length]!;
		expect(await read({ ...other, afterWait: true })).toMatchObject({ quote: null, busy: true });
		await read({ action: "recover", leaseId: other.leaseId });
		expect(await read(incoming())).toMatchObject({ busy: true });
		await read({ action: "recover", leaseId: requests[winner]!.leaseId });
		// Failure releases the caller's own claim. A waiting duplicate cannot take over a review.
		expect(await read({ ...other, afterWait: true })).toMatchObject({ busy: true });
		expect(await read(incoming())).toMatchObject({ busy: false });
		const subjects = ["media:generation", "media:quote"].map((action) =>
			createHash("sha256").update(`${action}:${owner}`).digest("hex"),
		);
		const counters = await client.rateLimitBucket.aggregate({
			where: { subjectHash: { in: subjects } },
			_sum: { count: true },
		});
		expect(counters._sum.count).toBe(10n);
	});

	it("counts concurrent submissions exactly once even across database minute boundaries", async () => {
		const { ownerId, quoteId, productKey, id } = await createStatusJob();
		const request = incoming();
		const results = await Promise.allSettled(
			Array.from({ length: 64 }, () =>
				findGenerationSubmissionQuote(ownerId, quoteId, client, productKey, request),
			),
		);
		const subjectHash = createHash("sha256").update(`${request.action}:${ownerId}`).digest("hex");
		const buckets = await client.rateLimitBucket.findMany({
			where: { action: request.action, subjectHash },
			select: { count: true },
		});
		expect(buckets.reduce((total, row) => total + row.count, 0n)).toBe(64n);
		const allowed = buckets.reduce((total, row) => total + Math.min(30, Number(row.count)), 0);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(allowed);
		for (const result of results) {
			if (result.status === "fulfilled") expect(result.value.quote?.job?.id).toBe(id);
			else expect(result.reason).toMatchObject({ message: "RATE_LIMITED" });
		}
	});

	it("scopes realtime subscriptions on a fresh session reader to exactly the owning user", async ({
		onTestFinished,
	}) => {
		const ownerId = crypto.randomUUID();
		const job = await createStatusJob({ ownerId });
		const reader = createSnapshotReader(process.env.TEST_DATABASE_URL!);
		onTestFinished(() => reader.$disconnect());
		await expect(ownsMediaJobSubscription(ownerId, job.id, reader)).resolves.toBe(true);
		await expect(ownsMediaJobSubscription(crypto.randomUUID(), job.id, reader)).resolves.toBe(
			false,
		);
		await expect(ownsMediaJobSubscription(ownerId, crypto.randomUUID(), reader)).resolves.toBe(
			false,
		);
	});
	it("recovers only wakeable event IDs in the owner's accepted receipt read", async () => {
		const job = await createStatusJob({ status: "RESERVED" });
		const lookup = async (owner = job.ownerId) => {
			statements.length = 0;
			const result = await findGenerationSubmissionQuote(
				owner,
				job.quoteId,
				client,
				job.productKey,
				incoming(),
			);
			expect(statements).toHaveLength(1);
			return result.quote?.continuationEventIds;
		};
		const event = (id: string, input = false) =>
			client.outboxEvent.create({
				data: {
					aggregateId: id,
					aggregateType: input ? "MEDIA_ASSET" : "GENERATION_JOB",
					eventType: input ? "MEDIA_ASSET_VERIFY" : "GENERATION_DISPATCH",
					dedupeKey: crypto.randomUUID(),
					payload: {},
				},
			});
		const dispatch = await event(job.id);
		expect(await lookup()).toEqual([dispatch.id]);
		expect(await lookup(crypto.randomUUID())).toBeUndefined();
		const asset = await createStatusAsset(job.ownerId, { kind: "INPUT" });
		await client.generationJobAsset.create({
			data: { jobId: job.id, assetId: asset.id, assetChecksum: asset.checksum!, role: "INPUT" },
		});
		expect(await lookup()).toEqual([]);
		const review = await event(asset.id, true);
		expect(await lookup()).toEqual([review.id]);
		await client.outboxEvent.update({
			where: { id: review.id },
			data: {
				status: "LEASED",
				leasedUntil: new Date(Date.now() + 60_000),
				leaseOwner: "busy",
				leaseToken: crypto.randomUUID(),
			},
		});
		expect(await lookup()).toEqual([]);
		await client.outboxEvent.update({
			where: { id: review.id },
			data: { leasedUntil: new Date(0) },
		});
		expect(await lookup()).toEqual([review.id]);
		await client.generationJob.update({
			where: { id: job.id },
			data: { status: "PROVIDER_RUNNING" },
		});
		expect(await lookup()).toEqual([]);
	});
	it("checks the last 20 owner images in the receipt read and never holds accepted replay", async () => {
		const ownerId = crypto.randomUUID();
		const prompt = " A cafe\u0301\t\u2002 portrait\n";
		const inputSnapshot = { kind: "image-to-image", prompt: "A café\u00a0portrait\ufeff" };
		const lookup = (quoteId: string, checkPrompt?: string) =>
			findGenerationSubmissionQuote(ownerId, quoteId, client, "image-fast", {
				...incoming(checkPrompt),
				checkDuplicate: Boolean(checkPrompt),
			}).then((row) => row.quote);
		const absent = crypto.randomUUID();
		await createStatusJob({ inputSnapshot });
		await createStatusJob({ ownerId, executionEngine: "video-workflow-v1", inputSnapshot });
		await createStatusJob({
			ownerId,
			inputSnapshot: { ...inputSnapshot, prompt: "a café portrait" },
		});
		await expect(lookup(absent, prompt)).resolves.toBeNull();
		const previous = await createStatusJob({ ownerId, inputSnapshot });
		const latest = await createStatusJob({
			ownerId,
			createdAt: new Date(Date.now() + 1_000),
			inputSnapshot,
		});
		statements.length = 0;
		await expect(lookup(absent, prompt)).rejects.toMatchObject({ jobId: latest.id });
		expect(statements).toHaveLength(1);
		await expect(lookup(absent)).resolves.toBeNull();
		await expect(lookup(previous.quoteId, prompt)).resolves.toMatchObject({
			job: { id: previous.id },
		});
		for (let i = 0; i < 20; i++) {
			await createStatusJob({
				ownerId,
				createdAt: new Date(Date.now() + 2_000 + i),
				inputSnapshot: { prompt },
			});
		}
		await expect(lookup(absent, prompt)).resolves.toBeNull();
	});
	it.each(["media.generation.enabled", "media.model.image-fast.enabled"])(
		"reads %s with the receipt before review, preserving accepted replay",
		async (configKey) => {
			const { ownerId, quoteId, id } = await createStatusJob();
			const flag = await client.runtimeConfigOverride.create({
				data: {
					configKey,
					value: false,
					version: Math.floor(Date.now() / 1_000),
					reason: ownerId,
					createdByUserId: ownerId,
				},
			});
			const missing = crypto.randomUUID();
			const lookup = (key: string, productKey = "image-fast", prompt?: string) =>
				findGenerationSubmissionQuote(ownerId, key, client, productKey, {
					...incoming(prompt),
					checkDuplicate: Boolean(prompt),
				}).then((row) => row.quote);
			try {
				statements.length = 0;
				await expect(lookup(missing)).rejects.toThrow("MODEL_DISABLED");
				expect(statements).toHaveLength(1);
				await expect(lookup(missing, "image-fast", "new prompt")).rejects.toThrow("MODEL_DISABLED");
				await expect(lookup(quoteId)).resolves.toMatchObject({ job: { id } });
				if (configKey !== "media.generation.enabled")
					await expect(lookup(missing, "image-gpt-image-2")).resolves.toBeNull();
				await client.runtimeConfigOverride.update({
					where: { id: flag.id },
					data: { active: false },
				});
				await expect(lookup(missing)).resolves.toBeNull();
			} finally {
				await client.runtimeConfigOverride.delete({ where: { id: flag.id } });
			}
		},
	);
	it("reads only required columns; includes current evidence and enforces owner scope", async () => {
		const id = crypto.randomUUID();
		const quote = await client.generationQuote.create({
			data: {
				ownerType: "USER",
				ownerId: id,
				submittedByUserId: id,
				productKey: "image-fast",
				catalogVersion: "v1",
				pricingVersion: "v1",
				credits: 4n,
				costMicros: 1n,
				inputSnapshot: { kind: "text-to-image", prompt: "test" },
				pricingSnapshot: {},
				expiresAt: new Date(Date.now() + 60_000),
			},
		});
		const job = await client.generationJob.create({
			data: {
				ownerType: "USER",
				ownerId: id,
				submittedByUserId: id,
				quoteId: quote.id,
				idempotencyKey: id,
				productKey: "image-fast",
				catalogVersion: "v1",
				pricingVersion: "v1",
				creditsReserved: 4n,
				inputSnapshot: quote.inputSnapshot!,
				pricingSnapshot: { providerPrivateData: "x".repeat(16384) },
			},
		});
		const asset = await client.mediaAsset.create({
			data: {
				ownerType: "USER",
				ownerId: id,
				kind: "OUTPUT",
				objectKey: `private/${id}`,
				mimeType: "image/png",
				byteSize: 128n,
				checksum: "a".repeat(64),
				sourceUrl: "https://private.invalid/output",
			},
		});
		await client.generationJobAsset.create({
			data: { jobId: job.id, assetId: asset.id, assetChecksum: "a".repeat(64), role: "OUTPUT" },
		});
		await client.assetModerationResult.create({
			data: {
				assetId: asset.id,
				status: "PENDING",
				verificationGeneration: 0,
				attemptNumber: 1,
				evidenceKind: "OUTPUT",
				provider: "test",
				ruleVersion: "v1",
				policyVersion: "v1",
				reasonCode: "IMAGE_PROCESSING",
				categories: {},
				rawEnvelope: { secret: "x".repeat(16384) },
			},
		});
		statements.length = 0;
		const started = performance.now();
		const current = await getOwnedGenerationJobStatus(job.id, id, client);
		const after = {
			queryCount: statements.length,
			wallMs: performance.now() - started,
			payloadBytes: jsonSize(current),
			assetColumns: Object.keys(current!.assets[0].asset).length,
		};
		expect(current?.assets[0].asset.moderationResults[0].status).toBe("PENDING");
		expect(current).not.toHaveProperty("pricingSnapshot");
		expect(current?.assets[0].asset).not.toHaveProperty("sourceUrl");
		expect(statements.join("\n")).not.toContain('"rawEnvelope"');
		expect(statements.join("\n")).not.toContain('"outputTransferToken"');
		expect(await getOwnedGenerationJobStatus(job.id, "other-user", client)).toBeNull();
		// Optional comparison uses the saved, timing-only baseline query, not a checkout reset.
		if (process.env.FLOW_SIMULATION_PHASE) {
			const directory = resolve(process.cwd(), "../../.cache/generation-batch1");
			const baseline = JSON.parse(
				readFileSync(resolve(directory, "preview-before.json"), "utf8"),
			).query;
			const oldRead = async () => {
				const prior: any = await client.generationJob.findFirst({
					...baseline,
					where: { id: job.id, ownerType: "USER", ownerId: id },
				});
				const access = await getOwnedMediaAssetReadState(
					{
						assetId: asset.id,
						ownerId: id,
						verification: {
							provider: "test",
							ruleVersion: "v1",
							policyVersion: "v1",
							now: new Date(),
						},
					},
					client,
				);
				return {
					payloadBytes: jsonSize(prior) + jsonSize(access),
					assetColumns: Object.keys(prior.assets[0].asset).length,
				};
			};
			const newRead = async () => {
				const state = await getOwnedGenerationJobStatus(job.id, id, client);
				return {
					payloadBytes: jsonSize(state),
					assetColumns: Object.keys(state!.assets[0].asset).length,
				};
			};
			// Warm both compiled queries before alternating their order on the same connection pool.
			await oldRead();
			await newRead();
			const samples: Array<{
				path: string;
				queryCount: number;
				wallMs: number;
				payloadBytes: number;
				assetColumns: number;
			}> = [];
			for (let index = 0; index < 10; index++) {
				for (const path of index % 2 ? ["after", "before"] : ["before", "after"]) {
					statements.length = 0;
					const start = performance.now();
					const metrics = await (path === "before" ? oldRead() : newRead());
					samples.push({
						path,
						queryCount: statements.length,
						wallMs: performance.now() - start,
						...metrics,
					});
				}
			}
			const before = samples.find((sample) => sample.path === "before")!;
			expect(after.payloadBytes).toBeLessThan(before.payloadBytes);
			expect(after.queryCount).toBeLessThan(before.queryCount);
			mkdirSync(directory, { recursive: true });
			writeFileSync(
				resolve(directory, "status-database-comparison.json"),
				JSON.stringify(
					{
						scope:
							"real isolated PostgreSQL projection plus legacy access lookup; single synthetic fixture, 10 alternating warmed samples per path; not production capacity evidence",
						before,
						after,
						samples,
						unmeasured: ["SQL server execution time", "connection wait", "Cloudflare latency"],
					},
					null,
					2,
				),
			);
		}
	});
});

function jsonSize(value: unknown) {
	return Buffer.byteLength(
		JSON.stringify(value, (_, item) => (typeof item === "bigint" ? item.toString() : item)),
	);
}

async function createStatusJob(overrides: Partial<Prisma.GenerationJobUncheckedCreateInput> = {}) {
	const ownerId = overrides.ownerId ?? crypto.randomUUID();
	const videoJobId =
		overrides.executionEngine === "video-workflow-v1"
			? (overrides.id ?? crypto.randomUUID())
			: undefined;
	fixtureOwners.push(ownerId);
	const quote = await client.generationQuote.create({
		data: {
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			productKey: "image-fast",
			catalogVersion: "v1",
			pricingVersion: "v1",
			credits: 17n,
			costMicros: 1n,
			inputSnapshot: { prompt: "status fixture" },
			pricingSnapshot: {},
			expiresAt: new Date("2099-01-01T00:00:00Z"),
		},
	});
	return client.generationJob.create({
		data: {
			ownerType: "USER",
			ownerId,
			submittedByUserId: ownerId,
			quoteId: quote.id,
			idempotencyKey: crypto.randomUUID(),
			productKey: "image-fast",
			catalogVersion: "v1",
			pricingVersion: "v1",
			creditsReserved: 17n,
			inputSnapshot: {
				prompt: "status fixture",
				nested: { nullable: null, dateText: "2026-01-01" },
			},
			pricingSnapshot: { private: "not returned" },
			...overrides,
			...(videoJobId !== undefined
				? {
						id: videoJobId,
						videoExecution: {
							create: {
								workflowInstanceId: `video-v1-${videoJobId}`,
								modelContractVersion: "status-fixture-v1",
							},
						},
					}
				: {}),
		},
	});
}

async function createStatusFunding(
	job: { id: string; ownerId: string },
	input: { amount: bigint; settledAmount?: bigint; releasedAmount?: bigint },
) {
	// Retained status fixtures still need conserved lot and allocation balances.
	const settledAmount = input.settledAmount ?? 0n;
	const releasedAmount = input.releasedAmount ?? 0n;
	const reservedAmount = input.amount - settledAmount - releasedAmount;
	return client.$transaction(async (transaction) => {
		const account = await transaction.creditAccount.create({
			data: {
				ownerType: "USER",
				ownerId: job.ownerId,
				spendableCredits: releasedAmount,
				reservedCredits: reservedAmount,
			},
		});
		const lot = await transaction.creditLot.create({
			data: {
				accountId: account.id,
				grantReferenceKey: `status-fixture:${job.id}`,
				grantedAmount: input.amount,
				remainingAmount: releasedAmount,
				reservedAmount,
			},
		});
		const reservation = await transaction.creditReservation.create({
			data: {
				jobId: job.id,
				accountId: account.id,
				amount: input.amount,
				settledAmount,
				releasedAmount,
				status: reservedAmount === 0n ? "SETTLED" : "ACTIVE",
				allocations: {
					create: { lotId: lot.id, amount: input.amount, settledAmount, releasedAmount },
				},
			},
		});
		return { account, lot, reservation };
	});
}

async function createStatusAsset(
	ownerId: string,
	overrides: Partial<Prisma.MediaAssetUncheckedCreateInput> = {},
) {
	return client.mediaAsset.create({
		data: {
			ownerType: "USER",
			ownerId,
			kind: "OUTPUT",
			status: "VERIFYING",
			objectKey: `status/${crypto.randomUUID()}`,
			mimeType: "image/png",
			byteSize: 128n,
			checksum: "a".repeat(64),
			...overrides,
		},
	});
}

async function createStatusEvidence(
	assetId: string,
	overrides: Partial<Prisma.AssetModerationResultUncheckedCreateInput> = {},
) {
	return client.assetModerationResult.create({
		data: {
			assetId,
			assetChecksum: "a".repeat(64),
			verificationGeneration: 1,
			attemptNumber: 1,
			evidenceKind: "OUTPUT",
			provider: "test",
			providerTaskId: "task",
			ruleVersion: "v1",
			policyVersion: "v1",
			status: "APPROVED",
			reasonCode: "SAFE",
			categories: {},
			rawEnvelope: { private: "not returned" },
			validUntil: new Date("2099-01-01T00:00:00.123Z"),
			...overrides,
		},
	});
}

const MEDIA_JOB_STATUS_SELECT = {
	id: true,
	status: true,
	dispatchEligibleAt: true,
	version: true,
	productKey: true,
	inputSnapshot: true,
	creditsReserved: true,
	fundingSource: true,
	imagePassReservation: { select: { status: true } },
	archivedCreditsCharged: true,
	archivedCreditsReleased: true,
	failureCode: true,
	createdAt: true,
	updatedAt: true,
	reservation: { select: { status: true, settledAmount: true, releasedAmount: true } },
	_count: {
		select: {
			attempts: {
				where: {
					OR: [
						{ uncertainSubmission: true },
						{ status: { in: ["SUBMISSION_UNCERTAIN", "NEEDS_RECONCILIATION"] } },
					],
				},
			},
		},
	},
	attempts: {
		orderBy: { attemptNumber: "desc" },
		take: 1,
		select: {
			id: true,
			progress: true,
			status: true,
			uncertainSubmission: true,
			provider: true,
			providerTaskId: true,
			requestSnapshot: true,
		},
	},
	assets: {
		orderBy: [{ role: "asc" }, { position: "asc" }, { id: "asc" }],
		select: {
			role: true,
			position: true,
			asset: {
				select: {
					id: true,
					ownerType: true,
					ownerId: true,
					kind: true,
					status: true,
					deletedAt: true,
					deleteAfter: true,
					objectKey: true,
					checksum: true,
					mimeType: true,
					byteSize: true,
					width: true,
					height: true,
					durationMillis: true,
					createdAt: true,
					verificationEngine: true,
					verificationGeneration: true,
					verificationAttemptCount: true,
					verificationProvider: true,
					verificationProviderTaskId: true,
					verificationRuleVersion: true,
					verificationPolicyVersion: true,
					verificationValidUntil: true,
					moderationResults: {
						orderBy: [
							{ verificationGeneration: "desc" },
							{ attemptNumber: "desc" },
							{ createdAt: "desc" },
							{ id: "desc" },
						],
						take: 1,
						select: {
							status: true,
							reasonCode: true,
							assetChecksum: true,
							verificationGeneration: true,
							attemptNumber: true,
							evidenceKind: true,
							provider: true,
							providerTaskId: true,
							ruleVersion: true,
							policyVersion: true,
							validUntil: true,
						},
					},
				},
			},
		},
	},
} satisfies Prisma.GenerationJobSelect;

async function readEquivalentStatus(
	label: string,
	jobId: string,
	ownerId: string,
	database: MediaDatabaseClient = client,
) {
	statements.length = 0;
	const started = performance.now();
	const result = await getOwnedGenerationJobStatus(jobId, ownerId, database);
	const sample = {
		label,
		queryCount: statements.length,
		wallMs: performance.now() - started,
		payloadBytes: jsonSize(result),
		statements: [...statements],
	};
	projectionSamples.push(sample);
	if (database === client) {
		const reader = createSnapshotReader(process.env.TEST_DATABASE_URL!);
		try {
			expect(await getOwnedGenerationJobStatus(jobId, ownerId, reader)).toStrictEqual(result);
		} finally {
			await reader.$disconnect();
		}
	}
	// The old Prisma projection is an independent oracle for values, nulls, order,
	// Date and bigint types. Its own queries are excluded from measured samples.
	const reference = await database.generationJob.findFirst({
		where: { id: jobId, executionEngine: "legacy", ownerType: "USER", ownerId },
		select: { ...MEDIA_JOB_STATUS_SELECT, quoteId: true },
	});
	let expected = null;
	if (reference) {
		const { quoteId, attempts, _count, ...fields } = reference;
		const rejectedReview = await database.moderationReview.findFirst({
			where: { targetType: "QUOTE", targetId: quoteId, status: { in: ["REJECTED", "BLOCKED"] } },
			select: { id: true },
		});
		const { requestSnapshot, ...latest } = attempts[0] ?? {};
		expected = {
			...fields,
			promptRejected: rejectedReview !== null,
			attempt: attempts.length
				? {
						...latest,
						unresolved: _count.attempts > 0,
						directReview: !!(
							latest.provider === "kie" &&
							latest.providerTaskId &&
							!latest.uncertainSubmission &&
							!["SUBMISSION_UNCERTAIN", "NEEDS_RECONCILIATION", "FAILED"].includes(
								latest.status!,
							) &&
							requestSnapshot &&
							typeof requestSnapshot === "object" &&
							"directOutputReview" in requestSnapshot &&
							requestSnapshot.directOutputReview === true
						),
					}
				: null,
		};
	}
	expect(result).toStrictEqual(expected);
	if (projectionPhase !== "baseline") expect(sample.queryCount).toBe(1);
	expect(sample.statements.join("\n")).not.toMatch(
		/"(?:rawEnvelope|sourceUrl|pricingSnapshot|outputTransferToken|verificationLastErrorCode)"/,
	);
	return result;
}

describe("confirmed adult-content reference notice", () => {
	it.each([
		{
			labels: ["nudity", "sexual_activity", "sexual_suggestive"],
			specialCare: [],
			confirmed: true,
		},
		{ labels: ["sexual_suggestive"], specialCare: ["other"], confirmed: false },
		{ labels: ["sexual_suggestive", "other"], specialCare: [], confirmed: false },
		{ labels: [], specialCare: [], confirmed: false },
		{ labels: "nudity", specialCare: [], confirmed: false },
		{ labels: ["nudity"], specialCare: [], mismatchedTask: true, confirmed: false },
		{ labels: ["nudity"], specialCare: [], staleEvidence: true, confirmed: false },
	])(
		"returns only an owner-bound confirmation: $confirmed",
		async ({ labels, specialCare, mismatchedTask, staleEvidence, confirmed }) => {
			const terminalAt = new Date(Date.now() + 60_000);
			const job = await createStatusJob({
				status: "FAILED",
				terminalAt,
				failureCode: "NO_USABLE_OUTPUT",
			});
			const input = await createStatusAsset(job.ownerId, {
				kind: "INPUT",
				status: "QUARANTINED",
				verificationGeneration: 1,
				verificationAttemptCount: 1,
				verificationProvider: "seeapi",
				verificationProviderTaskId: "fixture-task",
				verificationRuleVersion: "v1",
				verificationPolicyVersion: "v1",
			});
			await client.generationJobAsset.create({
				data: { jobId: job.id, assetId: input.id, assetChecksum: "a".repeat(64), role: "INPUT" },
			});
			await createStatusEvidence(input.id, {
				evidenceKind: "INPUT",
				status: "REJECTED",
				attemptNumber: staleEvidence ? 2 : 1,
				reasonCode: "SEEAPI_CONTENT_NOT_ALLOWED",
				provider: "seeapi",
				providerTaskId: "fixture-task",
				rawEnvelope: {
					evidence: {
						requestId: "fixture-task",
						models: ["nsfw-filter-2"],
						seeapi: {
							taskId: mismatchedTask ? "other-task" : "fixture-task",
							flagged: true,
							nsfw: labels,
							specialCare,
						},
					},
				},
			});
			await expect(
				getOwnedJobInputSexualContentConfirmation(job.id, job.ownerId, input.id, client),
			).resolves.toBe(confirmed);
			await expect(
				getOwnedJobInputSexualContentConfirmation(job.id, "other-owner", input.id, client),
			).resolves.toBe(false);
		},
	);
});

describe("single-statement job status equivalence", () => {
	it.each(["REJECTED", "BLOCKED", "APPROVED", "RETRYING"])(
		"projects the matching quote's %s prompt review in the same status query",
		async (status) => {
			const job = await createStatusJob();
			const now = new Date();
			await client.moderationReview.create({
				data: {
					targetType: "QUOTE",
					targetId: job.quoteId,
					provider: "test",
					stage: "PROMPT",
					status,
					attemptEpoch: crypto.randomUUID(),
					lastErrorCode: "TEST_REVIEW",
					firstFailureAt: now,
					lastFailureAt: now,
				},
			});
			const result = await readEquivalentStatus(`prompt-${status}`, job.id, job.ownerId);
			expect(result?.promptRejected).toBe(status === "REJECTED" || status === "BLOCKED");
		},
	);

	it("does not project rejected reviews for a different quote or target type", async () => {
		const job = await createStatusJob();
		const now = new Date();
		await client.moderationReview.createMany({
			data: [
				{ targetType: "QUOTE", targetId: crypto.randomUUID() },
				{ targetType: "ASSET", targetId: job.quoteId },
			].map((target) => ({
				...target,
				provider: "test",
				stage: "PROMPT",
				status: "REJECTED",
				attemptEpoch: crypto.randomUUID(),
				lastErrorCode: "TEST_REVIEW",
				firstFailureAt: now,
				lastFailureAt: now,
			})),
		});
		const result = await readEquivalentStatus("unrelated-prompt-reviews", job.id, job.ownerId);
		expect(result?.promptRejected).toBe(false);
	});

	it("preserves empty relations, nullable fields, native dates and bigint precision", async () => {
		const large = 9_007_199_254_740_993n;
		const date = new Date("2026-10-22T12:34:56.789Z");
		const job = await createStatusJob({
			status: "SUCCEEDED",
			creditsReserved: large,
			createdAt: date,
		});
		const account = await client.creditAccount.create({
			data: { ownerType: "USER", ownerId: job.ownerId },
		});
		await client.creditReservation.create({
			data: {
				jobId: job.id,
				accountId: account.id,
				amount: large,
				settledAmount: large - 1n,
				releasedAmount: 1n,
				status: "SETTLED",
			},
		});
		await client.generationJob.update({
			where: { id: job.id },
			data: { archivedCreditsCharged: large - 1n, archivedCreditsReleased: 1n },
		});
		await client.creditReservation.delete({ where: { jobId: job.id } });
		const [history] = await listOwnedImageJobs(
			{ ownerId: job.ownerId, take: 1 },
			{ provider: "test", ruleVersion: "v1", policyVersion: "v1", now: new Date() },
			client,
		);
		expect(history).toMatchObject({ creditsCharged: large - 1n, creditsReleased: 1n });
		const result = await readEquivalentStatus("empty-relations", job.id, job.ownerId);
		expect(result).toMatchObject({
			creditsReserved: large,
			archivedCreditsCharged: large - 1n,
			archivedCreditsReleased: 1n,
			reservation: null,
			imagePassReservation: null,
			attempt: null,
			assets: [],
			createdAt: date,
		});
	});

	it("preserves full funding, binding order, duplicate asset bindings and complete evidence", async () => {
		const job = await createStatusJob({ status: "FINALIZING" });
		const large = 9_007_199_254_740_993n;
		const date = new Date("2026-10-22T12:34:56.789Z");
		await createStatusFunding(job, {
			amount: large + 2n,
			settledAmount: large,
			releasedAmount: 2n,
		});
		const output = await createStatusAsset(job.ownerId, {
			byteSize: large,
			durationMillis: large + 1n,
			width: 1920,
			height: 1080,
			createdAt: date,
			updatedAt: date,
			verificationGeneration: 2,
			verificationAttemptCount: 3,
			verificationProvider: "test",
			verificationProviderTaskId: "task",
			verificationRuleVersion: "v1",
			verificationPolicyVersion: "v1",
			verificationValidUntil: date,
		});
		const input = await createStatusAsset(job.ownerId, {
			kind: "INPUT",
			status: "VERIFYING",
			deleteAfter: date,
			deletedAt: date,
		});
		await client.generationJobAsset.createMany({
			data: [
				{
					id: `${job.id}-d`,
					jobId: job.id,
					assetId: output.id,
					assetChecksum: "a".repeat(64),
					role: "OUTPUT",
					position: 2,
				},
				{
					id: `${job.id}-b`,
					jobId: job.id,
					assetId: input.id,
					assetChecksum: "a".repeat(64),
					role: "INPUT",
					position: 0,
				},
				{
					id: `${job.id}-a`,
					jobId: job.id,
					assetId: output.id,
					assetChecksum: "a".repeat(64),
					role: "INPUT",
					position: 0,
				},
			],
		});
		await createStatusEvidence(output.id, {
			verificationGeneration: 1,
			attemptNumber: 99,
			createdAt: new Date("2099-01-01"),
		});
		await createStatusEvidence(output.id, {
			verificationGeneration: 2,
			attemptNumber: 2,
			createdAt: new Date("2099-01-01"),
		});
		const rejected = await createStatusEvidence(output.id, {
			verificationGeneration: 2,
			attemptNumber: 3,
			status: "REJECTED",
			reasonCode: "SEXUAL_CONTENT",
			validUntil: null,
			createdAt: date,
		});
		await client.generationAttempt.create({
			data: {
				jobId: job.id,
				attemptNumber: 1,
				provider: "test",
				providerModelId: "private",
				requestSnapshot: {},
				status: "SUCCEEDED",
				progress: 100,
			},
		});
		const result = await readEquivalentStatus("full-relations", job.id, job.ownerId);
		expect(result?.reservation).toEqual({
			status: "SETTLED",
			settledAmount: large,
			releasedAmount: 2n,
		});
		expect(result?.assets.map(({ asset }) => asset.id)).toEqual([output.id, input.id, output.id]);
		expect(result?.assets[0].asset).toMatchObject({
			byteSize: large,
			durationMillis: large + 1n,
			verificationValidUntil: date,
			moderationResults: [
				{ status: "REJECTED", validUntil: null, attemptNumber: rejected.attemptNumber },
			],
		});
		expect(result?.assets[1].asset.moderationResults).toEqual([]);
	});

	it.each([
		["INPUT", true],
		["INPUT", false],
		["OUTPUT", true],
		["OUTPUT", false],
	] as const)(
		"binds the %s preview to the approved original (matching digest=%s)",
		async (role, matches) => {
			const job = await createStatusJob();
			const source = await createStatusAsset(job.ownerId, { kind: role });
			const evidence = await createStatusEvidence(source.id, { evidenceKind: role });
			if (!evidence.assetChecksum) throw new Error("Missing approved checksum");
			await client.mediaAsset.update({
				where: { id: source.id },
				data: {
					status: "READY",
					verificationGeneration: evidence.verificationGeneration,
					verificationAttemptCount: evidence.attemptNumber,
					verificationProvider: evidence.provider,
					verificationProviderTaskId: evidence.providerTaskId,
					verificationRuleVersion: evidence.ruleVersion,
					verificationPolicyVersion: evidence.policyVersion,
					verificationValidUntil: evidence.validUntil,
				},
			});
			await client.generationJobAsset.create({
				data: {
					jobId: job.id,
					assetId: source.id,
					role,
					assetChecksum: matches ? evidence.assetChecksum : "b".repeat(64),
				},
			});
			const current = await getOwnedGenerationJobStatus(job.id, job.ownerId, client, true);
			expect(current?.assets[0]?.asset).toMatchObject({
				id: source.id,
				status: "READY",
				checksum: matches ? source.checksum : null,
			});
		},
	);
	it("records one immutable support draft under concurrent retries, including for a rejected reference", async () => {
		const ownerId = crypto.randomUUID();
		const asset = await createStatusAsset(ownerId, {
			kind: "INPUT",
			status: "QUARANTINED",
			finalizedAt: new Date(),
		});
		const input = {
			ownerId,
			assetId: asset.id,
			productKey: "image-nano-banana-2-lite",
			captureId: crypto.randomUUID(),
			prompt: "一座云中的小房子",
		};
		statements.length = 0;
		const first = await saveReferencePromptRecord(input, client);
		expect(statements).toHaveLength(1);
		const row = await client.auditLog.findUniqueOrThrow({ where: { id: first.id } });
		expect(row).toMatchObject({
			actorUserId: ownerId,
			targetId: asset.id,
			metadata: { prompt: input.prompt, source: "REFERENCE_DRAFT" },
		});
		const next = { ...input, captureId: crypto.randomUUID() };
		const parallel = await Promise.all(
			Array.from({ length: 6 }, () => saveReferencePromptRecord(next, client)),
		);
		expect(new Set(parallel.map((result) => result.id)).size).toBe(1);
		await expect(saveReferencePromptRecord(input, client)).resolves.toEqual(first);
		await expect(
			saveReferencePromptRecord({ ...input, prompt: "changed" }, client),
		).rejects.toThrow("IDEMPOTENCY_CONFLICT");
		await expect(
			saveReferencePromptRecord({ ...input, ownerId: crypto.randomUUID() }, client),
		).rejects.toThrow("NOT_FOUND");
		await expect(
			saveReferencePromptRecord({ ...input, assetId: crypto.randomUUID() }, client),
		).rejects.toThrow("NOT_FOUND");
		expect(await client.auditLog.findUnique({ where: { id: first.id } })).toEqual(row);
		expect(await client.auditLog.count({ where: { targetId: asset.id } })).toBe(2);
		await client.mediaAsset.update({ where: { id: asset.id }, data: { deletedAt: new Date() } });
		await expect(saveReferencePromptRecord(input, client)).rejects.toThrow("NOT_FOUND");
	});
	it("counts each attempted support capture without writing past the independent owner limit", async () => {
		const ownerId = crypto.randomUUID();
		const action = "media:reference-prompt";
		const subjectHash = createHash("sha256")
			.update(action + ":" + ownerId)
			.digest("hex");
		const asset = await createStatusAsset(ownerId, {
			kind: "INPUT",
			status: "VERIFYING",
			finalizedAt: new Date(),
		});
		await client.$executeRaw`
			INSERT INTO rate_limit_bucket (id, action,"subjectHash","windowStart","windowEnd",count,"updatedAt")
			SELECT gen_random_uuid()::text,${action},${subjectHash},m,m+interval '1 minute',30,now()
			FROM generate_series(date_trunc('minute',now()),date_trunc('minute',now())+interval '1 minute',interval '1 minute') m`;
		await expect(
			saveReferencePromptRecord(
				{
					assetId: asset.id,
					ownerId,
					captureId: crypto.randomUUID(),
					productKey: "image-nano-banana-2-lite",
					prompt: "landscape",
				},
				client,
			),
		).rejects.toThrow("RATE_LIMITED");
		expect(
			(
				await client.rateLimitBucket.aggregate({
					where: { action, subjectHash },
					_sum: { count: true },
				})
			)._sum.count,
		).toBe(61n);
		expect(await client.auditLog.count({ where: { targetId: asset.id } })).toBe(0);
	});
	it("omits the frozen prompt and source on repeat polls in the same single read", async () => {
		const job = await createStatusJob({
			status: "PROVIDER_RUNNING",
			inputSnapshot: {
				kind: "image-to-image",
				skuKey: "gpt-image-2-1k",
				aspectRatio: "1:1",
				prompt: "x".repeat(8192),
				sourceAssetId: "private-reference",
			},
		});
		const full = await getOwnedGenerationJobStatus(job.id, job.ownerId, client);
		statements.length = 0;
		const update = await getOwnedGenerationJobStatus(job.id, job.ownerId, client, true);
		expect(statements).toHaveLength(1);
		expect(update).toStrictEqual({
			...full,
			inputSnapshot: { kind: "image-to-image", skuKey: "gpt-image-2-1k" },
		});
		expect(jsonSize(full) - jsonSize(update)).toBeGreaterThan(8192);
		expect(await getOwnedGenerationJobStatus(job.id, "other", client, true)).toBeNull();
	});
	it("projects the marker of the latest accepted attempt without the request snapshot", async () => {
		const job = await createStatusJob({ status: "PROVIDER_PENDING" });
		const data = {
			jobId: job.id,
			provider: "kie",
			providerModelId: "private",
			status: "RUNNING" as const,
			requestSnapshot: { directOutputReview: true, privateKey: "must-not-transfer" },
		};
		await client.generationAttempt.create({
			data: { ...data, attemptNumber: 1, providerTaskId: crypto.randomUUID() },
		});
		const active = await readEquivalentStatus("direct-review", job.id, job.ownerId);
		expect(active?.attempt?.directReview).toBe(true);
		expect(active?.attempt).not.toHaveProperty("requestSnapshot");
		await client.generationAttempt.create({
			data: {
				...data,
				attemptNumber: 2,
				providerTaskId: crypto.randomUUID(),
				requestSnapshot: { directOutputReview: "true" },
			},
		});
		expect(
			(await readEquivalentStatus("indirect", job.id, job.ownerId))?.attempt?.directReview,
		).toBe(false);
	});

	it("detects any unresolved attempt even when the latest attempt is safe", async () => {
		const job = await createStatusJob({ status: "PROVIDER_RUNNING" });
		await client.generationAttempt.createMany({
			data: [
				{ attemptNumber: 1, status: "FAILED" as const, uncertainSubmission: true },
				{ attemptNumber: 2, status: "SUBMISSION_UNCERTAIN" as const, uncertainSubmission: true },
				{ attemptNumber: 3, status: "NEEDS_RECONCILIATION" as const, uncertainSubmission: false },
				{ attemptNumber: 4, status: "RUNNING" as const, uncertainSubmission: false },
			].map((attempt) => ({
				...attempt,
				jobId: job.id,
				provider: "test",
				providerModelId: "private",
				requestSnapshot: {},
				progress: attempt.attemptNumber,
			})),
		});
		const result = await readEquivalentStatus("historical-uncertainty", job.id, job.ownerId);
		expect(
			projectionSamples.at(-1)!.statements[0].match(/FROM "generation_attempt"/g),
		).toHaveLength(1);
		expect(result?.attempt).toMatchObject({
			progress: 4,
			status: "RUNNING",
			uncertainSubmission: false,
			unresolved: true,
		});
	});

	it.each(["PENDING", "REJECTED", "ERROR", "REVIEW", "BYPASSED"] as const)(
		"reads a new %s verdict instead of an older approval without requiring a job update",
		async (status) => {
			const job = await createStatusJob();
			const asset = await createStatusAsset(job.ownerId);
			await client.generationJobAsset.create({
				data: { jobId: job.id, assetId: asset.id, assetChecksum: "a".repeat(64), role: "OUTPUT" },
			});
			const evidence = await createStatusEvidence(asset.id);
			await client.mediaAsset.update({
				where: { id: asset.id },
				data: {
					status: "READY",
					verificationGeneration: 1,
					verificationAttemptCount: 1,
					verificationProvider: "test",
					verificationProviderTaskId: "task",
					verificationRuleVersion: "v1",
					verificationPolicyVersion: "v1",
					verificationValidUntil: evidence.validUntil,
				},
			});
			const approved = await readEquivalentStatus(`before-${status}`, job.id, job.ownerId);
			const newer = await createStatusEvidence(asset.id, {
				attemptNumber: 2,
				status,
				validUntil: new Date(0),
				...(status === "BYPASSED" ? { reasonCode: "MODERATION_TECHNICAL_FAILURE_BYPASS" } : {}),
			});
			await client.mediaAsset.update({
				where: { id: asset.id },
				data: {
					status: "QUARANTINED",
					deletedAt: new Date(0),
					deleteAfter: new Date(0),
					verificationValidUntil: new Date(0),
				},
			});
			const revoked = await readEquivalentStatus(`after-${status}`, job.id, job.ownerId);
			expect(revoked?.version).toBe(approved?.version);
			expect(revoked?.assets[0].asset).toMatchObject({
				status: "QUARANTINED",
				deletedAt: new Date(0),
				deleteAfter: new Date(0),
				verificationValidUntil: new Date(0),
				moderationResults: [
					{ attemptNumber: newer.attemptNumber, status, validUntil: new Date(0) },
				],
			});
		},
	);

	it("enforces owner and legacy engine in the statement and binds hostile strings as values", async () => {
		const job = await createStatusJob({ id: `status-'---${crypto.randomUUID()}` });
		expect(await readEquivalentStatus("quoted-id", job.id, job.ownerId)).not.toBeNull();
		expect(
			await readEquivalentStatus("foreign-owner", job.id, `${job.ownerId}' OR TRUE --`),
		).toBeNull();
		expect(await readEquivalentStatus("absent-job", "' OR TRUE --", job.ownerId)).toBeNull();
		const video = await createStatusJob({ executionEngine: "video-workflow-v1" });
		expect(await readEquivalentStatus("foreign-engine", video.id, video.ownerId)).toBeNull();
		const organization = await createStatusJob({ ownerType: "ORGANIZATION" });
		expect(
			await readEquivalentStatus("organization-owner", organization.id, organization.ownerId),
		).toBeNull();
	});

	it("keeps foreign binding ownership visible to the API authorization filter", async () => {
		const job = await createStatusJob();
		const foreign = await createStatusJob();
		const asset = await createStatusAsset(foreign.ownerId, { kind: "INPUT" });
		await client.generationJobAsset.create({
			data: { jobId: job.id, assetId: asset.id, assetChecksum: "a".repeat(64), role: "INPUT" },
		});
		const result = await readEquivalentStatus("foreign-asset", job.id, job.ownerId);
		expect(result?.assets[0].asset.ownerId).toBe(foreign.ownerId);
	});

	it.each(["ACTIVE", "SETTLED", "RELEASED"])(
		"preserves image-pass funding and observes %s reservation state",
		async (status) => {
			const job = await createStatusJob({ fundingSource: "IMAGE_PASS", creditsReserved: 0n });
			const plan = await client.billingPlan.create({
				data: {
					provider: "paypal",
					productKind: "IMAGE_PASS",
					providerPriceId: job.ownerId,
					name: IMAGE_PASS_LEGACY_OFFER.offerKey,
					creditsPerPeriod: 0n,
					priceMicros: 1_000_000n,
					currency: "USD",
					metadata: { imagePassOfferSnapshot: IMAGE_PASS_LEGACY_OFFER },
				},
			});
			const checkout = await client.paymentCheckoutIntent.create({
				data: {
					provider: "paypal",
					productKind: "IMAGE_PASS",
					ownerType: "USER",
					ownerId: job.ownerId,
					submittedByUserId: job.ownerId,
					billingPlanId: plan.id,
					planKey: IMAGE_PASS_LEGACY_OFFER.offerKey,
					imagePassOfferSnapshot: IMAGE_PASS_LEGACY_OFFER,
					status: "COMPLETED",
					interval: "one-time",
					idempotencyKey: job.ownerId,
				},
			});
			const grant = await client.imagePassGrant.create({
				data: {
					checkoutIntentId: checkout.id,
					ownerId: job.ownerId,
					provider: "paypal",
					providerOrderId: job.ownerId,
					providerPaymentId: job.ownerId,
					paidAmountMicros: 1_000_000n,
					currency: "USD",
					offerSnapshot: IMAGE_PASS_LEGACY_OFFER,
					paidAt: new Date(),
					units: { create: [1, 2, 3].map((ordinal) => ({ ordinal })) },
				},
				include: { units: { orderBy: { ordinal: "asc" } } },
			});
			const reservation = await client.imagePassReservation.create({
				data: { jobId: job.id, ownerId: job.ownerId, unitId: grant.units[0].id },
			});
			await client.imagePassReservation.update({
				where: { id: reservation.id },
				data: { status, finalizedAt: status === "ACTIVE" ? null : new Date() },
			});
			expect(await readEquivalentStatus(`image-pass-${status}`, job.id, job.ownerId)).toMatchObject(
				{
					fundingSource: "IMAGE_PASS",
					creditsReserved: 0n,
					reservation: null,
					imagePassReservation: { status },
				},
			);
		},
	);

	it("reuses a caller transaction and reads its fresh settlement and asset state", async () => {
		const job = await createStatusJob({ status: "FAILED" });
		const funding = await createStatusFunding(job, { amount: 17n });
		expect(
			(await readEquivalentStatus("before-settlement", job.id, job.ownerId))?.reservation,
		).toEqual({ status: "ACTIVE", settledAmount: 0n, releasedAmount: 0n });
		await client.$transaction(async (transaction) => {
			await transaction.creditReservation.update({
				where: { jobId: job.id },
				data: { status: "SETTLED", settledAmount: 5n, releasedAmount: 12n },
			});
			await transaction.creditReservationAllocation.update({
				where: {
					reservationId_lotId: { reservationId: funding.reservation.id, lotId: funding.lot.id },
				},
				data: { settledAmount: 5n, releasedAmount: 12n },
			});
			await transaction.creditLot.update({
				where: { id: funding.lot.id },
				data: { remainingAmount: 12n, reservedAmount: 0n },
			});
			await transaction.creditAccount.update({
				where: { id: funding.account.id },
				data: { spendableCredits: 12n, reservedCredits: 0n },
			});
			expect(
				(await readEquivalentStatus("transaction-settlement", job.id, job.ownerId, transaction))
					?.reservation,
			).toEqual({ status: "SETTLED", settledAmount: 5n, releasedAmount: 12n });
		});
		expect(
			(await readEquivalentStatus("committed-settlement", job.id, job.ownerId))?.reservation,
		).toEqual({ status: "SETTLED", settledAmount: 5n, releasedAmount: 12n });
	});
});

describe("private image history projection", () => {
	const verification = {
		provider: "test",
		ruleVersion: "v1",
		policyVersion: "v1",
		now: new Date(),
	};

	it("proves an empty editor queue with one owner-scoped balance read", async () => {
		const ownerId = crypto.randomUUID();
		await createStatusJob();
		const hasJobs = async () => {
			statements.length = 0;
			const balance = await getImageFundingBalance(ownerId, client, { editor: true });
			expect(statements).toHaveLength(1);
			expect(statements[0]).not.toMatch(/inputSnapshot|generation_job_asset|generation_attempt/);
			return balance.navigation?.hasJobs;
		};
		expect(await hasJobs()).toBe(false);
		await createStatusJob({ ownerId, productKey: "image-gpt-image-2" });
		expect(await hasJobs()).toBe(true);
		statements.length = 0;
		await getImageFundingBalance(ownerId, client);
		expect(statements[0]).not.toContain("generation_job");
	});

	it("reads a bounded batch or keyset page in one statement, without private inputs or evidence", async () => {
		const ownerId = crypto.randomUUID();
		const createdAt = new Date("2026-12-01T00:00:00.123Z");
		const inputSnapshot = {
			kind: "text-to-image",
			skuKey: "gpt-image-2-1k",
			aspectRatio: "1:1",
			background: null,
			prompt: "private".repeat(1024),
			sourceAssetId: "private",
			modelId: "secret",
		};
		const common = { ownerId, createdAt, inputSnapshot, productKey: "image-gpt-image-2" };
		const a = await createStatusJob({ ...common, id: ownerId + "-a", status: "SUCCEEDED" });
		const b = await createStatusJob({ ...common, id: ownerId + "-b", status: "PROVIDER_RUNNING" });
		await createStatusFunding(b, { amount: 17n, settledAmount: 13n, releasedAmount: 4n });
		const video = await createStatusJob({ ...common, executionEngine: "video-workflow-v1" });
		const other = await createStatusJob();
		const retired = await createStatusJob({ ownerId });
		const read = async (filter: Partial<Parameters<typeof listOwnedImageJobs>[0]>) => {
			statements.length = 0;
			const result = await listOwnedImageJobs(
				{ ownerId, take: 20, ...filter },
				verification,
				client,
			);
			expect(statements).toHaveLength(1);
			expect(statements[0]).not.toMatch(
				/rawEnvelope|objectKey|pricingSnapshot|sourceUrl|generation_attempt/,
			);
			return result;
		};
		const jobs = await read({ jobIds: [other.id, video.id, a.id, b.id, a.id] });
		expect(jobs.map((job) => job.id)).toEqual([b.id, a.id]);
		expect(jobs[0]).toMatchObject({ creditsCharged: 13n, creditsReleased: 4n, ready: 0, total: 0 });
		expect(jobs[1]).toMatchObject({ creditsCharged: 0n, creditsReleased: 0n });
		expect(statements[0]).not.toContain("jsonb_each");
		expect(jobs[0]?.inputSnapshot).toBeNull();
		const recent = await read({ recent: true });
		expect(recent.map((job) => job.id)).toEqual([b.id, a.id]);
		expect(recent[0]?.inputSnapshot).toEqual({
			kind: "text-to-image",
			skuKey: "gpt-image-2-1k",
			aspectRatio: "1:1",
			background: null,
		});
		expect((await read({ productKey: common.productKey, take: 1 }))[0]?.id).toBe(b.id);
		expect((await read({ productKey: common.productKey, cursor: b })).map((job) => job.id)).toEqual(
			[a.id],
		);
		expect((await read({ status: "active", recent: true })).map((job) => job.id)).toEqual([b.id]);
		expect((await read({ status: "succeeded" })).map((job) => job.id)).toEqual([a.id]);
		expect(await read({ status: "failed" })).toEqual([]);
		expect(await read({ status: "canceled" })).toEqual([]);
		expect((await read({ jobIds: [retired.id] }))[0]?.id).toBe(retired.id);
	});

	it("counts only the owner's currently approved, unexpired outputs even at the same job version", async () => {
		const job = await createStatusJob({
			inputSnapshot: { skuKey: MOTION_LAYERS.skuKey, prompt: "private" },
		});
		const asset = await createStatusAsset(job.ownerId);
		const binding = await client.generationJobAsset.create({
			data: { jobId: job.id, assetId: asset.id, assetChecksum: asset.checksum!, role: "OUTPUT" },
		});
		const evidence = await createStatusEvidence(asset.id);
		const approve = {
			status: "READY" as const,
			verificationGeneration: 1,
			verificationAttemptCount: 1,
			verificationProvider: "test",
			verificationProviderTaskId: "task",
			verificationRuleVersion: "v1",
			verificationPolicyVersion: "v1",
			verificationValidUntil: evidence.validUntil,
		};
		const read = async (policy = verification) =>
			(
				await listOwnedImageJobs(
					{ ownerId: job.ownerId, jobIds: [job.id], take: 1 },
					policy,
					client,
				)
			)[0];
		expect(await read()).toMatchObject({ ready: 0, total: 1, inputSnapshot: null });
		await client.mediaAsset.update({ where: { id: asset.id }, data: approve });
		const ready = await read();
		expect(ready).toMatchObject({ ready: 1, total: 1 });
		expect(ready?.inputSnapshot).toEqual({ skuKey: MOTION_LAYERS.skuKey });
		await client.generationJobAsset.update({
			where: { id: binding.id },
			data: { assetChecksum: "different-file" },
		});
		expect(await read()).toMatchObject({ ready: 0, total: 1 });
		await client.generationJobAsset.update({
			where: { id: binding.id },
			data: { assetChecksum: asset.checksum! },
		});
		expect(await read()).toMatchObject({ ready: 1, total: 1 });
		expect(await read({ ...verification, policyVersion: "v2" })).toMatchObject({
			ready: 0,
			total: 1,
		});
		for (const change of [{ deleteAfter: new Date(0) }, { deletedAt: new Date(0) }]) {
			await client.mediaAsset.update({
				where: { id: asset.id },
				data: { ...approve, deletedAt: null, deleteAfter: null, ownerId: job.ownerId, ...change },
			});
			expect(await read()).toMatchObject({ ready: 0, total: 1 });
		}
		await client.mediaAsset.update({ where: { id: asset.id }, data: approve });
		await createStatusEvidence(asset.id, { attemptNumber: 2, status: "REJECTED" });
		expect(await read()).toMatchObject({ ready: 0, total: 1 });
	});
});
