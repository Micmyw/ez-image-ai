import { describe, expect, it, vi } from "vitest";
vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database/client", () => ({ getRequestSqlDatabase: () => ({}), db: {} }));
vi.mock("@repo/database/media-editor", () => ({
	findGenerationSubmissionQuote: vi.fn(),
	recordGrowthEvent: vi.fn(),
	createGenerationJobTransaction: vi.fn(),
	recordTextModerationOutcome: vi.fn(),
	findEligibleImageEditParentForOwner: vi.fn(),
	unexpiredStorageReservations: () => ({}),
}));
vi.mock("@repo/jobs", () => ({ resolveDatabaseDispatchRoute: vi.fn() }));
vi.mock("@repo/jobs/orchestration/client", () => ({ dispatchJob: vi.fn() }));
vi.mock("@repo/logs", () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

import { call } from "@orpc/server";
import { auth } from "@repo/auth";
import { findGenerationSubmissionQuote, recordGrowthEvent } from "@repo/database/media-editor";
import { dispatchJob } from "@repo/jobs/orchestration/client";
import { runWithMediaJobEvents } from "@repo/jobs/realtime/context";

import { createFlowTiming } from "../lib/flow-timing";
import { prepareGenerationQuoteForUser } from "./create-quote";
import {
	submitGeneration,
	submitGenerationForUser,
	submitGenerationInputSchema,
} from "./submit-generation";

type Dependencies = NonNullable<Parameters<typeof submitGenerationForUser>[2]>;
type Quote = NonNullable<Awaited<ReturnType<Dependencies["findQuote"]>>>;
const input = submitGenerationInputSchema.parse({
	productKey: "image-nano-banana-2-lite",
	expectedCredits: "5",
	idempotencyKey: "submission-1",
	input: {
		kind: "text-to-image",
		prompt: "A paper landscape",
		skuKey: "nano-banana-2-lite-1k",
		aspectRatio: "auto",
	},
});
function fixture() {
	const quotes = new Map<string, Quote>();
	const findQuote = vi.fn<Dependencies["findQuote"]>(async (_owner, id) => quotes.get(id) ?? null);
	const createQuote = vi.fn<Dependencies["createQuote"]>(
		async (ownerId, _input, _deps, submission) => {
			if (quotes.has(submission.quoteId)) throw { code: "P2002" };
			const quote: Quote = {
				id: submission.quoteId,
				ownerId,
				productKey: input.productKey,
				catalogVersion: "v1",
				pricingVersion: "v1",
				credits: 5n,
				costMicros: 20_000n,
				expiresAt: new Date("2099-01-01"),
				inputSnapshot: { submissionFingerprint: submission.fingerprint },
				pricingSnapshot: {},
				job: null,
				continuationEventIds: [],
			};
			quotes.set(quote.id, quote);
			return {
				...quote,
				admission:
					submission.mode === "submit"
						? {
								preparedQuote: {
									...quote,
									ownerType: "USER" as const,
									submittedByUserId: ownerId,
									quoteId: quote.id,
									inputSnapshot: { submissionFingerprint: submission.fingerprint },
									pricingSnapshot: {},
									moderation: {
										decision: "ALLOW" as const,
										provider: "test",
										ruleVersion: "rule",
										reasonCode: "NO_POLICY_MATCH",
										inputFingerprint: "a".repeat(64),
									},
								},
								routeGraphOptions: {
									generationEnabled: true,
									enabledProviders: new Set(["kie" as const]),
								},
							}
						: undefined,
				catalogVersion: "v1",
				pricingVersion: "v1",
				fundingSource: "CREDITS",
				imagePassUnits: 0,
			};
		},
	);
	const createJob = vi.fn<Dependencies["createJob"]>(async (_owner, request) => {
		const quote = quotes.get(request.quoteId)!;
		const replayed = Boolean(quote.job);
		quote.job ??= {
			id: `job-${quotes.size}`,
			status: "RESERVED",
			version: 0,
			createdAt: new Date("2026-12-12T01:00:00Z"),
			creditsReserved: 5n,
			fundingSource: "CREDITS",
			idempotencyKey: request.idempotencyKey,
		};
		quote.continuationEventIds = ["accepted-event"];
		return {
			job: { ...quote.job!, fundingSource: "CREDITS" as const },
			creditUpdate: { version: 9, spendableCredits: 12n, reservedCredits: 5n },
			replayed,
			committedQuote: quote,
			continuationEventIds: quote.continuationEventIds,
		};
	});
	const dispatch = vi.fn<Dependencies["dispatch"]>().mockResolvedValue(undefined);
	return {
		quotes,
		dependencies: {
			findQuote,
			createQuote,
			createJob,
			dispatch,
		},
	};
}
function deferred() {
	let resolve!: () => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<void>((onResolve, onReject) => {
		resolve = onResolve;
		reject = onReject;
	});
	return { promise, resolve, reject };
}
describe("combined generation admission", () => {
	it("binds order, both asset identities and the second token to preparation and replay", async () => {
		const { dependencies } = fixture();
		const sourceAssetId = crypto.randomUUID();
		const referenceAssetId = crypto.randomUUID();
		const pair = {
			kind: "image-to-image" as const,
			prompt: "Keep the first subject",
			skuKey: "nano-banana-2-lite-1k" as const,
			aspectRatio: "auto" as const,
			sourceAssetId,
			referenceAssetId,
		};
		const request = submitGenerationInputSchema.parse({
			...input,
			input: pair,
			temporaryReferenceToken: "source-token",
			referenceTemporaryToken: "reference-token",
		});
		expect(
			submitGenerationInputSchema.safeParse({ ...input, referenceTemporaryToken: "orphan" })
				.success,
		).toBe(false);
		await prepareGenerationQuoteForUser(
			"user",
			{
				...request,
				preparation: {
					idempotencyKey: input.idempotencyKey,
					expectedCredits: input.expectedCredits,
				},
			},
			dependencies,
		);
		for (const change of [
			{ input: { ...pair, referenceAssetId: crypto.randomUUID() } },
			{ input: { ...pair, sourceAssetId: referenceAssetId, referenceAssetId: sourceAssetId } },
			{ referenceTemporaryToken: "different-token" },
			{ referenceTemporaryToken: undefined },
		]) {
			await expect(
				submitGenerationForUser("user", { ...request, ...change }, dependencies),
			).rejects.toThrow("IDEMPOTENCY_CONFLICT");
		}
		expect(dependencies.createJob).not.toHaveBeenCalled();
		await expect(submitGenerationForUser("user", request, dependencies)).resolves.toMatchObject({
			replayed: false,
		});
		await expect(submitGenerationForUser("user", request, dependencies)).resolves.toMatchObject({
			replayed: true,
		});
		await expect(
			submitGenerationForUser(
				"user",
				{ ...request, referenceTemporaryToken: "different-token" },
				dependencies,
			),
		).rejects.toThrow("IDEMPOTENCY_CONFLICT");
		expect(dependencies.createJob).toHaveBeenCalledOnce();
	});
	it.each(["off", "unbound", "subscribed", "review", "approved", "queue"] as const)(
		"returns progress without asset grants only on the original reservation (%s)",
		async (mode) => {
			const f = fixture();
			const create = f.dependencies.createJob.getMockImplementation()!;
			f.dependencies.createJob.mockImplementationOnce(async (...args) => {
				const created = await create(...args);
				return {
					...created,
					...(mode === "review" && { verificationAssetId: "source" }),
					...(mode === "queue" && { notBefore: Date.now() + 10_000 }),
				};
			});
			const request =
				mode === "review" || mode === "approved"
					? {
							...input,
							input: { ...input.input, kind: "image-to-image" as const, sourceAssetId: "source" },
						}
					: input;
			const binding = mode === "unbound" ? undefined : { idFromName: vi.fn(), get: vi.fn() };
			vi.stubEnv("MEDIA_JOB_EVENTS_ENABLED", String(mode !== "off" && mode !== "queue"));
			try {
				const submit = () =>
					runWithMediaJobEvents(binding, () =>
						submitGenerationForUser("user", request, f.dependencies),
					);
				const first = await submit();
				expect(first.progress).toEqual({
					ownerId: "user",
					eventsEnabled: !["off", "unbound", "queue"].includes(mode),
					inputReferenceState:
						mode === "review" ? "VERIFYING" : mode === "approved" ? "READY" : null,
					observedAt: expect.any(Number),
					queueWait:
						mode === "queue"
							? { eligibleAt: expect.any(String), seconds: expect.any(Number) }
							: undefined,
				});
				expect((await submit()).progress).toBeUndefined();
				expect(f.dependencies.createJob).toHaveBeenCalledOnce();
				expect(binding?.get.mock.calls ?? []).toHaveLength(0);
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);
	it.each([undefined, "paid"] as const)(
		"binds paid-template context to preparation (%s)",
		async (generationAccess) => {
			const f = fixture();
			const preparedInput = {
				...input,
				generationAccess,
				preparation: {
					idempotencyKey: input.idempotencyKey,
					expectedCredits: input.expectedCredits,
				},
			};
			await prepareGenerationQuoteForUser("user", preparedInput, f.dependencies);
			await expect(
				submitGenerationForUser(
					"user",
					{
						...input,
						generationAccess: generationAccess ? undefined : "paid",
					},
					f.dependencies,
				),
			).rejects.toThrow("IDEMPOTENCY_CONFLICT");
			expect(f.dependencies.createJob).not.toHaveBeenCalled();
			await expect(
				submitGenerationForUser("user", { ...input, generationAccess }, f.dependencies),
			).resolves.toMatchObject({ replayed: false });
		},
	);
	it("prepares once without reserving credits and consumes the exact quote on click", async () => {
		const f = fixture();
		const preparedInput = {
			...input,
			preparation: { idempotencyKey: input.idempotencyKey, expectedCredits: input.expectedCredits },
		};
		const prepared = await prepareGenerationQuoteForUser("user", preparedInput, f.dependencies);
		const duplicate = await prepareGenerationQuoteForUser("user", preparedInput, f.dependencies);
		expect(duplicate.id).toBe(prepared.id);
		expect(f.dependencies.createQuote).toHaveBeenCalledOnce();
		expect(f.dependencies.createJob).not.toHaveBeenCalled();
		expect(f.dependencies.dispatch).not.toHaveBeenCalled();
		const submitted = await submitGenerationForUser("user", input, f.dependencies);
		expect(submitted.quote.id).toBe(prepared.id);
		expect(submitted.creditUpdate).toEqual({
			ownerId: "user",
			version: 9,
			spendableCredits: "12",
			reservedCredits: "5",
		});
		expect(f.dependencies.createQuote).toHaveBeenCalledOnce();
		expect(f.dependencies.createJob).toHaveBeenCalledOnce();
		const replay = await submitGenerationForUser("user", input, f.dependencies);
		expect(replay.creditUpdate).toBeUndefined();
		expect(f.dependencies.createJob).toHaveBeenCalledOnce();
	});
	it("rejects changed prepared text and an expired unused preparation", async () => {
		const f = fixture();
		const preparedInput = {
			...input,
			preparation: { idempotencyKey: input.idempotencyKey, expectedCredits: input.expectedCredits },
		};
		const quote = await prepareGenerationQuoteForUser("user", preparedInput, f.dependencies);
		await expect(
			prepareGenerationQuoteForUser(
				"user",
				{ ...preparedInput, input: { ...input.input, prompt: "different text" } },
				f.dependencies,
			),
		).rejects.toThrow("IDEMPOTENCY_CONFLICT");
		f.quotes.get(quote.id)!.expiresAt = new Date(0);
		await expect(
			prepareGenerationQuoteForUser("user", preparedInput, f.dependencies),
		).rejects.toThrow("QUOTE_EXPIRED");
		expect(f.dependencies.createQuote).toHaveBeenCalledOnce();
		expect(f.dependencies.createJob).not.toHaveBeenCalled();
	});
	it("keeps diagnostic references outside the accepted submission identity", async () => {
		const f = fixture();
		const first = await submitGenerationForUser(
			"user",
			{
				...input,
				journey: { actionRef: "d1bb1e98-5d0c-4adc-83de-a7024200491b" },
			},
			f.dependencies,
		);
		const replay = await submitGenerationForUser(
			"user",
			{
				...input,
				journey: { actionRef: "478d8d53-c4fa-4a88-af0f-bd018b920388" },
			},
			f.dependencies,
		);
		expect(replay.job.id).toBe(first.job.id);
		expect(replay.replayed).toBe(true);
		expect(replay.job.createdAt).toBe("2026-12-12T01:00:00.000Z");
		expect(f.dependencies.createJob).toHaveBeenCalledTimes(1);
		expect(
			submitGenerationInputSchema.parse({
				...input,
				journey: { actionRef: "478d8d53-c4fa-4a88-af0f-bd018b920388", prompt: "private input" },
			}).journey,
		).toBeUndefined();
	});
	it.each(["IMAGE_PASS", "unknown"])(
		"refuses a replay whose durable funding %s conflicts with its quote",
		async (fundingSource) => {
			const f = fixture();
			await submitGenerationForUser("user", input, f.dependencies);
			[...f.quotes.values()][0]!.job!.fundingSource = fundingSource;
			await expect(submitGenerationForUser("user", input, f.dependencies)).rejects.toThrow(
				"GENERATION_FUNDING_CONFLICT",
			);
		},
	);
	it("retains the old credit idempotency identity when funding is explicitly CREDITS", async () => {
		const f = fixture();
		await submitGenerationForUser("user", input, f.dependencies);
		const replay = await submitGenerationForUser(
			"user",
			{ ...input, fundingSource: "CREDITS" },
			f.dependencies,
		);
		expect(replay.replayed).toBe(true);
	});
	it("cannot reuse a credit submission idempotency key to reserve an image pass", async () => {
		const f = fixture();
		await submitGenerationForUser("user", input, f.dependencies);
		await expect(
			submitGenerationForUser("user", { ...input, fundingSource: "IMAGE_PASS" }, f.dependencies),
		).rejects.toThrow("IDEMPOTENCY_CONFLICT");
	});
	it("starts the committed wake immediately and returns while managed dispatch is pending", async () => {
		const f = fixture();
		const wake = deferred();
		const pending: Promise<unknown>[] = [];
		f.dependencies.dispatch.mockImplementation(() => {
			expect([...f.quotes.values()][0].job).not.toBeNull();
			return wake.promise;
		});
		const result = await submitGenerationForUser(
			"owner",
			input,
			f.dependencies,
			createFlowTiming(),
			(task) => pending.push(task),
		);
		expect(result.job.id).toBe("job-1");
		expect(f.dependencies.dispatch).toHaveBeenCalledTimes(1);
		expect(pending).toHaveLength(1);
		wake.resolve();
		await Promise.all(pending);
	});

	it("retains the await path without a request hook", async () => {
		const f = fixture();
		const wake = deferred();
		const started = deferred();
		f.dependencies.dispatch.mockImplementation(() => {
			started.resolve();
			return wake.promise;
		});
		let returned = false;
		const response = submitGenerationForUser("owner", input, f.dependencies).then(() => {
			returned = true;
		});
		await started.promise;
		expect(returned).toBe(false);
		wake.resolve();
		await response;
		expect(returned).toBe(true);
	});

	it("awaits the same started wake if registration fails without dispatching twice", async () => {
		const f = fixture();
		const wake = deferred();
		const registered = deferred();
		f.dependencies.dispatch.mockReturnValue(wake.promise);
		let returned = false;
		const response = submitGenerationForUser(
			"owner",
			input,
			f.dependencies,
			createFlowTiming(),
			() => {
				registered.resolve();
				throw new Error("WAIT_UNTIL_FAILED");
			},
		).then(() => {
			returned = true;
		});
		await registered.promise;
		expect(returned).toBe(false);
		expect(f.dependencies.dispatch).toHaveBeenCalledTimes(1);
		wake.resolve();
		await response;
		expect(returned).toBe(true);
	});

	it("keeps a committed admission accepted when background dispatch rejects and replay never reserves twice", async () => {
		const f = fixture();
		const wake = deferred();
		const pending: Promise<unknown>[] = [];
		f.dependencies.dispatch.mockReturnValueOnce(wake.promise);
		const result = await submitGenerationForUser(
			"owner",
			input,
			f.dependencies,
			createFlowTiming(),
			(task) => pending.push(task),
		);
		wake.reject(new Error("WAKE_FAILED"));
		await Promise.all(pending);
		const replay = await submitGenerationForUser(
			"owner",
			input,
			f.dependencies,
			createFlowTiming(),
			(task) => pending.push(task),
		);
		await Promise.all(pending);
		expect(replay).toMatchObject({ job: { id: result.job.id }, replayed: true });
		expect(f.dependencies.createJob).toHaveBeenCalledTimes(1);
		expect(f.dependencies.createQuote).toHaveBeenCalledTimes(1);
	});
	it("freezes one quote and creates one job with the displayed price", async () => {
		const f = fixture();
		const result = await submitGenerationForUser("owner", input, f.dependencies);
		expect(result.job.creditsReserved).toBe("5");
		expect(result.job.createdAt).toBe("2026-12-12T01:00:00.000Z");
		expect(f.dependencies.createQuote).toHaveBeenCalledWith(
			"owner",
			input,
			undefined,
			expect.objectContaining({ expectedCredits: "5", quoteId: expect.stringMatching(/^submit_/) }),
			expect.objectContaining({ measure: expect.any(Function) }),
		);
		expect(f.dependencies.createJob).toHaveBeenCalledTimes(1);
	});
	it("returns a replay without re-registering analytics or a wake when no event is pending", async () => {
		const f = fixture();
		const first = await submitGenerationForUser("owner", input, f.dependencies);
		const quote = f.quotes.get(first.quote.id)!;
		quote.continuationEventIds = [];
		vi.mocked(findGenerationSubmissionQuote).mockResolvedValueOnce({
			quote,
			busy: false,
			recentRejection: null,
		});
		vi.mocked(auth.api.getSession).mockResolvedValueOnce({
			user: { id: "owner", isAnonymous: false },
			session: { id: "s" },
		} as never);
		const defer = vi.fn();
		const headers = new Headers({
			cookie: "consent=true; consent_version=2; ezpic_analytics_session=sha256:" + "c".repeat(64),
		});
		await expect(
			call(submitGeneration, input, { context: { headers, defer } }),
		).resolves.toMatchObject({
			job: { id: first.job.id },
			replayed: true,
		});
		expect(recordGrowthEvent).not.toHaveBeenCalled();
		expect(dispatchJob).not.toHaveBeenCalled();
		expect(defer).not.toHaveBeenCalled();
	});
	it("recovers an accepted submission after response loss and quote expiry without reserving again", async () => {
		const f = fixture();
		await submitGenerationForUser("owner", input, f.dependencies);
		for (const quote of f.quotes.values()) quote.expiresAt = new Date("2000-01-01");
		const replay = await submitGenerationForUser("owner", input, f.dependencies);
		expect(replay.replayed).toBe(true);
		expect(f.dependencies.dispatch).toHaveBeenLastCalledWith(
			expect.objectContaining({ replayed: true, continuationEventIds: ["accepted-event"] }),
		);
		expect(JSON.stringify(replay)).not.toContain("accepted-event");
		expect(f.dependencies.findQuote).toHaveBeenCalledTimes(2);
		expect(f.dependencies.createQuote).toHaveBeenCalledTimes(1);
		expect(f.dependencies.createJob).toHaveBeenCalledTimes(1);
	});
	it("returns the accepted pass job after expiry without checking the balance a second time", async () => {
		const f = fixture();
		await submitGenerationForUser(
			"owner",
			{ ...input, fundingSource: "IMAGE_PASS" },
			f.dependencies,
		);
		const quote = [...f.quotes.values()][0]!;
		quote.expiresAt = new Date(0);
		quote.pricingSnapshot = { fundingSource: "IMAGE_PASS" };
		quote.job!.fundingSource = "IMAGE_PASS";
		quote.job!.creditsReserved = 0n;
		f.dependencies.createJob.mockRejectedValue(new Error("IMAGE_PASS_INSUFFICIENT"));
		await expect(
			submitGenerationForUser("owner", { ...input, fundingSource: "IMAGE_PASS" }, f.dependencies),
		).resolves.toMatchObject({
			replayed: true,
			job: {
				id: quote.job!.id,
				creditsReserved: "0",
				fundingSource: "IMAGE_PASS",
				imagePassUnits: 1,
			},
		});
		expect(f.dependencies.createJob).toHaveBeenCalledOnce();
	});
	it("handles a concurrent quote insert race using the same quote and job key", async () => {
		const f = fixture();
		const results = await Promise.all([
			submitGenerationForUser("owner", input, f.dependencies),
			submitGenerationForUser("owner", input, f.dependencies),
		]);
		expect(new Set(results.map((r) => r.job.id)).size).toBe(1);
		expect(f.quotes.size).toBe(1);
	});
	it("recovers a concurrently committed job after admission observes a reserved balance", async () => {
		const f = fixture();
		const createJob = f.dependencies.createJob.getMockImplementation()!;
		f.dependencies.createJob.mockImplementationOnce(async (...args) => {
			await createJob(...args);
			throw new Error("INSUFFICIENT_CREDITS");
		});
		const result = await submitGenerationForUser("owner", input, f.dependencies);
		expect(result).toMatchObject({ replayed: true, job: { id: "job-1" } });
		expect(f.dependencies.createJob).toHaveBeenCalledTimes(1);
	});
	it("recovers a job committed while quote preflight observes the newly reserved balance", async () => {
		const f = fixture();
		const createQuote = f.dependencies.createQuote.getMockImplementation()!;
		f.dependencies.createQuote.mockImplementationOnce(async (...args) => {
			const quote = await createQuote(...args);
			await f.dependencies.createJob(
				"owner",
				{
					quoteId: quote.id,
					idempotencyKey: input.idempotencyKey,
				},
				quote.admission!,
			);
			throw new Error("INSUFFICIENT_CREDITS");
		});
		await expect(submitGenerationForUser("owner", input, f.dependencies)).resolves.toMatchObject({
			replayed: true,
			job: { id: "job-1" },
		});
		expect(f.dependencies.createJob).toHaveBeenCalledOnce();
	});
	it("rejects a concurrent accepted job with the same key but a different frozen submission", async () => {
		const f = fixture();
		const createJob = f.dependencies.createJob.getMockImplementation()!;
		f.dependencies.createJob.mockImplementationOnce(async (...args) => {
			await createJob(...args);
			const quote = f.quotes.get(args[1].quoteId)!;
			quote.inputSnapshot = { submissionFingerprint: "b".repeat(64) };
			throw new Error("INSUFFICIENT_CREDITS");
		});
		await expect(submitGenerationForUser("owner", input, f.dependencies)).rejects.toThrow(
			"IDEMPOTENCY_CONFLICT",
		);
		expect(f.dependencies.dispatch).not.toHaveBeenCalled();
	});
	it.each([
		{ ...input, input: { ...input.input, prompt: "Changed prompt" } },
		{ ...input, expectedCredits: "7" },
		{ ...input, parentJobId: "another-parent" },
	])("rejects reusing an operation key for changed input", async (changed) => {
		const f = fixture();
		await submitGenerationForUser("owner", input, f.dependencies);
		await expect(submitGenerationForUser("owner", changed, f.dependencies)).rejects.toThrow(
			"IDEMPOTENCY_CONFLICT",
		);
		expect(f.dependencies.createJob).toHaveBeenCalledTimes(1);
	});
	it("binds the deterministic quote to the authenticated owner", async () => {
		const f = fixture();
		const a = await submitGenerationForUser("owner-a", input, f.dependencies);
		const b = await submitGenerationForUser("owner-b", input, f.dependencies);
		expect(a.quote.id).not.toBe(b.quote.id);
	});
	it.each(["PRICE_CHANGED", "TEXT_MODERATION_REJECT", "INSUFFICIENT_CREDITS"])(
		"does not create a job after %s",
		async (code) => {
			const f = fixture();
			f.dependencies.createQuote.mockRejectedValue(new Error(code));
			await expect(submitGenerationForUser("owner", input, f.dependencies)).rejects.toThrow(code);
			expect(f.dependencies.createJob).not.toHaveBeenCalled();
			expect(f.dependencies.dispatch).not.toHaveBeenCalled();
		},
	);
});
