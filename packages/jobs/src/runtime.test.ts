import {
	createRouteGraphSnapshot,
	getCatalogEntry,
	MEDIA_VERIFICATION_POLICY_VERSION,
	MEDIA_VERIFICATION_RULE_VERSION,
	type CatalogRoute,
} from "@repo/ai";
import { describe, expect, it, vi } from "vitest";

import { deleteStorageObject } from "./handlers/cleanup-storage-object";
import {
	createDatabaseDispatchStore,
	createProviderRegistry,
	createReconciliationProviderRegistry,
	createProviderWebhookVerifierRegistry,
	createDatabaseStorageCleanupDependencies,
	resolveDatabaseDispatchRoute,
} from "./runtime";

const LEGACY_OPENROUTER_FAST_ROUTE = {
	provider: "openrouter",
	providerModelId: "sourceful/riverflow-v2.5-fast",
	providerCostMicros: 21_000,
	weight: 100,
} as const satisfies CatalogRoute;

const LEGACY_REPLICATE_FAST_ROUTE = {
	provider: "replicate",
	providerModelId: "black-forest-labs/flux-schnell",
	providerCostMicros: 3_000,
	weight: 80,
} as const satisfies CatalogRoute;

const LEGACY_FAL_FAST_ROUTE = {
	provider: "fal",
	providerModelId: "fal-ai/flux/schnell",
	providerCostMicros: 3_500,
	weight: 20,
} as const satisfies CatalogRoute;

const LEGACY_GEMINI_QUALITY_ROUTE = {
	provider: "gemini",
	providerModelId: "gemini-2.5-flash-image",
	providerCostMicros: 8_000,
	weight: 100,
} as const satisfies CatalogRoute;

const KIE_NANO_BANANA_2_LITE_ROUTE = {
	provider: "kie",
	providerModelId: "nano-banana-2-lite",
	providerCostMicros: 20_000,
	weight: 100,
} as const satisfies CatalogRoute;

const KIE_IMAGE_CATALOG_VERSION = "2026-09-07.2";

describe("provider runtime registration", () => {
	it("physically deletes expired guest objects after database read authorization is already closed", async () => {
		const assetAuthorizationLookup = vi.fn(() => {
			throw new Error("cleanup must not reopen guest read authorization");
		});
		const create = vi.fn(async () => ({ id: "cleanup-audit" }));
		const dependencies = createDatabaseStorageCleanupDependencies(
			{
				auditLog: { findFirst: vi.fn(async () => null) },
				mediaAsset: { findFirst: assetAuthorizationLookup },
				$transaction: async (operation: (tx: unknown) => Promise<unknown>) =>
					operation({
						$executeRaw: vi.fn(async () => 1),
						mediaAsset: {
							findUnique: vi.fn(async () => ({
								id: "guest-output",
								objectKey: "users/guest/assets/guest-output/watermarked.png",
								status: "DELETED",
								deletedAt: new Date(),
							})),
						},
						auditLog: { create },
						storageUsageReservation: { updateMany: vi.fn(async () => ({ count: 0 })) },
					}),
			} as never,
			{
				deleteObject: vi.fn(async () => undefined),
				abortMultipartUpload: vi.fn(async () => undefined),
				listMultipartUploads: vi.fn(async () => []),
			},
		);

		await deleteStorageObject(
			{
				assetId: "guest-output",
				objectKey: "users/guest/assets/guest-output/watermarked.png",
				cleanupObjectKeys: ["users/guest/staging/guest-output/clean.png"],
			},
			dependencies,
		);

		expect(assetAuthorizationLookup).not.toHaveBeenCalled();
		expect(create).toHaveBeenCalledWith({
			data: expect.objectContaining({
				action: "MEDIA_OBJECT_DELETE_COMPLETED",
				targetType: "MEDIA_STORAGE_OPERATION",
			}),
		});
	});

	it("fails production worker admission when an explicitly enabled provider lacks its credential", () => {
		expect(() =>
			createProviderRegistry({
				NODE_ENV: "production",
				MEDIA_ENABLED_PROVIDERS: "replicate,fal,kie,gemini",
				REPLICATE_API_TOKEN: "replicate-worker-secret",
				FAL_API_KEY: "fal-worker-secret",
				KIE_API_KEY: "kie-worker-secret",
			}),
		).toThrow("PROVIDER_WORKER_CREDENTIAL_MISSING:gemini");
	});

	it("keeps ordinary production admission strict while recovery omits unavailable adapters", () => {
		const environment = {
			NODE_ENV: "production",
			MEDIA_ENABLED_PROVIDERS: "replicate",
			MEDIA_RECOVERY_PROVIDERS: "replicate",
		};

		expect(() => createProviderRegistry(environment)).toThrow(
			"PROVIDER_WORKER_CREDENTIAL_MISSING:replicate",
		);
		expect([...createReconciliationProviderRegistry(environment).keys()]).toEqual([]);
	});

	it("builds the full configured production worker graph when all credentials exist", () => {
		const registry = createProviderRegistry({
			NODE_ENV: "production",
			MEDIA_ENABLED_PROVIDERS: "replicate,fal,kie,gemini",
			REPLICATE_API_TOKEN: "replicate-worker-secret",
			FAL_API_KEY: "fal-worker-secret",
			KIE_API_KEY: "kie-worker-secret",
			GEMINI_API_KEY: "gemini-worker-secret",
		});

		expect([...registry.keys()]).toEqual(["replicate", "fal", "kie", "gemini"]);
	});

	it("ignores enabled OpenRouter for submissions and registers it only for explicit recovery", () => {
		const environment = {
			NODE_ENV: "production",
			MEDIA_ENABLED_PROVIDERS: "kie,openrouter",
			MEDIA_RECOVERY_PROVIDERS: "openrouter",
			MEDIA_OPENROUTER_IMAGE_ROUTES_CERTIFIED: "true",
			KIE_API_KEY: "kie-worker-secret",
			OPENROUTER_API_KEY: "openrouter-worker-secret",
		};

		expect([...createProviderRegistry(environment).keys()]).toEqual(["kie"]);
		expect([...createReconciliationProviderRegistry(environment).keys()]).toEqual([
			"kie",
			"openrouter",
		]);
		expect([
			...createProviderRegistry(environment, { includeRecoveryProviders: true }).keys(),
		]).toEqual(["kie", "openrouter"]);
		expect(() =>
			createProviderRegistry(
				{
					NODE_ENV: "production",
					MEDIA_ENABLED_PROVIDERS: "kie",
					MEDIA_RECOVERY_PROVIDERS: "openrouter",
					KIE_API_KEY: "kie-worker-secret",
				},
				{ includeRecoveryProviders: true },
			),
		).toThrow("PROVIDER_WORKER_CREDENTIAL_MISSING:openrouter");
	});

	it("does not let enabled OpenRouter leak into a recovery-capable registry", () => {
		const environment = {
			NODE_ENV: "production",
			MEDIA_ENABLED_PROVIDERS: "openrouter",
			MEDIA_OPENROUTER_IMAGE_ROUTES_CERTIFIED: "true",
			OPENROUTER_API_KEY: "openrouter-worker-secret",
		};

		expect([...createProviderRegistry(environment).keys()]).toEqual([]);
		expect([
			...createProviderRegistry(environment, { includeRecoveryProviders: true }).keys(),
		]).toEqual([]);
		expect([...createReconciliationProviderRegistry(environment).keys()]).toEqual([]);
	});

	it("never resolves a legacy OpenRouter frozen route for submission", async () => {
		const environment: Record<string, string | undefined> = {
			MEDIA_GENERATION_ENABLED: "true",
			MEDIA_ENABLED_PROVIDERS: "openrouter",
			MEDIA_OPENROUTER_IMAGE_ROUTES_CERTIFIED: "true",
		};
		const openRouterDatabase = routeResolutionDatabase(
			frozenRouteJob("job_openrouter", [LEGACY_OPENROUTER_FAST_ROUTE]),
		);

		await expect(
			resolveDatabaseDispatchRoute("job_openrouter", {
				database: openRouterDatabase as never,
				environment,
			}),
		).resolves.toBeNull();
	});

	it.each([undefined, "", "2026-09-07.0"])(
		"dispatches a frozen Kie route without catalog certification: %s",
		async (versions) => {
			const environment: Record<string, string | undefined> = {
				MEDIA_GENERATION_ENABLED: "true",
				MEDIA_NANO_BANANA_2_LITE_ENABLED: "true",
				MEDIA_KIE_IMAGE_CERTIFIED_CATALOG_VERSIONS: versions,
			};
			const database = routeResolutionDatabase(
				frozenRouteJob("job_kie_nano", [KIE_NANO_BANANA_2_LITE_ROUTE], "image-nano-banana-2-lite"),
			);

			await expect(
				resolveDatabaseDispatchRoute("job_kie_nano", {
					database: database as never,
					environment,
					enabledProviders: new Set(["kie"]),
				}),
			).resolves.toMatchObject({
				provider: "kie",
				providerModelId: KIE_NANO_BANANA_2_LITE_ROUTE.providerModelId,
			});
		},
	);

	it("executes retired image routes only from immutable quote snapshots", async () => {
		expect(getCatalogEntry("image-fast").routes.map((route) => route.provider)).toEqual([
			"openrouter",
		]);
		expect(getCatalogEntry("image-quality").routes.map((route) => route.provider)).toEqual([
			"openrouter",
		]);

		for (const [productKey, route] of [
			["image-fast", LEGACY_REPLICATE_FAST_ROUTE],
			["image-fast", LEGACY_FAL_FAST_ROUTE],
			["image-quality", LEGACY_GEMINI_QUALITY_ROUTE],
		] as const) {
			await expect(
				resolveDatabaseDispatchRoute(`job_${route.provider}`, {
					database: routeResolutionDatabase(
						frozenRouteJob(`job_${route.provider}`, [route], productKey),
					) as never,
					environment: { MEDIA_GENERATION_ENABLED: "true" },
					enabledProviders: new Set([route.provider]),
				}),
			).resolves.toMatchObject({
				provider: route.provider,
				providerModelId: route.providerModelId,
			});
		}
	});

	it("never claims a legacy OpenRouter route for submission", async () => {
		const environment: Record<string, string | undefined> = {
			MEDIA_GENERATION_ENABLED: "true",
			MEDIA_ENABLED_PROVIDERS: "openrouter",
			MEDIA_OPENROUTER_IMAGE_ROUTES_CERTIFIED: "true",
			OPENROUTER_API_KEY: "openrouter-worker-secret",
		};
		const database = dispatchDatabase(
			frozenRouteJob("job_openrouter", [LEGACY_OPENROUTER_FAST_ROUTE]),
		);
		const store = createDatabaseDispatchStore(database as never, {
			environment,
			createSignedReadUrl: async () => "https://private.example.test/signed-input",
		});

		await expect(store.claimDispatch({ jobId: "job_openrouter", version: 1 })).resolves.toBeNull();
	});

	it("never reselects OpenRouter after a rejected provider submission", async () => {
		const environment: Record<string, string | undefined> = {
			MEDIA_GENERATION_ENABLED: "true",
			MEDIA_OPENROUTER_IMAGE_ROUTES_CERTIFIED: "true",
		};
		const database = retryDatabase(
			frozenRouteJob("job_retry", [LEGACY_REPLICATE_FAST_ROUTE, LEGACY_OPENROUTER_FAST_ROUTE]),
		);
		const store = createDatabaseDispatchStore(database as never, {
			environment,
			enabledProviders: new Set(["replicate", "openrouter"]),
		});

		await store.recordRejectedSubmission("attempt_false", retryableFailure());
		expect(database.transaction.generationAttempt.create).not.toHaveBeenCalled();
		expect(database.transaction.outboxEvent.upsert).toHaveBeenCalledWith({
			where: { dedupeKey: "generation-settle:job_retry" },
			create: expect.objectContaining({ eventType: "GENERATION_SETTLE" }),
			update: {},
		});
	});

	it("registers only configured providers that have local credentials", () => {
		const registry = createProviderRegistry({
			MEDIA_ENABLED_PROVIDERS: "replicate",
			REPLICATE_API_TOKEN: "replicate-worker-secret",
			FAL_API_KEY: "unconfigured-worker-secret",
		});

		expect(registry.get("replicate").provider).toBe("replicate");
		expect(() => registry.get("fal")).toThrow("not registered");
		expect([...registry.keys()]).toEqual(["replicate"]);
	});

	it("does not register a submit adapter in a worker process without the configured provider credential", () => {
		const registry = createProviderRegistry({ MEDIA_ENABLED_PROVIDERS: "replicate" });

		expect([...registry.keys()]).toEqual([]);
	});

	it("registers a disabled provider only in a recovery registry and only with worker credentials", () => {
		const environment = {
			MEDIA_ENABLED_PROVIDERS: "fal",
			MEDIA_RECOVERY_PROVIDERS: "replicate,fal",
			REPLICATE_API_TOKEN: "replicate-worker-secret",
			FAL_API_KEY: "fal-worker-secret",
		};

		expect([...createProviderRegistry(environment).keys()]).toEqual(["fal"]);
		expect([...createReconciliationProviderRegistry(environment).keys()]).toEqual([
			"replicate",
			"fal",
		]);
		expect([
			...createProviderRegistry(environment, { includeRecoveryProviders: true }).keys(),
		]).toEqual(["replicate", "fal"]);
	});

	it("creates a Replicate webhook verifier from a recovery secret without exposing a submit adapter", () => {
		const environment = {
			MEDIA_ENABLED_PROVIDERS: "",
			MEDIA_RECOVERY_PROVIDERS: "replicate",
			REPLICATE_WEBHOOK_SECRET: "whsec_dGVzdC1zZWNyZXQ=",
		};

		expect([
			...createProviderRegistry(environment, { includeRecoveryProviders: true }).keys(),
		]).toEqual([]);
		expect(createProviderWebhookVerifierRegistry(environment).get("replicate")).toBeDefined();
	});

	it("atomically requeues a late database kill-switch block without creating a provider attempt", async () => {
		const transaction = {
			$executeRaw: vi.fn(async () => 0),
			generationJob: {
				findFirst: vi.fn(async () => ({
					id: "job_1",
					version: 7,
					status: "DISPATCH_QUEUED",
					productKey: "image-nano-banana-2-lite",
					attempts: [],
					assets: [],
					quote: { costMicros: 20_000n, moderationDecision: "ALLOW" },
				})),
				updateMany: vi.fn(async () => ({ count: 1 })),
			},
			runtimeConfigOverride: { findFirst: vi.fn(async () => ({ id: "override_1" })) },
			outboxEvent: { upsert: vi.fn(async () => ({})) },
		};
		const store = createDatabaseDispatchStore(
			{
				$transaction: async (callback: (value: typeof transaction) => unknown) =>
					callback(transaction),
			} as never,
			{
				environment: { MEDIA_GENERATION_ENABLED: "true" },
				enabledProviders: new Set(["kie"]),
			},
		);

		await expect(store.claimDispatch({ jobId: "job_1", version: 7 })).rejects.toMatchObject({
			name: "DispatchAdmissionBlockedError",
			code: "MEDIA_GENERATION_DISABLED",
		});
		expect(transaction.generationJob.updateMany).toHaveBeenCalledWith(
			expect.objectContaining({
				where: expect.objectContaining({ id: "job_1", version: 7 }),
				data: { version: { increment: 1 } },
			}),
		);
		expect(transaction.outboxEvent.upsert).toHaveBeenCalledWith(
			expect.objectContaining({
				where: { dedupeKey: "generation-dispatch-kill-switch:job_1:8" },
				create: expect.objectContaining({ payload: { jobId: "job_1", version: 8 } }),
			}),
		);
	});

	it("blocks a queued GPT Image 2 job when its production launch switch is disabled", async () => {
		const transaction = {
			$executeRaw: vi.fn(async () => 0),
			generationJob: {
				findFirst: vi.fn(async () => ({
					id: "job_gpt_image_2",
					version: 4,
					status: "DISPATCH_QUEUED",
					productKey: "image-gpt-image-2",
					attempts: [],
					assets: [],
					quote: { costMicros: 50_000n, moderationDecision: "ALLOW" },
				})),
				updateMany: vi.fn(async () => ({ count: 1 })),
			},
			runtimeConfigOverride: { findFirst: vi.fn(async () => null) },
			outboxEvent: { upsert: vi.fn(async () => ({})) },
		};
		const store = createDatabaseDispatchStore(
			{
				$transaction: async (callback: (value: typeof transaction) => unknown) =>
					callback(transaction),
			} as never,
			{
				environment: {
					MEDIA_GENERATION_ENABLED: "true",
					MEDIA_GPT_IMAGE_2_ENABLED: "false",
				},
				enabledProviders: new Set(["kie"]),
			},
		);

		await expect(
			store.claimDispatch({ jobId: "job_gpt_image_2", version: 4 }),
		).rejects.toMatchObject({
			code: "MEDIA_GENERATION_DISABLED",
		});
		expect(transaction.generationJob.updateMany).toHaveBeenCalledOnce();
	});

	it("blocks a queued Nano Banana 2 Lite job when production omits its launch switch", async () => {
		const transaction = {
			$executeRaw: vi.fn(async () => 0),
			generationJob: {
				findFirst: vi.fn(async () => ({
					id: "job_nano_banana_2_lite",
					version: 5,
					status: "DISPATCH_QUEUED",
					productKey: "image-nano-banana-2-lite",
					attempts: [],
					assets: [],
					quote: { costMicros: 20_000n, moderationDecision: "ALLOW" },
				})),
				updateMany: vi.fn(async () => ({ count: 1 })),
			},
			runtimeConfigOverride: { findFirst: vi.fn(async () => null) },
			outboxEvent: { upsert: vi.fn(async () => ({})) },
		};
		const store = createDatabaseDispatchStore(
			{
				$transaction: async (callback: (value: typeof transaction) => unknown) =>
					callback(transaction),
			} as never,
			{
				environment: {
					NODE_ENV: "production",
					EZPIC_DEPLOYMENT_ENVIRONMENT: "production",
					MEDIA_GENERATION_ENABLED: "true",
				},
				enabledProviders: new Set(["kie"]),
			},
		);

		await expect(
			store.claimDispatch({ jobId: "job_nano_banana_2_lite", version: 5 }),
		).rejects.toMatchObject({
			code: "MEDIA_GENERATION_DISABLED",
		});
		expect(transaction.generationJob.updateMany).toHaveBeenCalledOnce();
	});
});

// Defaults model immutable pre-Kie snapshots; Kie coverage must opt into a current product key.
function frozenRouteJob(
	id: string,
	routes: readonly CatalogRoute[],
	productKey: "image-fast" | "image-quality" | "image-nano-banana-2-lite" = "image-fast",
) {
	const catalogVersion =
		productKey === "image-nano-banana-2-lite" ? KIE_IMAGE_CATALOG_VERSION : "2026-08-31";
	const pricingVersion = catalogVersion;
	return {
		id,
		ownerId: "user_1",
		version: 1,
		status: "DISPATCH_QUEUED",
		serviceClass: "STANDARD",
		productKey,
		catalogVersion,
		pricingVersion,
		inputSnapshot:
			productKey === "image-nano-banana-2-lite"
				? {
						kind: "image-to-image",
						prompt: "Keep the subject",
						sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
						skuKey: "nano-banana-2-lite-1k",
						aspectRatio: "auto",
					}
				: {
						kind: "image-to-image",
						prompt: "Keep the subject",
						sourceAssetId: "asset_01J5ABCD1234EFGH5678JKLMNP",
					},
		pricingSnapshot: {
			routeGraph: createRouteGraphSnapshot({
				productKey,
				catalogVersion,
				pricingVersion,
				routes,
			}),
		},
		quote: { costMicros: BigInt(Math.max(...routes.map((route) => route.providerCostMicros))) },
		attempts: [],
		assets: [],
		guestTrial: null,
		reservation: { id: `reservation_${id}`, amount: 100n, status: "ACTIVE" },
	};
}

function routeResolutionDatabase(job: ReturnType<typeof frozenRouteJob>) {
	const transaction = {
		generationJob: {
			findUnique: vi.fn(async () => ({ ...job, attempts: [] })),
			updateMany: vi.fn(async () => ({ count: 1 })),
		},
		generationAttempt: {
			create: vi.fn(async () => ({ id: "unavailable_attempt" })),
			updateMany: vi.fn(async () => ({ count: 1 })),
		},
		auditLog: { create: vi.fn(async () => ({})) },
	};
	return {
		generationJob: { findUnique: vi.fn(async () => ({ ...job, attempts: [] })) },
		runtimeConfigOverride: { findFirst: vi.fn(async () => null) },
		$transaction: async (callback: (tx: typeof transaction) => unknown) => callback(transaction),
	};
}

function dispatchDatabase(job: ReturnType<typeof frozenRouteJob>) {
	const verificationValidUntil = new Date(Date.now() + 60_000);
	const asset = {
		id: "asset_01J5ABCD1234EFGH5678JKLMNP",
		status: "READY",
		checksum: "input-checksum",
		kind: "IMAGE",
		objectKey: "users/user_1/assets/input.png",
		verificationValidUntil,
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
				assetChecksum: "input-checksum",
				evidenceKind: "IMAGE",
				provider: "test",
				providerTaskId: "verification-task",
				ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
				policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
				validUntil: verificationValidUntil,
			},
		],
	};
	const transaction = {
		$executeRaw: vi.fn(async () => 0),
		generationJob: {
			findFirst: vi.fn(async () => ({ ...job, attempts: [] })),
			findUnique: vi.fn(async () => ({ ...job, attempts: [] })),
			updateMany: vi.fn(async () => ({ count: 1 })),
		},
		generationAttempt: {
			create: vi.fn(async ({ data }: { data: { status?: string; attemptNumber: number } }) => ({
				id: data.status === "NEEDS_RECONCILIATION" ? "unavailable_attempt" : "claim_attempt",
				attemptNumber: data.attemptNumber,
			})),
			update: vi.fn(async () => ({})),
			updateMany: vi.fn(async () => ({ count: 1 })),
		},
		generationJobAsset: {
			findFirst: vi.fn(async () => ({
				jobId: job.id,
				assetId: asset.id,
				role: "INPUT",
				assetChecksum: asset.checksum,
				asset,
			})),
		},
		runtimeConfigOverride: { findFirst: vi.fn(async () => null) },
		outboxEvent: { upsert: vi.fn(async () => ({})) },
		auditLog: { create: vi.fn(async () => ({})) },
	};
	return {
		transaction,
		$transaction: async (callback: (tx: typeof transaction) => unknown) => callback(transaction),
	};
}

function retryDatabase(job: ReturnType<typeof frozenRouteJob>) {
	const attemptedRoute = {
		id: "attempt_replicate",
		jobId: job.id,
		attemptNumber: 1,
		provider: "replicate",
		providerModelId: LEGACY_REPLICATE_FAST_ROUTE.providerModelId,
		status: "SUBMITTING",
		errorSnapshot: {},
	};
	const transaction = {
		$queryRaw: vi.fn(async () => []),
		generationAttempt: {
			findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
				...attemptedRoute,
				id: where.id,
				job: { ...job, status: "SUBMITTING", attempts: [attemptedRoute] },
			})),
			update: vi.fn(async () => ({})),
			create: vi.fn(async () => ({})),
		},
		generationJob: { updateMany: vi.fn(async () => ({ count: 1 })) },
		outboxEvent: { upsert: vi.fn(async () => ({})) },
	};
	return {
		transaction,
		$transaction: async (callback: (tx: typeof transaction) => unknown) => callback(transaction),
	};
}

function retryableFailure() {
	return { code: "PROVIDER_TEMPORARY", message: "temporary rejection", retryable: true };
}
