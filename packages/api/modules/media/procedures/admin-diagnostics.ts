import { getCatalogEntry, getCatalogImageSpecCell } from "@repo/ai";
import {
	EZPIC_PRODUCT_KEYS,
	IMAGE_ASPECT_RATIOS,
	imageSkuKeySchema,
	disabledEzPicProductKeysFromEnvironment,
} from "@repo/config";
import { GUEST_TRIAL_PRODUCT_KEYS } from "@repo/config/guest-trial";
import { getGuestRiskBudgetMicros } from "@repo/config/server";
import { ACTIVE_VIDEO_MODELS } from "@repo/config/video-models";
import { readVideoV1Config } from "@repo/config/video-v1";
import {
	type AdminSafeImageProductDefinition,
	getAdminGrowthOperations,
	getAdminMediaDiagnostics,
	getAdminMediaHealth,
	getAdminMediaTotals,
	getAdminGuestDiagnostics,
	listAdminUncertainGenerationAttempts,
} from "@repo/database";
import { db } from "@repo/database/client";
import { z } from "zod";

import { adminProcedure } from "../../../orpc/procedures";
import { loadGuestCapability } from "../lib/guest-capability";

function createAdminSafeImageProductDefinitions(): readonly AdminSafeImageProductDefinition[] {
	return EZPIC_PRODUCT_KEYS.map((productKey) => {
		const entry = getCatalogEntry(productKey);
		if (!entry.imageSpecMatrix) {
			throw new Error(`Missing image specification matrix for ${productKey}`);
		}
		return {
			productKey,
			publicName: entry.label,
			skuCells: entry.imageSpecMatrix.cells.map(({ skuKey, aspectRatios }) => ({
				skuKey,
				aspectRatios: [...aspectRatios],
			})),
		};
	});
}

const ADMIN_SAFE_IMAGE_PRODUCTS = createAdminSafeImageProductDefinitions();

const attemptStatusSchema = z.enum([
	"CREATED",
	"SUBMISSION_UNCERTAIN",
	"SUBMITTED",
	"RUNNING",
	"NEEDS_RECONCILIATION",
	"SUCCEEDED",
	"FAILED",
	"CANCELED",
]);

const jobStatusSchema = z.enum([
	"RESERVED",
	"DISPATCH_QUEUED",
	"SUBMITTING",
	"PROVIDER_PENDING",
	"PROVIDER_RUNNING",
	"NEEDS_RECONCILIATION",
	"FINALIZING",
	"SUCCEEDED",
	"FAILED",
	"CANCELED",
]);

const operationsProductKeySchema = z.enum(EZPIC_PRODUCT_KEYS);
const videoKeySchema = z.enum(ACTIVE_VIDEO_MODELS.map((model) => model.productKey));
const operationsSkuKeySchema = imageSkuKeySchema;
const operationsFilterSchema = z
	.object({
		productKey: operationsProductKeySchema.optional(),
		skuKey: operationsSkuKeySchema.optional(),
		status: jobStatusSchema.optional(),
		from: z.string().datetime().optional(),
		to: z.string().datetime().optional(),
	})
	.strict()
	.superRefine((input, context) => {
		if (
			input.productKey &&
			input.skuKey &&
			!getCatalogImageSpecCell(getCatalogEntry(input.productKey), input.skuKey)
		) {
			context.addIssue({
				code: "custom",
				path: ["skuKey"],
				message: "skuKey is not valid for productKey",
			});
		}
		const to = input.to ? new Date(input.to) : new Date();
		const from = input.from ? new Date(input.from) : new Date(to.getTime() - 30 * 24 * 60 * 60_000);
		if (from >= to) {
			context.addIssue({ code: "custom", path: ["to"], message: "to must be after from" });
		}
		if (to.getTime() - from.getTime() > 366 * 24 * 60 * 60 * 1_000) {
			context.addIssue({
				code: "custom",
				path: ["from"],
				message: "operations range cannot exceed 366 days",
			});
		}
	});

const operationsOutputSchema = z.object({
	summary: z.object({
		jobs: z.number().int().nonnegative(),
		succeeded: z.number().int().nonnegative(),
		failed: z.number().int().nonnegative(),
		successRate: z.number().min(0).max(1).nullable(),
		latencyMs: z.object({
			p50: z.number().int().nonnegative().nullable(),
			p95: z.number().int().nonnegative().nullable(),
		}),
		moderationRejectionRate: z.number().min(0).max(1).nullable(),
		repeatEditRate: z.number().min(0).max(1).nullable(),
	}),
	credits: z.object({
		reserved: z.string().regex(/^\d+$/),
		charged: z.string().regex(/^\d+$/),
		released: z.string().regex(/^\d+$/),
	}),
	failureCodes: z.array(
		z.object({
			code: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/),
			count: z.number().int().nonnegative(),
		}),
	),
	skuBreakdown: z.array(
		z.object({
			productKey: operationsProductKeySchema,
			skuKey: operationsSkuKeySchema.nullable(),
			status: jobStatusSchema,
			jobs: z.number().int().nonnegative(),
		}),
	),
	controls: z.object({
		generationEnabled: z.boolean(),
		products: z.array(
			z.object({
				productKey: operationsProductKeySchema,
				publicName: z.string().min(1).max(128),
				enabled: z.boolean(),
			}),
		),
	}),
});

const aggregateCountSchema = z.number().int().nonnegative();
const aggregateMicrosSchema = z.string().regex(/^\d+$/);
const guestDiagnosticsSchema = z.object({
	admission: z.object({
		accepted: aggregateCountSchema,
		deniedByReason: z.array(
			z.object({
				reason: z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/),
				count: aggregateCountSchema,
			}),
		),
	}),
	queue: z.object({
		depth: aggregateCountSchema,
		oldestAgeSeconds: aggregateCountSchema,
		waitMs: z.object({
			p50: aggregateCountSchema.nullable(),
			p95: aggregateCountSchema.nullable(),
			sampleCount: aggregateCountSchema,
			invalidSampleCount: aggregateCountSchema,
		}),
		expiredBeforeDispatch: aggregateCountSchema,
	}),
	risk: z.object({
		utilizationPercent: z.number().min(0).nullable(),
		state: z.enum(["OK", "WARN", "SLOW", "CLOSED", "EXHAUSTED", "UNLIMITED"]),
	}),
	sponsorCredits: z.object({
		granted: aggregateMicrosSchema,
		reserved: aggregateMicrosSchema,
		settled: aggregateMicrosSchema,
		released: aggregateMicrosSchema,
	}),
	attempts: z.object({
		accepted: aggregateCountSchema,
		rejected: aggregateCountSchema,
		uncertain: aggregateCountSchema,
		uncertainOlderThanTenMinutes: aggregateCountSchema,
		billingEvidencePresent: aggregateCountSchema,
		billingEvidenceMissing: aggregateCountSchema,
		billingMismatch: aggregateCountSchema,
	}),
	moderation: z.object({
		approved: aggregateCountSchema,
		rejected: aggregateCountSchema,
		errors: aggregateCountSchema,
		errorRate: z.number().min(0).max(1).nullable(),
	}),
	watermark: z.object({ succeeded: aggregateCountSchema, failed: aggregateCountSchema }),
	resultAccess: z.object({
		ready: aggregateCountSchema,
		grantsCompleted: aggregateCountSchema,
		expiredGrants: aggregateCountSchema,
	}),
	cleanup: z.object({
		expiredAssets: aggregateCountSchema,
		overdueAssets: aggregateCountSchema,
		deadLetterEvents: aggregateCountSchema,
		oldestOverdueSeconds: aggregateCountSchema,
	}),
	controls: z.object({
		environmentEnabled: z.boolean(),
		runtimeEnabled: z.boolean(),
		admissionOpen: z.boolean(),
		unavailableReason: z
			.string()
			.regex(/^[A-Z][A-Z0-9_]{0,127}$/)
			.nullable(),
		automaticClosureReasons: z.array(z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/)),
	}),
});

const safeOperationalCodeSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/);
const safeEntityTypeSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,127}$/);
const paymentEventDiagnosticSchema = z.object({
	id: z.string().min(1),
	status: z.enum(["FAILED", "DEAD_LETTER", "IGNORED"]),
	attemptCount: aggregateCountSchema,
	lastTriggerAttempt: aggregateCountSchema.nullable(),
	lastAttemptAt: z.string().datetime().nullable(),
	lastErrorClass: safeOperationalCodeSchema.nullable(),
});
const paymentEventBucketSchema = z.object({
	count: aggregateCountSchema,
	items: z.array(paymentEventDiagnosticSchema),
});
const adminMediaDiagnosticsOutputSchema = z.object({
	generatedAt: z.string().datetime(),
	queue: z.object({
		depth: aggregateCountSchema,
		oldestAgeSeconds: aggregateCountSchema,
		stalledJobs: aggregateCountSchema,
		needsReconciliation: aggregateCountSchema,
	}),
	outbox: z.object({
		pending: aggregateCountSchema,
		deadLetter: aggregateCountSchema,
		oldestAgeSeconds: aggregateCountSchema,
	}),
	generation: z.object({
		succeeded: aggregateCountSchema,
		failed: aggregateCountSchema,
		running: aggregateCountSchema,
	}),
	storage: z.object({
		readyAssets: aggregateCountSchema,
		readyBytes: aggregateMicrosSchema,
		reservedBytes: aggregateMicrosSchema,
	}),
	credits: z.object({
		spendable: aggregateMicrosSchema,
		reserved: aggregateMicrosSchema,
		debt: aggregateMicrosSchema,
		settled: aggregateMicrosSchema,
	}),
	events: z.object({
		generationFailed: aggregateCountSchema,
		payment: z.object({
			failed: paymentEventBucketSchema,
			deadLetter: paymentEventBucketSchema,
			ignored: paymentEventBucketSchema,
		}),
	}),
	stripeReconciliation: z.object({
		checkpoint: z
			.object({
				id: z.string().min(1),
				status: safeOperationalCodeSchema,
				stage: safeOperationalCodeSchema,
				pages: aggregateCountSchema,
				failures: aggregateCountSchema,
				cutoff: z.string().datetime().nullable(),
				lastAttempt: z.string().datetime().nullable(),
				lastCompleted: z.string().datetime().nullable(),
				lastError: safeOperationalCodeSchema.nullable(),
				hasCursor: z.boolean(),
				leaseActive: z.boolean(),
			})
			.nullable(),
		issues: z.object({
			openCount: aggregateCountSchema,
			items: z.array(
				z.object({
					id: z.string().min(1),
					code: safeOperationalCodeSchema,
					entityType: safeEntityTypeSchema,
					stage: safeOperationalCodeSchema,
					occurrences: aggregateCountSchema,
					firstSeenAt: z.string().datetime(),
					lastSeenAt: z.string().datetime(),
				}),
			),
		}),
		historicalRefunds: z.object({
			needsReviewCount: aggregateCountSchema,
			missingLifecycleCount: aggregateCountSchema,
			items: z.array(
				z.object({
					refundId: z.string().min(1).nullable(),
					reason: z.enum([
						"MISSING_LIFECYCLE",
						"NON_SUCCEEDED_LIFECYCLE",
						"FINALIZATION_MISSING",
						"CREDIT_TOTAL_MISMATCH",
					]),
					lifecycleStatus: safeOperationalCodeSchema.nullable(),
					ledgerEntryCount: aggregateCountSchema,
					ledgerCredits: aggregateMicrosSchema,
					finalizedCredits: aggregateMicrosSchema.nullable(),
					creditsFinalizedAt: z.string().datetime().nullable(),
					firstLedgerAt: z.string().datetime(),
					lastLedgerAt: z.string().datetime(),
				}),
			),
		}),
	}),
	overrides: z.array(
		z
			.object({
				id: z.string().min(1),
				scope: z.enum(["GENERATION", "GUEST", "PRODUCT", "VIDEO", "VIDEO_ACCESS", "VIDEO_MODEL"]),
				productKey: operationsProductKeySchema.or(videoKeySchema).nullable(),
				version: z.number().int().positive(),
				enabled: z.boolean(),
				createdAt: z.string().datetime(),
			})
			.superRefine((override, context) => {
				const valid =
					override.scope === "VIDEO_MODEL"
						? videoKeySchema.safeParse(override.productKey).success
						: override.scope === "PRODUCT"
							? operationsProductKeySchema.safeParse(override.productKey).success
							: override.productKey === null;
				if (!valid) {
					context.addIssue({
						code: "custom",
						path: ["productKey"],
						message: "Product does not match the override scope",
					});
				}
			}),
	),
	guest: guestDiagnosticsSchema,
});

const uncertainAttemptDiagnosticSchema = z.object({
	ids: z.object({
		attemptId: z.string(),
		jobId: z.string(),
		reservationId: z.string().nullable(),
	}),
	selection: z
		.object({
			productKey: operationsProductKeySchema,
			skuKey: operationsSkuKeySchema,
			aspectRatio: z.enum(IMAGE_ASPECT_RATIOS),
		})
		.nullable(),
	status: z.object({ attempt: attemptStatusSchema, job: jobStatusSchema }),
	timestamps: z.object({
		createdAt: z.string().datetime(),
		updatedAt: z.string().datetime(),
		submittedAt: z.string().datetime().nullable(),
		completedAt: z.string().datetime().nullable(),
		lastProviderEventAt: z.string().datetime().nullable(),
		nextReconcileAt: z.string().datetime().nullable(),
	}),
	retryCount: z.number().int().nonnegative(),
	reservationStatus: z.enum(["ACTIVE", "SETTLED", "RELEASED"]).nullable(),
	reasonCode: z.enum([
		"SUBMISSION_UNCERTAIN",
		"SUBMISSION_UNCERTAIN_NEEDS_RECONCILIATION",
		"TERMINAL_SUCCESS_WITHOUT_MEDIA",
		"PROVIDER_RECOVERY_UNAVAILABLE",
		"PROVIDER_ADAPTER_UNAVAILABLE",
		"PROVIDER_CANCELLATION_UNCONFIRMED",
		"PROVIDER_CANCELLATION_UNSUPPORTED",
		"QUOTED_ROUTE_UNAVAILABLE",
		"LEGACY_QUOTE_ROUTE_UNAVAILABLE",
	]),
});

export const adminMediaDiagnostics = adminProcedure
	.route({ method: "GET", path: "/admin/media/diagnostics", tags: ["Admin", "Media"] })
	.output(adminMediaDiagnosticsOutputSchema)
	.handler(async () => {
		const diagnostics = await getAdminMediaDiagnostics(db, guestDiagnosticOptions());
		return adminMediaDiagnosticsOutputSchema.parse({
			...diagnostics,
			guest: await withEffectiveGuestAvailability(diagnostics.guest),
		});
	});

function guestDiagnosticOptions() {
	return {
		guestEnvironmentEnabled: process.env.GUEST_MEDIA_ENABLED === "true",
		guestPromotionPeriod: process.env.GUEST_PROMOTION_PERIOD ?? "",
		guestRiskBudgetMicros: getGuestRiskBudgetMicros(process.env),
	};
}

async function withEffectiveGuestAvailability(
	guest: Awaited<ReturnType<typeof getAdminGuestDiagnostics>>,
) {
	const { config, snapshot } = await loadGuestCapability();
	const available =
		snapshot.enabled &&
		GUEST_TRIAL_PRODUCT_KEYS.includes(config.productKey) &&
		!snapshot.disabledProducts.includes(config.productKey);
	return {
		...guest,
		controls: {
			...guest.controls,
			admissionOpen: guest.controls.admissionOpen && available,
			unavailableReason: available ? null : (snapshot.reason ?? "GUEST_PRODUCTS_UNAVAILABLE"),
		},
	};
}

const mediaHealthOutputSchema = adminMediaDiagnosticsOutputSchema
	.pick({
		generatedAt: true,
		queue: true,
		outbox: true,
		events: true,
		overrides: true,
	})
	.extend({
		switchLimits: z.object({
			generation: z.boolean(),
			video: z.boolean(),
			customers: z.boolean(),
			disabledImages: z.array(operationsProductKeySchema),
		}),
	});

export const adminMediaHealth = adminProcedure
	.route({
		method: "GET",
		path: "/admin/media/health",
		tags: ["Admin", "Media"],
		summary: "Read media queue and event health",
	})
	.output(mediaHealthOutputSchema)
	.handler(async () => {
		const video = readVideoV1Config(process.env);
		const disabledImages = disabledEzPicProductKeysFromEnvironment(process.env);
		return mediaHealthOutputSchema.parse({
			...(await getAdminMediaHealth(db)),
			switchLimits: {
				generation: process.env.MEDIA_GENERATION_ENABLED === "true",
				video: video.enabled && video.access !== null,
				customers: video.access === "authenticated",
				disabledImages: [...disabledImages],
			},
		});
	});

export const adminMediaTotals = adminProcedure
	.route({
		method: "GET",
		path: "/admin/media/totals",
		tags: ["Admin", "Media"],
		summary: "Read media storage and credit totals",
	})
	.output(
		adminMediaDiagnosticsOutputSchema.pick({ generatedAt: true, storage: true, credits: true }),
	)
	.handler(() => getAdminMediaTotals(db));

export const adminGuestDiagnostics = adminProcedure
	.route({
		method: "GET",
		path: "/admin/media/guest-diagnostics",
		tags: ["Admin", "Media"],
		summary: "Read guest trial health and effective admission availability",
	})
	.output(z.object({ generatedAt: z.string().datetime(), guest: guestDiagnosticsSchema }))
	.handler(async () => {
		const now = new Date();
		const guest = await getAdminGuestDiagnostics(db, now, guestDiagnosticOptions());
		return { generatedAt: now.toISOString(), guest: await withEffectiveGuestAvailability(guest) };
	});

export const adminGrowthOperations = adminProcedure
	.route({
		method: "GET",
		path: "/admin/media/growth-operations",
		tags: ["Admin", "Media"],
		summary: "Read EzPic growth and generation operations aggregates",
		description:
			"Returns aggregate editing metrics, legal SKU breakdowns, and effective controls without Provider routes, costs, prompts, private media, URLs, or raw job identifiers.",
	})
	.input(operationsFilterSchema)
	.output(operationsOutputSchema)
	.handler(async ({ input }) => {
		const to = input.to ? new Date(input.to) : new Date();
		const from = input.from ? new Date(input.from) : new Date(to.getTime() - 30 * 24 * 60 * 60_000);
		return getAdminGrowthOperations(
			{
				...(input.productKey ? { productKey: input.productKey } : {}),
				...(input.skuKey ? { skuKey: input.skuKey } : {}),
				...(input.status ? { status: input.status } : {}),
				from,
				to,
				generationEnabled: process.env.MEDIA_GENERATION_ENABLED === "true",
			},
			db,
			ADMIN_SAFE_IMAGE_PRODUCTS,
		);
	});

export const listUncertainGenerationAttempts = adminProcedure
	.route({
		method: "GET",
		path: "/admin/media/attempts/uncertain",
		tags: ["Admin", "Media"],
		summary: "List uncertain generation attempts for recovery",
		description:
			"Returns only recovery metadata and validated public product selections; Provider routes, task IDs, costs, endpoints, and snapshots are excluded.",
	})
	.input(z.object({ limit: z.number().int().min(1).max(100).default(20) }))
	.output(z.object({ items: z.array(uncertainAttemptDiagnosticSchema) }))
	.handler(async ({ input }) => ({
		items: await listAdminUncertainGenerationAttempts(
			{ limit: input.limit },
			db,
			ADMIN_SAFE_IMAGE_PRODUCTS,
		),
	}));
