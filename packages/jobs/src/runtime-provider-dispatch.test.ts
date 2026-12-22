import { createRouteGraphSnapshot } from "@repo/ai";
import { IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY } from "@repo/config/image-pass";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dispatchOrder = vi.hoisted(() => [] as string[]);
vi.mock("@repo/database", async (importOriginal) => ({
	...(await importOriginal<typeof import("@repo/database")>()),
	getImagePhaseOwner: async () => undefined,
	runReadCommitted: async (
		database: { $transaction(operation: unknown, options: unknown): Promise<unknown> },
		operation: unknown,
	) =>
		database.$transaction(operation, {
			isolationLevel: "ReadCommitted",
			maxWait: 5_000,
			timeout: 20_000,
		}),
	PROVIDER_DISPATCH_RETRY_MS: 5_000,
	expireGuestJobBeforeProvider: vi.fn(async (input: { jobId: string }) => ({
		outcome: "EXPIRED",
		jobId: input.jobId,
	})),
}));

import { dispatchGeneration } from "./handlers/dispatch-generation";
import { createDatabaseDispatchStore } from "./runtime";

const now = new Date("2026-10-19T12:00:00Z");
const route = {
	provider: "kie" as const,
	providerModelId: "nano-banana-2-lite",
	providerCostMicros: 20_000,
	weight: 100,
};

function fixture(guest = false, databaseClock = () => new Date()) {
	const job = {
		id: "provider-queue-job",
		version: 4,
		rowVersion: "100",
		ownerType: "USER",
		ownerId: "funded-owner",
		status: "DISPATCH_QUEUED",
		serviceClass: "STANDARD",
		productKey: "image-nano-banana-2-lite",
		catalogVersion: "2026-09-07.2",
		pricingVersion: "2026-09-07.2",
		dispatchEligibleAt: null as Date | null,
		inputSnapshot: {
			kind: "text-to-image",
			prompt: "A calm lake",
			skuKey: "nano-banana-2-lite-1k",
			aspectRatio: "1:1",
		},
		pricingSnapshot: {
			routeGraph: createRouteGraphSnapshot({
				productKey: "image-nano-banana-2-lite",
				catalogVersion: "2026-09-07.2",
				pricingVersion: "2026-09-07.2",
				routes: [route],
			}),
		},
		quote: { costMicros: 20_000n, moderationDecision: "ALLOW" },
		attempts: [] as Array<Record<string, unknown>>,
		assets: [],
		guestTrial: null,
	};
	if (guest) {
		Object.assign(job, {
			ownerId: "guest-owner",
			serviceClass: "GUEST_SLOW",
			guestTrialId: "guest-trial",
			creditsReserved: 10n,
			createdAt: new Date(now.getTime() - 1_000),
			guestTrial: {
				id: "guest-trial",
				ownerId: "guest-owner",
				promotionPeriod: "queue-test",
				eligibility: "IN_FLIGHT",
				riskState: "HELD",
				frozenQuotedRiskMicros: 20_000n,
				sponsorCredits: 10n,
				currentJobId: job.id,
				consumedJobId: null,
				expiresAt: new Date(now.getTime() + 60_000),
				linkedAt: null,
				providerBoundaryAt: null,
				linkIntents: [],
			},
		});
	}
	const events = new Map<string, { id: string; availableAt: Date; payload: unknown }>();
	const prepared = vi.fn((..._values: unknown[]) => {});
	const consumeTrial = vi.fn();
	const tx = {
		$executeRaw: vi.fn(async (_query: unknown, key: string) => {
			dispatchOrder.push(`lock:${key}`);
			return 0;
		}),
		$queryRaw: vi.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
			const statement = sql.join("?");
			if (statement.includes('AS "disabled"')) {
				dispatchOrder.push("read-job");
				return [
					{
						...job,
						...job.quote,
						existing: job.attempts[0],
						disabled: false,
						now: databaseClock(),
						guestPeriod: guest ? "queue-test" : null,
					},
				];
			}
			if (statement.includes('AS "checkedAt"'))
				return job.guestTrial
					? [
							Object.assign(
								{
									checkedAt: databaseClock(),
									value: true,
									version: 7,
									createdAt: now,
									riskExpiresAt: new Date(now.getTime() + 60_000),
									reservedMicros: 20_000n,
									consumedMicros: 0n,
									hardLimitMicros: 250_000n,
								},
								job.guestTrial,
							),
						]
					: [];
			if (statement.includes("INSERT INTO generation_attempt AS a")) {
				prepared(...values);
				return [{ attemptRowVersion: "101", jobRowVersion: "101" }];
			}
			if (statement.includes("UPDATE guest_risk_budget_bucket")) {
				expect(statement).toContain("UPDATE guest_media_trial");
				consumeTrial();
				return [{ committed: true, consumed: true }];
			}
			return [{ id: "guest-trial" }];
		}),
		generationJob: {
			updateMany: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
				if (data.dispatchEligibleAt) job.dispatchEligibleAt = data.dispatchEligibleAt as Date;
				if (typeof data.status === "string") job.status = data.status;
				return { count: 1 };
			}),
		},
		generationAttempt: {
			update: vi.fn(async () => ({})),
		},
		outboxEvent: {
			upsert: vi.fn(async ({ where, create }) => {
				if (!events.has(where.dedupeKey)) {
					events.set(where.dedupeKey, { id: `event-${events.size + 1}`, ...create });
				}
				return events.get(where.dedupeKey)!;
			}),
		},
	};
	const database = {
		$transaction: vi.fn(async (callback: (client: typeof tx) => unknown) => callback(tx)),
	};
	const options = {
		environment: {
			NODE_ENV: "test",
			MEDIA_GENERATION_ENABLED: "true",
			MEDIA_NANO_BANANA_2_LITE_ENABLED: "true",
			VIDEO_V1_PROVIDER_CONCURRENCY: "5",
			GUEST_MEDIA_ENABLED: "true",
			GUEST_PROMOTION_PERIOD: "queue-test",
			GUEST_RISK_BUDGET_MICROS: "250000",
		},
		enabledProviders: new Set(["kie"] as const),
	};
	const store = createDatabaseDispatchStore(database as never, options);
	return { job, tx, database, store, events, options, prepared, consumeTrial };
}

describe("durable provider dispatch waiting", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(now);
		dispatchOrder.length = 0;
	});
	afterEach(() => vi.useRealTimers());

	it.each(["BYPASS", "REJECT", "REVIEW", "ERROR", "LEGACY_UNREVIEWED"])(
		"stops an unapproved %s prompt before creating a model attempt",
		async (moderationDecision) => {
			const f = fixture();
			f.job.quote.moderationDecision = moderationDecision;
			expect(await f.store.claimDispatch({ jobId: f.job.id, version: f.job.version })).toBeNull();
			expect(f.prepared).not.toHaveBeenCalled();
		},
	);

	it("never contacts the provider early even when the worker clock is ahead", async () => {
		const f = fixture(false, () => now);
		f.job.dispatchEligibleAt = new Date(now.getTime() + 10_000);
		vi.setSystemTime(new Date(now.getTime() + 60_000));
		const getProvider = vi.fn();
		const send = () =>
			dispatchGeneration(
				{ jobId: f.job.id, version: 4 },
				{
					store: f.store,
					getProvider,
					isGenerationEnabled: () => true,
				},
			);
		expect(await send()).toMatchObject({ outcome: "DEFERRED", retryAfterMs: 10_000 });
		expect(await send()).toMatchObject({ outcome: "DEFERRED", retryAfterMs: 10_000 });
		expect(getProvider).not.toHaveBeenCalled();
		expect(f.events.size).toBe(1);
	});

	it("dispatches four independently accepted jobs despite an unverified project limit of two", async () => {
		const fixtures = Array.from({ length: 4 }, (_, index) => {
			const f = fixture();
			f.job.id = `accepted-job-${index}`;
			f.job.ownerId = `funded-owner-${index}`;
			f.options.environment.VIDEO_V1_PROVIDER_CONCURRENCY = "2";
			return f;
		});
		const claims = await Promise.all(
			fixtures.map((f) => f.store.claimDispatch({ jobId: f.job.id, version: 4 })),
		);
		for (const [index, claim] of claims.entries()) {
			expect(claim).toMatchObject({ attemptId: expect.any(String), provider: "kie" });
			const { prepared } = fixtures[index]!;
			expect(prepared).toHaveBeenCalledOnce();
			expect(JSON.parse(prepared.mock.calls[0]![10] as string)).toMatchObject({
				submissionPhase: "pre_send",
			});
			expect(fixtures[index]!.tx.generationAttempt.update).not.toHaveBeenCalled();
		}
		expect(dispatchOrder.filter((value) => value.startsWith("lock:"))).toEqual(
			fixtures.map((f) => `lock:generation-dispatch:${f.job.id}`),
		);
	});
	it.each([
		["flare", "png", "4k", 360_000],
		["sunburst", "jpeg", "4k", 490_000],
		["sunburst", "svg", "1k", 215_000],
		["sunburst", "gif", "1k", 460_000],
	] as const)(
		"dispatches a frozen $2.99 pass %s %s %s quote at its full provider allowance",
		async (variant, outputFormat, size, providerCostMicros) => {
			const f = fixture();
			const productKey = `image-gpt-image-2-6-${variant}` as const;
			const providerModelId = `gpt-image-2-6/${variant}-text-to-image`;
			Object.assign(f.options.environment, {
				MEDIA_GPT_IMAGE_2_6_FLARE_ENABLED: "true",
				MEDIA_GPT_IMAGE_2_6_SUNBURST_ENABLED: "true",
			});
			Object.assign(f.job, {
				productKey,
				fundingSource: "IMAGE_PASS",
				creditsReserved: 0n,
				inputSnapshot: {
					...f.job.inputSnapshot,
					skuKey: `gpt-image-2-6-${variant}-${size}`,
					outputFormat,
					...(outputFormat === "gif" ? { frameCount: 16, frameDurationMs: 200 } : {}),
				},
				pricingSnapshot: {
					fundingSource: "IMAGE_PASS",
					imagePassUnits: 1,
					imagePassBenefitPolicy: IMAGE_PASS_GPT_IMAGE_26_BENEFIT_POLICY,
					routeGraph: createRouteGraphSnapshot({
						productKey,
						catalogVersion: f.job.catalogVersion,
						pricingVersion: f.job.pricingVersion,
						routes: [{ provider: "kie", providerModelId, providerCostMicros, weight: 100 }],
					}),
				},
				quote: { costMicros: BigInt(providerCostMicros), moderationDecision: "ALLOW" },
			});
			const frozenInput = structuredClone(f.job.inputSnapshot);
			const frozenPricing = structuredClone(f.job.pricingSnapshot);
			await expect(f.store.claimDispatch({ jobId: f.job.id, version: 4 })).resolves.toMatchObject({
				attemptId: expect.any(String),
				provider: "kie",
				providerModelId,
				input: frozenInput,
			});
			expect(f.prepared).toHaveBeenCalledOnce();
			const preparation = f.prepared.mock.calls[0]!;
			expect(preparation.slice(0, 8)).toEqual([
				f.job.id,
				4,
				f.job.status,
				f.job.rowVersion,
				expect.any(String),
				1,
				"kie",
				providerModelId,
			]);
			expect(preparation).not.toContain(JSON.stringify(frozenInput));
			expect(preparation).not.toContain(JSON.stringify(frozenPricing));
			expect(f.job.inputSnapshot).toEqual(frozenInput);
			expect(f.job.pricingSnapshot).toEqual(frozenPricing);
			expect(f.consumeTrial).not.toHaveBeenCalled();
		},
	);

	it("preserves an already persisted due time without crossing the provider send fence", async () => {
		const f = fixture();
		f.job.dispatchEligibleAt = new Date(now.getTime() + 5_000);
		const result = await f.store.claimDispatch({ jobId: f.job.id, version: f.job.version });
		expect(result).toEqual({
			deferred: true,
			retryAfterMs: 5_000,
			continuation: { eventIds: ["event-1"], notBefore: now.getTime() + 5_000 },
		});
		expect(f.job.dispatchEligibleAt).toEqual(new Date(now.getTime() + 5_000));
		expect([...f.events.values()]).toEqual([
			expect.objectContaining({
				eventType: "GENERATION_DISPATCH",
				availableAt: f.job.dispatchEligibleAt,
				payload: { jobId: f.job.id, version: 4 },
			}),
		]);
		expect(f.prepared).not.toHaveBeenCalled();
		expect(f.tx.generationAttempt.update).not.toHaveBeenCalled();
		expect(f.consumeTrial).not.toHaveBeenCalled();
		expect(f.tx.generationJob.updateMany).not.toHaveBeenCalled();
		expect(dispatchOrder).toEqual([`lock:generation-dispatch:${f.job.id}`, "read-job"]);
		expect(f.database.$transaction).toHaveBeenCalledWith(expect.any(Function), {
			isolationLevel: "ReadCommitted",
			maxWait: 5_000,
			timeout: 20_000,
		});
	});

	it("keeps two-image editing outside the existing single-image guest trial", async () => {
		const f = fixture(true);
		Object.assign(f.job.inputSnapshot, {
			kind: "image-to-image",
			sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
			referenceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNQ",
		});
		await expect(f.store.claimDispatch({ jobId: f.job.id, version: 4 })).resolves.toBeNull();
		expect(f.prepared).not.toHaveBeenCalled();
		expect(f.consumeTrial).not.toHaveBeenCalled();
	});

	it("keeps a waiting guest's trial and risk reservation untouched", async () => {
		const f = fixture(true);
		f.job.dispatchEligibleAt = new Date(now.getTime() + 5_000);
		expect(await f.store.claimDispatch({ jobId: f.job.id, version: 4 })).toMatchObject({
			deferred: true,
		});
		expect(f.prepared).not.toHaveBeenCalled();
		expect(f.consumeTrial).not.toHaveBeenCalled();
		expect(f.job).toMatchObject({
			guestTrial: { eligibility: "IN_FLIGHT", riskState: "HELD", consumedJobId: null },
		});
	});

	it("reuses the persisted deadline on early replay and can resume from it after process loss", async () => {
		const f = fixture();
		f.job.dispatchEligibleAt = new Date(now.getTime() + 5_000);
		await f.store.claimDispatch({ jobId: f.job.id, version: 4 });
		vi.setSystemTime(new Date(now.getTime() + 1_000));
		expect(await f.store.claimDispatch({ jobId: f.job.id, version: 4 })).toMatchObject({
			deferred: true,
			retryAfterMs: 4_000,
			continuation: { eventIds: ["event-1"], notBefore: now.getTime() + 5_000 },
		});
		expect(f.events.size).toBe(1);
		expect(f.prepared).not.toHaveBeenCalled();
		vi.setSystemTime(new Date(now.getTime() + 5_000));
		const restartedStore = createDatabaseDispatchStore(f.database as never, f.options);
		expect(await restartedStore.claimDispatch({ jobId: f.job.id, version: 4 })).toMatchObject({
			attemptId: expect.any(String),
			provider: "kie",
		});
		expect(f.prepared).toHaveBeenCalledOnce();
	});

	it("validates the pinned route from one authoritative read under the job lock", async () => {
		const f = fixture();
		await f.store.claimDispatch({
			jobId: f.job.id,
			version: 4,
			provider: "kie",
			providerModelId: route.providerModelId,
		});
		expect(dispatchOrder).toEqual([`lock:generation-dispatch:${f.job.id}`, "read-job"]);
	});

	it.each([
		{ uncertainSubmission: true },
		{ submittedAt: now },
		{ providerTaskId: "provider-accepted-task" },
	])("never resends a historical CREATED attempt with send evidence %j", async (evidence) => {
		const f = fixture();
		f.job.attempts.push({
			id: "historical-attempt",
			attemptNumber: 1,
			status: "CREATED",
			provider: "kie",
			providerModelId: route.providerModelId,
			uncertainSubmission: false,
			submittedAt: null,
			providerTaskId: null,
			...evidence,
		});
		expect(await f.store.claimDispatch({ jobId: f.job.id, version: 4 })).toBeNull();
		expect(f.prepared).not.toHaveBeenCalled();
		expect(f.tx.generationAttempt.update).not.toHaveBeenCalled();
		expect(f.tx.generationJob.updateMany).not.toHaveBeenCalled();
	});

	it("uses the locked trial and database time even if the executor's clock is behind", async () => {
		const f = fixture(true, () => new Date(now.getTime() + 60_001));
		expect(await f.store.claimDispatch({ jobId: f.job.id, version: 4 })).toBeNull();
		expect(f.prepared).not.toHaveBeenCalled();
		expect(f.consumeTrial).not.toHaveBeenCalled();
		expect(dispatchOrder).toEqual([
			`lock:generation-dispatch:${f.job.id}`,
			"read-job",
			"lock:guest-owner-promotion:guest-owner:queue-test",
		]);
	});

	it("does not suppress provider dispatch just because another guest has unfinished work", async () => {
		const f = fixture(true);
		Object.assign(f.job, { createdAt: new Date(now.getTime() - 15 * 60_000) });
		await expect(f.store.claimDispatch({ jobId: f.job.id, version: 4 })).resolves.toMatchObject({
			attemptId: expect.any(String),
			provider: "kie",
		});
		expect(f.prepared).toHaveBeenCalledOnce();
		expect(f.consumeTrial).toHaveBeenCalledOnce();
	});
});
