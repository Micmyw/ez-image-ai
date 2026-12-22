import {
	createRouteGraphSnapshot,
	KieProviderAdapter,
	MEDIA_VERIFICATION_POLICY_VERSION,
	MEDIA_VERIFICATION_RULE_VERSION,
	type MediaProviderAdapter,
} from "@repo/ai";
import type { GenerationSubmissionPreparation, ImagePhaseOwner } from "@repo/database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DispatchClaim } from "./contracts";
import { createDispatchPreSendProofs } from "./dispatch-pre-send-proof";
import { dispatchGeneration } from "./handlers/dispatch-generation";
import { createDatabaseDispatchStore } from "./runtime";

const now = new Date("2026-10-22T12:00:00Z");
const owner: ImagePhaseOwner = { workflowId: "workflow", phaseKey: "phase", epoch: 1 };
const route = {
	provider: "kie" as const,
	providerModelId: "nano-banana-2-lite",
	providerCostMicros: 20_000,
	weight: 100,
};

function fixture() {
	const job = {
		id: "job",
		version: 4,
		rowVersion: "100",
		status: "DISPATCH_QUEUED",
		executionEngine: "legacy",
		ownerType: "USER",
		ownerId: "owner",
		serviceClass: "STANDARD",
		productKey: "image-nano-banana-2-lite",
		catalogVersion: "2026-09-07.2",
		pricingVersion: "2026-09-07.2",
		dispatchEligibleAt: null,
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
		assets: [],
		guestTrial: null,
	};
	const attempt = {
		id: "attempt",
		jobId: job.id,
		attemptNumber: 1,
		provider: route.provider,
		providerModelId: route.providerModelId,
		status: "CREATED",
		uncertainSubmission: false,
		providerTaskId: null as string | null,
		submittedAt: null as Date | null,
		completedAt: null as Date | null,
		reconcileLeaseToken: null as string | null,
		reconcileLeasedUntil: null as Date | null,
		requestSnapshot: {} as Record<string, unknown>,
		nextReconcileAt: null as Date | null,
	};
	const state = {
		attemptRowVersion: "101",
		jobRowVersion: "101",
		owner: undefined as (ImagePhaseOwner & { leasedUntil: Date }) | undefined,
		commitFailure: 0,
		transactionCount: 0,
		readInput: undefined as (() => unknown[]) | undefined,
		internalClaim: undefined as unknown,
		beforeAttemptLock: undefined as (() => Promise<void>) | undefined,
		beforePrepare: undefined as (() => void) | undefined,
	};
	const prepare = vi.fn();
	const query = vi.fn(
		async (sql: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
			const statement = sql.join("?");
			if (statement.includes("AS review")) return state.readInput?.() ?? [];
			if (statement.includes('AS "unusedEventId"')) return [];
			if (statement.includes('AS "disabled"'))
				return ["RESERVED", "DISPATCH_QUEUED"].includes(job.status)
					? [{ ...structuredClone(job), ...job.quote, existing: null, disabled: false, now }]
					: [];
			if (statement.includes("INSERT INTO generation_attempt AS a")) {
				state.beforePrepare?.();
				if (
					values[0] !== job.id ||
					values[1] !== job.version ||
					values[2] !== job.status ||
					values[3] !== job.rowVersion
				)
					return [];
				job.status = "SUBMITTING";
				job.version++;
				prepare();
				Object.assign(attempt, {
					id: values[4],
					status: "SUBMISSION_UNCERTAIN",
					uncertainSubmission: true,
					submittedAt: values[8],
					nextReconcileAt: values[9],
					requestSnapshot: JSON.parse(values[10] as string),
				});
				if (values[17])
					state.owner = {
						phaseKey: values[14] as string,
						workflowId: values[15] as string,
						epoch: 1,
						leasedUntil: new Date(now.getTime() + Number(values[16])),
					};
				return [{ attemptRowVersion: state.attemptRowVersion, jobRowVersion: state.jobRowVersion }];
			}
			if (statement.includes('AS "canSend"')) {
				const liveOwner =
					state.owner && state.owner.leasedUntil > new Date() ? state.owner : undefined;
				return [
					{
						canSend:
							values[0] === attempt.id &&
							values[1] === job.id &&
							values[2] === state.attemptRowVersion &&
							values[3] === state.jobRowVersion &&
							values[4] === job.version &&
							values[5] === attempt.attemptNumber &&
							values[6] === attempt.provider &&
							values[7] === attempt.providerModelId &&
							(values[8] as Date).getTime() === attempt.submittedAt?.getTime() &&
							values[9] === attempt.requestSnapshot.requestFingerprint &&
							job.executionEngine === "legacy" &&
							job.status === "SUBMITTING" &&
							attempt.status === "SUBMISSION_UNCERTAIN" &&
							attempt.uncertainSubmission &&
							attempt.requestSnapshot.submissionPhase === "pre_send" &&
							!attempt.providerTaskId &&
							!attempt.completedAt &&
							!attempt.reconcileLeaseToken &&
							!attempt.reconcileLeasedUntil &&
							(values[10]
								? !!liveOwner &&
									liveOwner.phaseKey === values[11] &&
									liveOwner.workflowId === values[12] &&
									liveOwner.epoch === values[13]
								: !liveOwner),
					},
				];
			}
			if (statement.includes('FROM "generation_attempt"') && statement.includes("FOR UPDATE")) {
				await state.beforeAttemptLock?.();
				return [{ id: attempt.id }];
			}
			throw new Error(`Unexpected query: ${statement}`);
		},
	);
	const tx = {
		$queryRaw: query,
		$executeRaw: vi.fn(async (_sql: TemplateStringsArray, ..._values: unknown[]) => 1),
		generationJob: {},
		generationAttempt: {
			findUniqueOrThrow: vi.fn(async () => ({
				...attempt,
				job: { inputSnapshot: job.inputSnapshot },
			})),
			update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
				Object.assign(attempt, data);
				state.attemptRowVersion = "102";
				return attempt;
			}),
		},
	};
	const database = {
		$transaction: vi.fn(async (operation: (client: typeof tx) => Promise<unknown>) => {
			const index = ++state.transactionCount;
			const result = await operation(tx);
			if (index === 1) state.internalClaim = result;
			if (state.commitFailure === index) throw new Error("COMMIT_RESPONSE_LOST");
			return result;
		}),
	};
	const options = {
		workflowId: "workflow",
		enabledProviders: new Set(["kie"] as const),
		environment: {
			NODE_ENV: "test",
			MEDIA_GENERATION_ENABLED: "true",
			MEDIA_NANO_BANANA_2_LITE_ENABLED: "true",
		},
	};
	const store = createDatabaseDispatchStore(database as never, options);
	const submit = vi.fn(async (_input: Parameters<MediaProviderAdapter["submit"]>[0]) => ({
		outcome: "accepted" as const,
		providerTaskId: "task",
		status: "RUNNING" as const,
		idempotency: { providerSupported: false, replayed: false },
		reconciliation: {},
	}));
	const recordUncertainSubmission = vi.fn(async () => undefined);
	const dependencies = {
		store: {
			...store,
			recordSubmission: vi.fn(async () => ({ eventIds: [] })),
			recordUncertainSubmission,
		},
		getProvider: () => ({ submit }) as unknown as MediaProviderAdapter,
		isGenerationEnabled: () => true,
	};
	async function claim(): Promise<DispatchClaim> {
		const result = await store.claimDispatch({ jobId: job.id, version: 4 });
		if (!result || !("attemptId" in result)) throw new Error("Expected a prepared claim");
		return result;
	}
	return {
		job,
		attempt,
		state,
		prepare,
		tx,
		database,
		options,
		store,
		claim,
		submit,
		dependencies,
		recordUncertainSubmission,
	};
}

function minimaxReferenceFixture(seedream55 = false) {
	const f = fixture();
	const validUntil = new Date(now.getTime() + 60_000);
	const asset = {
		id: "asset_01J5ABCD1234EFGH5678JKLMNP",
		width: 8000 as number | null,
		height: 8000 as number | null,
		status: "READY",
		kind: "INPUT",
		mimeType: "image/png",
		byteSize: 230066n,
		storageEtag: "sealed-etag",
		storageVersionId: null,
		objectKey: "users/temporary-references/v1/owner/asset_01J5ABCD1234EFGH5678JKLMNP",
		checksum: "a".repeat(64),
		deletedAt: null,
		verificationEngine: "legacy",
		deleteAfter: validUntil,
		verificationValidUntil: validUntil,
		verificationProvider: "test",
		verificationRuleVersion: MEDIA_VERIFICATION_RULE_VERSION,
		verificationPolicyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
		verificationGeneration: 1,
		verificationAttemptCount: 1,
		verificationProviderTaskId: "verification-task",
		moderationResults: [
			{
				status: "APPROVED",
				verificationGeneration: 1,
				attemptNumber: 1,
				assetChecksum: "a".repeat(64),
				evidenceKind: "INPUT",
				provider: "test",
				providerTaskId: "verification-task",
				ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
				policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
				validUntil,
			},
		],
	};
	const h3Route = {
		...route,
		providerModelId: seedream55 ? "seedream/5-5-image-to-image" : "minimax-h3/image-edit",
		providerCostMicros: seedream55 ? 25_200 : 11_500,
	};
	Object.assign(f.job, {
		productKey: seedream55 ? "image-seedream-5-5" : "image-minimax-h3",
		catalogVersion: "2026-11-13.1",
		pricingVersion: "2026-11-13.1",
		inputSnapshot: {
			kind: "image-to-image",
			prompt: "A calm lake",
			skuKey: seedream55 ? "seedream-5-5-1-5k" : "minimax-h3-1k",
			aspectRatio: "auto",
			sourceAssetId: asset.id,
		},
		pricingSnapshot: {
			routeGraph: createRouteGraphSnapshot({
				productKey: seedream55 ? "image-seedream-5-5" : "image-minimax-h3",
				catalogVersion: "2026-11-13.1",
				pricingVersion: "2026-11-13.1",
				routes: [h3Route],
			}),
		},
		quote: { costMicros: seedream55 ? 25_200n : 11_500n, moderationDecision: "ALLOW" },
	});
	Object.assign(f.attempt, { providerModelId: h3Route.providerModelId });
	f.state.readInput = () => [
		{
			...asset,
			position: 0,
			quotedSourceAssetId: asset.id,
			quotedReferenceAssetId: null,
			assetChecksum: asset.checksum,
			now: new Date(),
			review: asset.moderationResults[0],
		},
	];
	const createSignedReadUrl = vi.fn(
		async (_input: { key: string }) => "https://private.test/input.png",
	);
	const inspectPrivateImageDimensions = vi.fn(async (_input: { key: string }) => ({
		width: 1200,
		height: 678,
	}));
	const store = createDatabaseDispatchStore(f.database as never, {
		...f.options,
		environment: {
			...f.options.environment,
			MEDIA_MINIMAX_H3_IMAGE_ENABLED: "true",
			MEDIA_SEEDREAM_5_5_IMAGE_ENABLED: "true",
			MEDIA_SAFETY_ADAPTER: "test",
			MEDIA_ALLOW_TEST_SAFETY_ADAPTER: "true",
		},
		createSignedReadUrl,
		inspectPrivateImageDimensions,
	});
	const fetch = vi.fn<typeof globalThis.fetch>(async () =>
		Response.json({ code: 200, data: { taskId: "h3-task" } }),
	);
	const recordRejectedSubmission = vi.fn(async () => undefined);
	return {
		...f,
		asset,
		store,
		fetch,
		createSignedReadUrl,
		inspectPrivateImageDimensions,
		recordRejectedSubmission,
		dependencies: {
			...f.dependencies,
			store: {
				...store,
				recordSubmission: f.dependencies.store.recordSubmission,
				recordUncertainSubmission: f.recordUncertainSubmission,
				recordRejectedSubmission,
			},
			getProvider: () => new KieProviderAdapter({ apiKey: "test", fetch }),
		},
	};
}

function referencePairFixture() {
	const f = minimaxReferenceFixture();
	// Sorts before the subject: lock order must not become provider order.
	const peer = structuredClone(f.asset);
	peer.id = "asset_01J5ABCD1234EFGH5678JKLMNA";
	peer.objectKey = f.asset.objectKey.replace(f.asset.id, peer.id);
	peer.storageEtag = "peer-etag";
	peer.mimeType = "image/webp";
	peer.byteSize = 97_102n;
	peer.width = 320;
	peer.height = 240;
	peer.checksum = "b".repeat(64);
	peer.moderationResults[0]!.assetChecksum = peer.checksum;
	peer.verificationProviderTaskId = "peer-task";
	peer.moderationResults[0]!.providerTaskId = peer.verificationProviderTaskId;
	const quote = {
		quotedSourceAssetId: f.asset.id,
		quotedReferenceAssetId: peer.id as string | null,
	};
	const snapshot = Object.assign(f.job.inputSnapshot, {
		sourceAssetId: f.asset.id,
		referenceAssetId: peer.id,
	});
	const bindings = [f.asset, peer].map((asset, position) => ({
		asset,
		position,
		assetChecksum: asset.checksum,
	}));
	f.state.readInput = () =>
		bindings.map(({ asset, position, assetChecksum }) => ({
			...asset,
			...quote,
			position,
			assetChecksum,
			now: new Date(),
			review: asset.moderationResults[0],
		}));
	f.createSignedReadUrl.mockImplementation(async ({ key }) =>
		key === f.asset.objectKey
			? "https://private.test/subject.png"
			: "https://private.test/peer.webp",
	);
	const send = () => dispatchGeneration({ jobId: f.job.id, version: 4 }, f.dependencies);
	return { ...f, peer, quote, snapshot, bindings, send };
}

describe("ordered reference pair dispatch", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(now);
	});
	afterEach(() => vi.useRealTimers());

	it("signs both approved inputs in user order, keeps URLs private and sends once", async () => {
		const f = referencePairFixture();
		await expect(f.send()).resolves.toMatchObject({ outcome: "SUBMITTED" });
		await expect(f.send()).resolves.toMatchObject({ outcome: "SKIPPED" });
		expect(f.fetch).toHaveBeenCalledOnce();
		expect(f.prepare).toHaveBeenCalledOnce();
		expect(f.createSignedReadUrl.mock.calls.map(([{ key }]) => key)).toEqual([
			f.asset.objectKey,
			f.peer.objectKey,
		]);
		expect(
			f.tx.$executeRaw.mock.calls
				.filter(([sql]) => sql.join("?").includes("unnest"))
				.map(([, keys]) => keys),
		).toEqual(
			Array(2).fill(["media-verification:" + f.peer.id, "media-verification:" + f.asset.id]),
		);
		const claim = f.state.internalClaim as DispatchClaim;
		expect(claim.input).toMatchObject({
			sourceAsset: {
				assetId: f.asset.id,
				mimeType: "image/png",
				byteSize: 230066,
				width: 8000,
				height: 8000,
			},
			referenceAsset: {
				assetId: f.peer.id,
				mimeType: "image/webp",
				byteSize: 97102,
				width: 320,
				height: 240,
			},
		});
		expect(claim.input).not.toHaveProperty("sourceAssetId");
		expect(claim.input).not.toHaveProperty("referenceAssetId");
		expect(JSON.parse(f.fetch.mock.calls[0]![1]!.body as string)).toMatchObject({
			model: "minimax-h3/image-edit",
			input: { image_urls: ["https://private.test/subject.png", "https://private.test/peer.webp"] },
		});
		expect(JSON.stringify(f.attempt.requestSnapshot)).not.toContain("private.test");
	});

	it.each([
		"missing",
		"extra",
		"wrong-position",
		"swapped",
		"quote-swapped",
		"quote-missing",
		"snapshot-missing",
		"checksum",
		"stale",
		"mime",
		"bytes",
		"pixels",
	])("blocks %s before signing either input or preparing an attempt", async (change) => {
		const f = referencePairFixture();
		if (change === "missing") f.bindings.pop();
		if (change === "extra") f.bindings.push({ ...f.bindings[1]!, position: 2 });
		if (change === "wrong-position") f.bindings[1]!.position = 0;
		if (change === "swapped") {
			f.bindings[0]!.asset = f.peer;
			f.bindings[1]!.asset = f.asset;
		}
		if (change === "quote-swapped") {
			f.quote.quotedSourceAssetId = f.peer.id;
			f.quote.quotedReferenceAssetId = f.asset.id;
		}
		if (change === "quote-missing") f.quote.quotedReferenceAssetId = null;
		if (change === "snapshot-missing") {
			Reflect.deleteProperty(f.snapshot, "referenceAssetId");
			f.bindings.pop();
		}
		if (change === "checksum") f.bindings[1]!.assetChecksum = f.asset.checksum;
		if (change === "stale") f.peer.verificationValidUntil = now;
		if (change === "mime") f.peer.mimeType = "image/svg+xml";
		if (change === "bytes") f.peer.byteSize = 20_000_001n;
		if (change === "pixels") f.asset.width = 8001;
		await expect(f.send()).rejects.toThrow();
		expect(f.createSignedReadUrl).not.toHaveBeenCalled();
		expect(f.prepare).not.toHaveBeenCalled();
		expect(f.fetch).not.toHaveBeenCalled();
	});

	it.each(["pending", "expired", "failed", "revoked", "deleted"])(
		"defers or stops a %s temporary peer before preparing a send",
		async (change) => {
			const f = referencePairFixture();
			if (change === "pending") f.peer.status = "VERIFYING";
			if (change === "expired") f.peer.deleteAfter = now;
			if (change === "failed") {
				f.asset.status = "VERIFYING";
				f.peer.status = "VERIFICATION_FAILED";
			}
			if (change === "revoked") f.peer.moderationResults[0]!.status = "BYPASSED";
			if (change === "deleted") Object.assign(f.peer, { deletedAt: now });
			await expect(f.send()).resolves.toMatchObject({ outcome: "SKIPPED" });
			const transitions = f.tx.$queryRaw.mock.calls.filter(([sql]) =>
				sql.join("?").includes('AS "unusedEventId"'),
			);
			if (change === "pending") expect(transitions).toHaveLength(0);
			else expect(transitions[0]).toContain(f.peer.id);
			expect(f.createSignedReadUrl).not.toHaveBeenCalled();
			expect(f.prepare).not.toHaveBeenCalled();
			expect(f.fetch).not.toHaveBeenCalled();
		},
	);

	it("inspects each missing H3 size outside transactions and rechecks both in one claim", async () => {
		const f = referencePairFixture();
		for (const asset of [f.asset, f.peer]) asset.width = asset.height = null;
		f.inspectPrivateImageDimensions.mockImplementation(async ({ key }) => {
			expect(f.state.transactionCount).toBe(1);
			expect(f.prepare).not.toHaveBeenCalled();
			return key === f.peer.objectKey ? { width: 640, height: 480 } : { width: 320, height: 240 };
		});
		const claim = await f.store.claimDispatch({ jobId: f.job.id, version: 4 });
		expect(f.inspectPrivateImageDimensions.mock.calls).toMatchObject([
			[{ key: f.asset.objectKey, expectedSha256: f.asset.checksum, ifMatch: f.asset.storageEtag }],
			[{ key: f.peer.objectKey, expectedSha256: f.peer.checksum, ifMatch: f.peer.storageEtag }],
		]);
		expect(claim).toMatchObject({
			input: {
				sourceAsset: { width: 320, height: 240 },
				referenceAsset: { width: 640, height: 480 },
			},
		});
		expect(f.prepare).toHaveBeenCalledOnce();
	});

	it("rejects replacing an already-sized subject during a peer inspection", async () => {
		const f = referencePairFixture();
		f.peer.width = f.peer.height = null;
		f.inspectPrivateImageDimensions.mockImplementation(async () => {
			f.asset.storageEtag = "replaced";
			return { width: 800, height: 600 };
		});
		await expect(f.send()).rejects.toThrow("IMAGE_INPUT_IDENTITY_MISMATCH");
		expect(f.createSignedReadUrl).not.toHaveBeenCalled();
		expect(f.prepare).not.toHaveBeenCalled();
	});

	it.each(["expired", "replaced", "revoked", "quote-changed"])(
		"withdraws a prepared permit if a peer is %s while awaiting the attempt lock",
		async (change) => {
			const f = referencePairFixture();
			f.state.beforeAttemptLock = async () => {
				if (change === "expired") f.peer.deleteAfter = now;
				if (change === "replaced") f.peer.storageEtag = "new";
				if (change === "revoked") f.peer.moderationResults[0]!.status = "REJECTED";
				if (change === "quote-changed") f.quote.quotedReferenceAssetId = f.asset.id;
			};
			await expect(f.send()).resolves.toMatchObject({ outcome: "SKIPPED" });
			await expect(f.send()).resolves.toMatchObject({ outcome: "SKIPPED" });
			expect(f.fetch).not.toHaveBeenCalled();
			expect(f.prepare).toHaveBeenCalledOnce();
			expect(f.attempt.uncertainSubmission).toBe(true);
		},
	);

	it("does not resend an ordered pair when the provider response is lost", async () => {
		const f = referencePairFixture();
		f.fetch.mockRejectedValueOnce(new Error("lost response"));
		await expect(f.send()).resolves.toMatchObject({ outcome: "RECONCILE" });
		await expect(f.send()).resolves.toMatchObject({ outcome: "SKIPPED" });
		expect(f.fetch).toHaveBeenCalledOnce();
		expect(f.recordUncertainSubmission).toHaveBeenCalledOnce();
	});
});

describe("MiniMax reference dispatch inspection", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(now);
	});
	afterEach(() => vi.useRealTimers());

	it.each([10_000_000n, 10_000_001n])(
		"checks Seedream reference bytes before an attempt: %s",
		async (byteSize) => {
			const f = minimaxReferenceFixture(true);
			f.asset.byteSize = byteSize;
			const result = dispatchGeneration({ jobId: "job", version: 4 }, f.dependencies);
			if (byteSize === 10_000_000n) {
				await expect(result).resolves.toMatchObject({ outcome: "SUBMITTED" });
				expect(f.fetch).toHaveBeenCalledOnce();
				expect(JSON.parse(f.fetch.mock.calls[0]![1]!.body as string)).toMatchObject({
					model: "seedream/5-5-image-to-image",
					input: { size: "1.5K", image_urls: ["https://private.test/input.png"] },
				});
			} else {
				await expect(result).rejects.toThrow("INPUT_TOO_LARGE");
				expect(f.prepare).not.toHaveBeenCalled();
				expect(f.createSignedReadUrl).not.toHaveBeenCalled();
				expect(f.fetch).not.toHaveBeenCalled();
				expect(f.attempt.uncertainSubmission).toBe(false);
			}
		},
	);
	it("rejects an unsupported Seedream reference MIME before signing or provider work", async () => {
		const f = minimaxReferenceFixture(true);
		f.asset.mimeType = "image/svg+xml";
		await expect(dispatchGeneration({ jobId: "job", version: 4 }, f.dependencies)).rejects.toThrow(
			"IMAGE_INPUT_TYPE_UNSUPPORTED",
		);
		expect(f.prepare).not.toHaveBeenCalled();
		expect(f.createSignedReadUrl).not.toHaveBeenCalled();
		expect(f.fetch).not.toHaveBeenCalled();
	});

	it("resolves dimensions from the checksum-bound inspected asset", async () => {
		const f = minimaxReferenceFixture();
		const claim = await f.store.claimDispatch({ jobId: "job", version: 4 });
		expect(claim).toMatchObject({
			input: {
				sourceAsset: {
					assetId: f.asset.id,
					transferUrl: "https://private.test/input.png",
					width: 8000,
					height: 8000,
				},
			},
		});
	});

	it.each([8001])(
		"records %s height as a definite rejection without provider work",
		async (height) => {
			const f = minimaxReferenceFixture();
			f.asset.height = height;
			await expect(
				dispatchGeneration({ jobId: "job", version: 4 }, f.dependencies),
			).resolves.toEqual({ outcome: "REJECTED" });
			expect(f.recordRejectedSubmission).toHaveBeenCalledWith(
				f.attempt.id,
				{
					code: "UNSUPPORTED_INPUT",
					message: expect.any(String),
					retryable: false,
				},
				{ workflowId: "workflow", phaseKey: f.state.owner?.phaseKey, epoch: 1 },
			);
			expect(f.fetch).not.toHaveBeenCalled();
			expect(f.recordUncertainSubmission).not.toHaveBeenCalled();
		},
	);

	it("inspects approved references with missing dimensions before any attempt, then submits once", async () => {
		const f = minimaxReferenceFixture();
		f.asset.width = null;
		f.asset.height = null;
		f.inspectPrivateImageDimensions.mockImplementation(async () => {
			expect(f.prepare).not.toHaveBeenCalled();
			expect(f.job.status).toBe("DISPATCH_QUEUED");
			expect(f.state.transactionCount).toBe(1);
			return { width: 1200, height: 678 };
		});
		await expect(
			dispatchGeneration({ jobId: "job", version: 4 }, f.dependencies),
		).resolves.toMatchObject({ outcome: "SUBMITTED" });
		expect(f.inspectPrivateImageDimensions).toHaveBeenCalledExactlyOnceWith({
			bucket: "media",
			key: f.asset.objectKey,
			contentType: "image/png",
			contentLength: 230066,
			ifMatch: "sealed-etag",
			expectedSha256: f.asset.checksum,
			maximumBytes: 20_000_000,
		});
		expect(f.prepare).toHaveBeenCalledOnce();
		expect(f.fetch).toHaveBeenCalledOnce();
	});

	it.each(["checksum", "expired", "pending", "read-failed"])(
		"does not submit after inspection becomes %s",
		async (change) => {
			const f = minimaxReferenceFixture();
			f.asset.width = null;
			f.asset.height = null;
			f.inspectPrivateImageDimensions.mockImplementation(async () => {
				if (change === "checksum") f.asset.checksum = "b".repeat(64);
				if (change === "expired") f.asset.verificationValidUntil = new Date(now.getTime() - 1);
				if (change === "pending") f.asset.status = "VERIFYING";
				if (change === "read-failed") throw new Error("storage read failed");
				return { width: 1200, height: 678 };
			});
			const result = dispatchGeneration({ jobId: "job", version: 4 }, f.dependencies);
			if (change === "pending") await expect(result).resolves.toEqual({ outcome: "SKIPPED" });
			else await expect(result).rejects.toThrow();
			expect(f.prepare).not.toHaveBeenCalled();
			expect(f.fetch).not.toHaveBeenCalled();
			expect(f.attempt.uncertainSubmission).toBe(false);
		},
	);

	it("keeps the 64 MP guard after reading previously missing dimensions", async () => {
		const f = minimaxReferenceFixture();
		f.asset.width = null;
		f.asset.height = null;
		f.inspectPrivateImageDimensions.mockResolvedValue({ width: 8001, height: 8000 });
		await expect(dispatchGeneration({ jobId: "job", version: 4 }, f.dependencies)).resolves.toEqual(
			{ outcome: "REJECTED" },
		);
		expect(f.fetch).not.toHaveBeenCalled();
	});

	it("submits the inspected 64 MP boundary once", async () => {
		const f = minimaxReferenceFixture();
		await expect(
			dispatchGeneration({ jobId: "job", version: 4 }, f.dependencies),
		).resolves.toMatchObject({ outcome: "SUBMITTED" });
		expect(f.fetch).toHaveBeenCalledOnce();
		expect(f.recordRejectedSubmission).not.toHaveBeenCalled();
		expect(f.recordUncertainSubmission).not.toHaveBeenCalled();
	});

	it("leaves a pending temporary inspection waiting before creating an attempt", async () => {
		const f = minimaxReferenceFixture();
		f.asset.status = "VERIFYING";
		f.asset.width = null;
		f.asset.height = null;
		await expect(dispatchGeneration({ jobId: "job", version: 4 }, f.dependencies)).resolves.toEqual(
			{ outcome: "SKIPPED" },
		);
		expect(f.prepare).not.toHaveBeenCalled();
		expect(f.createSignedReadUrl).not.toHaveBeenCalled();
		expect(f.fetch).not.toHaveBeenCalled();
		expect(f.recordRejectedSubmission).not.toHaveBeenCalled();
	});
});

describe("same-request committed dispatch preparation", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(now);
	});
	afterEach(() => vi.useRealTimers());

	it("sends immutable provider input after one preparation write and a locked narrow check", async () => {
		const f = fixture();
		await expect(
			dispatchGeneration({ jobId: "job", version: 4 }, f.dependencies),
		).resolves.toMatchObject({ outcome: "SUBMITTED" });
		expect(f.submit).toHaveBeenCalledOnce();
		const sent = (f.submit.mock.calls as unknown as Array<[{ input: object }]>)[0]![0];
		expect(Object.isFrozen(sent.input)).toBe(true);
		expect(f.tx.generationAttempt.findUniqueOrThrow).not.toHaveBeenCalled();
		expect(f.tx.generationAttempt.update).not.toHaveBeenCalled();
		const statements = f.tx.$queryRaw.mock.calls.map(([sql]) => sql.join("?"));
		expect(
			statements.filter(
				(sql) =>
					sql.includes("INSERT INTO generation_attempt AS a") &&
					sql.includes("UPDATE generation_job") &&
					sql.includes("INSERT INTO media_workflow_phase_owner"),
			),
		).toHaveLength(1);
		const check = statements.findIndex((sql) => sql.includes('AS "canSend"'));
		expect(statements[check - 1]).toContain("FOR UPDATE");
		expect(statements[check]).toContain("attempt.xmin::text");
		expect(statements[check]).toContain("job.xmin::text");
		expect(f.database.$transaction).toHaveBeenLastCalledWith(expect.any(Function), {
			isolationLevel: "ReadCommitted",
			maxWait: 5_000,
			timeout: 20_000,
		});
	});

	it("never registers or sends after a lost claim commit response, including replay", async () => {
		const f = fixture();
		f.state.commitFailure = 1;
		await expect(dispatchGeneration({ jobId: "job", version: 4 }, f.dependencies)).rejects.toThrow(
			"COMMIT_RESPONSE_LOST",
		);
		const leaked = f.state.internalClaim as DispatchClaim;
		await expect(f.store.consumeSubmissionPermit(leaked)).resolves.toBe(false);
		await expect(dispatchGeneration({ jobId: "job", version: 4 }, f.dependencies)).resolves.toEqual(
			{ outcome: "SKIPPED" },
		);
		expect(f.submit).not.toHaveBeenCalled();
		expect(f.attempt.uncertainSubmission).toBe(true);
	});

	it("consumes the proof even when the final check commit response is lost", async () => {
		const f = fixture();
		const claim = await f.claim();
		f.state.commitFailure = 2;
		await expect(f.store.consumeSubmissionPermit(claim)).rejects.toThrow("COMMIT_RESPONSE_LOST");
		await expect(f.store.consumeSubmissionPermit(claim)).resolves.toBe(false);
		expect(f.submit).not.toHaveBeenCalled();
		expect(f.attempt.requestSnapshot.submissionPhase).toBe("pre_send");
	});

	it("does not call a provider when a final commit acknowledgement is unknown", async () => {
		const f = fixture();
		f.state.commitFailure = 2;
		await expect(
			dispatchGeneration({ jobId: "job", version: 4 }, f.dependencies),
		).resolves.toMatchObject({ outcome: "RECONCILE" });
		expect(f.submit).not.toHaveBeenCalled();
		expect(f.recordUncertainSubmission).toHaveBeenCalledOnce();
	});

	it("rejects copied and cross-store claims", async () => {
		const f = fixture();
		const claim = await f.claim();
		const copied = structuredClone(claim);
		await expect(f.store.consumeSubmissionPermit(copied)).resolves.toBe(false);
		const otherStore = createDatabaseDispatchStore(f.database as never, f.options);
		await expect(otherStore.consumeSubmissionPermit(claim)).resolves.toBe(false);
		expect(f.tx.generationAttempt.findUniqueOrThrow).not.toHaveBeenCalled();
		expect(f.tx.generationAttempt.update).not.toHaveBeenCalled();
		await expect(f.store.consumeSubmissionPermit(claim)).resolves.toBe(true);
		await expect(f.store.consumeSubmissionPermit(claim)).resolves.toBe(false);
	});

	it("consumes before waiting for the attempt lock and reads owner after that wait", async () => {
		const f = fixture();
		const claim = await f.claim();
		let release!: () => void;
		f.state.beforeAttemptLock = () =>
			new Promise<void>((resolve) => {
				release = resolve;
			});
		const first = f.store.consumeSubmissionPermit(claim);
		await expect(f.store.consumeSubmissionPermit(claim)).resolves.toBe(false);
		f.state.owner = {
			...owner,
			workflowId: "replacement",
			epoch: 2,
			leasedUntil: new Date(now.getTime() + 600_000),
		};
		release();
		await expect(first).resolves.toBe(false);
	});

	it("uses the persisted owner deadline without adding a shorter local proof timeout", async () => {
		const f = fixture();
		const claim = await f.claim();
		vi.setSystemTime(new Date(now.getTime() + 120_000));
		await expect(f.store.consumeSubmissionPermit(claim)).resolves.toBe(true);
		const expired = fixture();
		const old = await expired.claim();
		vi.setSystemTime(new Date(now.getTime() + 700_000));
		await expect(expired.store.consumeSubmissionPermit(old)).resolves.toBe(false);
	});

	it.each(["attempt", "job"] as const)(
		"rejects a same-timestamp raw %s mutation through its tuple version",
		async (subject) => {
			const f = fixture();
			const claim = await f.claim();
			if (subject === "attempt") f.state.attemptRowVersion = "102";
			else {
				f.state.jobRowVersion = "102";
				f.job.inputSnapshot.prompt = "A different instruction";
			}
			await expect(f.store.consumeSubmissionPermit(claim)).resolves.toBe(false);
			expect(f.attempt.submittedAt).toEqual(now);
			expect(f.tx.generationAttempt.update).not.toHaveBeenCalled();
		},
	);

	it("rejects an attempt ID without a proof without reading or rewriting the attempt", async () => {
		const f = fixture();
		const claim = await f.claim();
		await expect(
			// @ts-expect-error An attempt ID alone must never authorize dispatch.
			f.store.consumeSubmissionPermit(claim.attemptId),
		).resolves.toBe(false);
		expect(f.tx.generationAttempt.findUniqueOrThrow).not.toHaveBeenCalled();
		expect(f.tx.generationAttempt.update).not.toHaveBeenCalled();
		await expect(f.store.consumeSubmissionPermit(claim)).resolves.toBe(true);
	});

	it("rejects job snapshot changes during the original preparation before issuing a proof", async () => {
		const f = fixture();
		f.state.beforePrepare = () => {
			f.job.inputSnapshot.prompt = "changed while preparing";
			f.job.rowVersion = "102";
		};
		await expect(f.claim()).rejects.toThrow("GENERATION_SUBMISSION_PREPARATION_CHANGED");
		expect(f.submit).not.toHaveBeenCalled();
	});
});

describe("immutable dispatch claim capabilities", () => {
	function capability() {
		const claim: DispatchClaim = {
			phaseOwner: { ...owner },
			attemptId: "attempt",
			attemptNumber: 1,
			serviceClass: "STANDARD",
			provider: "kie",
			providerModelId: "nano-banana-2-lite",
			mediaKind: "image",
			queueKey: "kie:image",
			input: {
				kind: "image-to-image",
				prompt: "original",
				sourceAsset: { assetId: "asset", transferUrl: "https://private.example.test/source" },
			},
		};
		const prepared: GenerationSubmissionPreparation = {
			attemptId: claim.attemptId,
			attemptNumber: 1,
			jobId: "job",
			jobVersion: 5,
			provider: claim.provider,
			providerModelId: claim.providerModelId,
			requestFingerprint: "fingerprint",
			submittedAt: now.toISOString(),
			attemptRowVersion: "101",
			jobRowVersion: "101",
		};
		return { claim, prepared, proofs: createDispatchPreSendProofs() };
	}
	it("copies and freezes the actual returned route, owner and nested provider input", () => {
		const f = capability();
		const frozen = f.proofs.register(f.claim, f.prepared);
		f.claim.input.prompt = "changed original alias";
		expect(frozen.input.prompt).toBe("original");
		for (const mutate of [
			() => {
				frozen.providerModelId = "other";
			},
			() => {
				frozen.phaseOwner!.epoch = 2;
			},
			() => {
				frozen.input.prompt = "changed same object";
			},
			() => {
				if (frozen.input.kind === "image-to-image")
					frozen.input.sourceAsset.transferUrl = "https://other.example.test";
			},
		])
			expect(mutate).toThrow(TypeError);
		expect(f.proofs.consume(frozen)).toEqual(f.prepared);
		expect(f.proofs.consume(frozen)).toBeUndefined();
	});
	it.each(["attemptId", "attemptNumber", "provider", "providerModelId"] as const)(
		"discards a proof bound to another %s",
		(field) => {
			const { claim, prepared, proofs } = capability();
			const frozen = proofs.register(claim, {
				...prepared,
				[field]: field === "attemptNumber" ? 2 : "different",
			});
			expect(proofs.consume(frozen)).toBeUndefined();
		},
	);
	it.each([
		new Date(),
		new Map(),
		new Set(),
		new Uint8Array([1]),
		Object.create({ inherited: true }),
		Object.create(Array.prototype),
		Object.assign(new Array(3), { 0: 1, 2: 3 }),
	])("rejects mutable non-JSON input %j", (value) => {
		const f = capability();
		Object.assign(f.claim.input, { extra: value });
		expect(() => f.proofs.register(f.claim, f.prepared)).toThrow("INVALID_DISPATCH_CLAIM_SNAPSHOT");
	});
	it("rejects an accessor without invoking it", () => {
		const f = capability();
		const read = vi.fn(() => "changed");
		Object.defineProperty(f.claim.input, "extra", { enumerable: true, get: read });
		expect(() => f.proofs.register(f.claim, f.prepared)).toThrow("INVALID_DISPATCH_CLAIM_SNAPSHOT");
		expect(read).not.toHaveBeenCalled();
	});
});
