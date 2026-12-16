import { randomBytes } from "node:crypto";

import { ORPCError } from "@orpc/server";
import { promptSchema } from "@repo/ai/media/catalog/schemas";
import {
	imageAspectRatioSchema,
	imageBackgroundSchema,
	imageOutputFormatSchema,
	imageSkuKeySchema,
	MOTION_LAYERS,
	imageGifFrameCountSchema,
	imageGifFrameDurationMsSchema,
	parseImageSelection,
} from "@repo/config";
import { GUEST_DRAFT_HANDOFFS, isGuestTrialModel } from "@repo/config/guest-trial";
import { getRequestSqlDatabase } from "@repo/database/client";
import {
	canRecoverGuestDraftClaim,
	finalizeGuestDraftFromReadyUploadTransaction,
} from "@repo/database/media-editor";
import { z } from "zod";

import { publicProcedure } from "../../../orpc/procedures";
import { issueDraftHandoff, readDraftSession } from "../guest-sign-in";
import { currentMediaAssetVerificationBoundary } from "../lib/asset-authorization";
import { createDraftClaimToken, hashDraftClaimToken } from "../lib/draft-security";
import { createFlowTiming } from "../lib/flow-timing";
import {
	assertGuestCapabilityVersion,
	assertGuestProductAvailable,
	resolveGuestCapability,
	requireGuestAbuseHmac,
} from "../lib/guest-capability";
import {
	guestUploadBinding,
	guestUploadPendingAfterStartTimeout,
	waitForGuestReview,
} from "../lib/guest-upload-preparation";

export const completeGuestDraftUpload = publicProcedure
	.use(async ({ next }) => {
		try {
			return await next();
		} catch (error) {
			if (!(error instanceof Error) || error instanceof ORPCError) throw error;
			const message = error.message;
			switch (message) {
				case "GUEST_UPLOAD_UNAVAILABLE":
					throw new ORPCError("GONE", { status: 410, message });
				case "FORBIDDEN_ORIGIN":
				case "GUEST_CAPABILITY_DISABLED":
					throw new ORPCError("FORBIDDEN", { message });
				case "GUEST_CAPABILITY_CHANGED":
				case "GUEST_PRODUCT_UNAVAILABLE":
					throw new ORPCError("BAD_REQUEST", { message });
				default:
					throw error;
			}
		}
	})
	.route({
		method: "POST",
		path: "/media/guest-drafts/upload-completions",
		tags: ["Media"],
		summary: "Complete and moderate a private guest draft upload",
		description: "Bind a reviewed upload to its guest or prepare protected account sign-in.",
	})
	.input(
		z
			.object({
				requestId: z.uuid(),
				accountOnly: z.literal(true).optional(),
				returnTo: z
					.string()
					.max(512)
					.regex(/^\/(?:blog\/)?[a-z0-9-]+(?:\?[a-z0-9-]+=[a-z0-9-]+(?:&[a-z0-9-]+=[a-z0-9-]+)*)?$/)
					.optional(),
				capabilityVersion: z.string().min(1).max(128),
				productKey: z.string().min(1).max(64),
				skuKey: imageSkuKeySchema,
				sha256: z.string().regex(/^[a-f0-9]{64}$/),
				prompt: promptSchema,
				aspectRatio: imageAspectRatioSchema.default("auto"),
				outputFormat: imageOutputFormatSchema.optional(),
				background: imageBackgroundSchema.optional(),
				frameCount: imageGifFrameCountSchema.optional(),
				frameDurationMs: imageGifFrameDurationMsSchema.optional(),
			})
			.strict(),
	)
	.output(
		z.discriminatedUnion("status", [
			z
				.object({
					status: z.literal("PENDING"),
					retryAfterMs: z.number().int().min(100).max(5_000),
				})
				.strict(),
			z
				.object({
					status: z.literal("FAILED"),
					moderationReason: z.literal("sexualContent").optional(),
					code: z.enum([
						"GUEST_UPLOAD_CONTENT_REJECTED",
						"GUEST_UPLOAD_REVIEW_REQUIRED",
						"GUEST_UPLOAD_SAFETY_UNAVAILABLE",
					]),
				})
				.strict(),
			z
				.object({
					status: z.literal("READY"),
					handoff: z.enum(GUEST_DRAFT_HANDOFFS),
				})
				.strict(),
		]),
	)
	.handler(async ({ context, input, signal }) => {
		context.responseHeaders?.set("Cache-Control", "no-store");
		const identity = guestUploadBinding(input, context.headers);
		const review = await waitForGuestReview(identity, signal);
		if (review.state === "VERIFYING")
			return { status: "PENDING" as const, retryAfterMs: review.retryAfterMs };
		const loaded = resolveGuestCapability(process.env, review.switches);
		if (!loaded.snapshot.enabled || !loaded.config.enabled || !loaded.config.promotionPeriod)
			throw new Error("GUEST_CAPABILITY_DISABLED");
		assertGuestCapabilityVersion(input.capabilityVersion, loaded.snapshot.version);
		const productKey = assertGuestProductAvailable(loaded.snapshot, input.productKey);
		const selection = parseImageSelection(productKey, input);
		// The layer tool is outside the public guest image contract.
		if (!selection || selection.skuKey === MOTION_LAYERS.skuKey)
			throw new Error("GUEST_PRODUCT_UNAVAILABLE");
		const promotionPeriod = loaded.config.promotionPeriod;
		// Only the server can recreate this opaque claim. The stored draft determines
		// which settings and owner can recover it after an interrupted response.
		const claimToken = createDraftClaimToken(
			requireGuestAbuseHmac(loaded.config).secretKey,
			identity,
		);
		const timing = createFlowTiming({ requestId: context.requestId, assetId: identity.assetId });
		const prepareStarted = performance.now();
		const claimTokenHash = hashDraftClaimToken(claimToken);
		const verification = currentMediaAssetVerificationBoundary();
		const accountOnly =
			input.accountOnly === true || !isGuestTrialModel(productKey, selection.skuKey);
		const database = getRequestSqlDatabase();
		const finish = async (recovering = false) => {
			const session = await readDraftSession(context.headers);
			if (recovering) {
				const recovered = await canRecoverGuestDraftClaim(
					{
						...identity,
						promotionPeriod,
						claimTokenHash,
						productKey,
						prompt: input.prompt,
						...selection,
						verification,
						anonymousOwnerId: session?.anonymous && !accountOnly ? session.id : undefined,
					},
					database,
				);
				if (!recovered)
					throw new ORPCError("GONE", { status: 410, message: "GUEST_UPLOAD_SESSION_EXPIRED" });
				timing.mark("guest.upload.draft-recovered", performance.now() - prepareStarted, {
					assetId: identity.assetId,
				});
			}
			const handoff = await issueDraftHandoff(context, {
				session,
				claimToken,
				claimTokenHash,
				config: loaded.config,
				accountOnly,
				draft: {
					allowedProductKeys: [productKey],
					expectedAssetId: identity.assetId,
					selection: {
						productKey,
						input: { kind: "image-to-image", prompt: input.prompt, ...selection },
					},
				},
				returnTo: input.returnTo,
			});
			return { status: "READY" as const, handoff };
		};
		if (review.state === "CONSUMED") return finish(true);
		try {
			const claimStarted = performance.now();
			await finalizeGuestDraftFromReadyUploadTransaction(
				{
					sessionId: identity.sessionId,
					completionTokenHash: identity.completionTokenHash,
					consumedTokenHash: randomBytes(32).toString("hex"),
					claimTokenHash,
					capabilityVersion: input.capabilityVersion,
					promotionPeriod,
					maximumOutstandingBootstraps: loaded.config.limits.maximumOutstandingBootstraps,
					productKey,
					prompt: input.prompt,
					...selection,
					expiresAt: new Date(Date.now() + loaded.config.bootstrapTtlMs),
					verification,
				},
				database,
			);
			timing.mark("guest.upload.draft-created", performance.now() - claimStarted);
		} catch (error) {
			const pending = guestUploadPendingAfterStartTimeout(error);
			if (pending) return pending;
			if (
				error instanceof Error &&
				[
					"GUEST_UPLOAD_CONTENT_REJECTED",
					"GUEST_UPLOAD_REVIEW_REQUIRED",
					"GUEST_UPLOAD_SAFETY_UNAVAILABLE",
				].includes(error.message)
			) {
				return {
					status: "FAILED" as const,
					...(error.message === "GUEST_UPLOAD_CONTENT_REJECTED" &&
					"moderationReason" in error &&
					error.moderationReason === "sexualContent"
						? { moderationReason: "sexualContent" as const }
						: {}),
					code: error.message as
						| "GUEST_UPLOAD_CONTENT_REJECTED"
						| "GUEST_UPLOAD_REVIEW_REQUIRED"
						| "GUEST_UPLOAD_SAFETY_UNAVAILABLE",
				};
			}
			if (error instanceof Error && error.message === "GUEST_UPLOAD_NOT_READY") {
				return { status: "PENDING" as const, retryAfterMs: 500 };
			}
			if (error instanceof Error && error.message === "GUEST_OUTSTANDING_BOOTSTRAP_CAP_EXCEEDED") {
				throw new ORPCError("TOO_MANY_REQUESTS", { message: "GUEST_CAPACITY_UNAVAILABLE" });
			}

			if (
				!(error instanceof Error) ||
				!["GUEST_UPLOAD_UNAVAILABLE", "GUEST_COMPLETION_REPLAYED"].includes(error.message)
			)
				throw error;

			return finish(true);
		}
		return finish();
	});
