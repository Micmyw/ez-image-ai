import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { promptSchema } from "@repo/ai";
import {
	EZPIC_PRODUCT_KEYS,
	imageAspectRatioSchema,
	imageBackgroundSchema,
	imageOutputFormatSchema,
	imageSkuKeySchema,
	imageGifFrameCountSchema,
	imageGifFrameDurationMsSchema,
	parseImageSelection,
} from "@repo/config";
import { isGuestTrialModel, PREVIOUS_GUEST_TRIAL_MODELS } from "@repo/config/guest-trial";
import {
	canRecoverGuestDraftClaim,
	finalizeGuestDraftFromReadyUploadTransaction,
} from "@repo/database";
import { db } from "@repo/database/client";
import { z } from "zod";

import { publicProcedure } from "../../../orpc/procedures";
import { currentMediaAssetVerificationBoundary } from "../lib/asset-authorization";
import { hashDraftClaimToken } from "../lib/draft-security";
import { createFlowTiming } from "../lib/flow-timing";
import { guestUploadIdentity, readGuestBrowserSubject } from "../lib/guest-browser";
import {
	assertGuestProductAvailable,
	loadGuestCapability,
	requireGuestAbuseHmac,
} from "../lib/guest-capability";
import {
	guestUploadCompletionIdentity,
	guestUploadPendingAfterStartTimeout,
	prepareGuestUpload,
	recordGuestUploadSealed,
} from "../lib/guest-upload-preparation";

export const completeGuestDraftUpload = publicProcedure
	.route({
		method: "POST",
		path: "/media/guest-drafts/upload-completions",
		tags: ["Media"],
		summary: "Complete and moderate a private guest draft upload",
		description: "Returns a one-use claim only after the immutable input asset is READY.",
	})
	.input(
		z
			.object({
				sessionId: z.string().min(1).max(128),
				completionToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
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
					claimToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
					continueUrl: z.literal("/draft/continue"),
					productKey: z.enum(EZPIC_PRODUCT_KEYS),
					skuKey: imageSkuKeySchema,
					accessHint: z.enum(["guest-trial", "paid-account"]),
				})
				.strict(),
		]),
	)
	.handler(async ({ context, input }) => {
		context.responseHeaders?.set("Cache-Control", "no-store");
		const loaded = await loadGuestCapability();
		if (!loaded.config.enabled || !loaded.config.promotionPeriod) {
			throw new Error("GUEST_CAPABILITY_DISABLED");
		}
		const identity = guestUploadCompletionIdentity(input, context.headers, loaded);
		const product = assertGuestProductAvailable(loaded.snapshot, input.productKey);
		const selection = parseImageSelection(product.key, input);
		const sku = selection
			? product.skuMatrix.cells.find((cell) => cell.skuKey === selection.skuKey)
			: undefined;
		if (
			!selection ||
			!sku ||
			!sku.aspectRatios.includes(selection.aspectRatio) ||
			!runtimeControlAvailable(sku.controls, "outputFormat", selection.outputFormat) ||
			!runtimeControlAvailable(sku.controls, "background", selection.background)
		) {
			throw new Error("GUEST_PRODUCT_UNAVAILABLE");
		}
		const promotionPeriod = loaded.config.promotionPeriod;
		// Only the server can recreate this opaque claim. The stored draft determines
		// which settings and owner can recover it after an interrupted response.
		const deriveClaim = () =>
			createHmac("sha256", requireGuestAbuseHmac(loaded.config).secretKey)
				.update(`guest-draft-claim-v1:${identity.sessionId}:${identity.completionTokenHash}`)
				.digest("base64url");
		const timing = createFlowTiming({ requestId: context.requestId });
		const prepareStarted = performance.now();
		let claimToken: string;
		try {
			const preparation = await prepareGuestUpload(identity);
			if (preparation.status === "PENDING") return preparation;
			timing.bind({ assetId: preparation.assetId });
			timing.mark(
				preparation.reviewPending ? "guest.upload.review-pending" : "guest.upload.sealed",
				performance.now() - prepareStarted,
			);
			// The authorized session read can tell this poll to wait. Only the locked
			// transaction below can accept current review evidence and issue a claim.
			if (preparation.reviewPending) {
				await recordGuestUploadSealed(preparation.assetId, context);
				return { status: "PENDING" as const, retryAfterMs: 500 };
			}
			if (!context.defer) await recordGuestUploadSealed(preparation.assetId, context);

			claimToken = deriveClaim();
			const claimStarted = performance.now();
			try {
				await finalizeGuestDraftFromReadyUploadTransaction(
					{
						sessionId: input.sessionId,
						completionTokenHash: identity.completionTokenHash,
						consumedTokenHash: randomBytes(32).toString("hex"),
						claimTokenHash: hashDraftClaimToken(claimToken),
						capabilityVersion: input.capabilityVersion,
						promotionPeriod,
						maximumOutstandingBootstraps: loaded.config.limits.maximumOutstandingBootstraps,
						productKey: product.key,
						prompt: input.prompt,
						...selection,
						expiresAt: new Date(Date.now() + loaded.config.bootstrapTtlMs),
						verification: currentMediaAssetVerificationBoundary(),
					},
					db,
				);
				timing.mark("guest.upload.draft-created", performance.now() - claimStarted);
			} catch (error) {
				const pending = guestUploadPendingAfterStartTimeout(error, "claim");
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
				if (
					error instanceof Error &&
					error.message === "GUEST_OUTSTANDING_BOOTSTRAP_CAP_EXCEEDED"
				) {
					throw new Error("GUEST_CAPACITY_UNAVAILABLE");
				}
				throw error;
			} finally {
				// Start deferred confirmation after the claim attempt settles so
				// it leaves the request's connection available to the claim.
				if (context.defer) await recordGuestUploadSealed(preparation.assetId, context);
			}
		} catch (error) {
			if (
				!(error instanceof Error) ||
				!["GUEST_UPLOAD_UNAVAILABLE", "GUEST_COMPLETION_REPLAYED"].includes(error.message)
			)
				throw error;
			const requestId = context.headers.get("x-ezpic-upload-request");
			if (!requestId || !z.uuid().safeParse(requestId).success) throw error;
			const subject = readGuestBrowserSubject(context.headers);
			if (!subject) throw error;
			const upload = guestUploadIdentity(subject, requestId);
			if (
				upload.sessionId !== identity.sessionId ||
				!timingSafeEqual(Buffer.from(upload.completionToken), Buffer.from(input.completionToken))
			)
				throw error;
			claimToken = deriveClaim();
			const recovered = await canRecoverGuestDraftClaim(
				{
					...identity,
					assetId: upload.assetId,
					ownerId: upload.ownerId,
					promotionPeriod,
					claimTokenHash: hashDraftClaimToken(claimToken),
					productKey: product.key,
					prompt: input.prompt,
					...selection,
					verification: currentMediaAssetVerificationBoundary(),
				},
				db,
			);
			if (!recovered) throw error;
			timing.mark("guest.upload.draft-recovered", performance.now() - prepareStarted, {
				assetId: upload.assetId,
			});
		}
		return {
			status: "READY" as const,
			claimToken,
			continueUrl: "/draft/continue" as const,
			productKey: product.key,
			skuKey: selection.skuKey,
			// The old open client validates the hint against its original catalog.
			// The trial submission itself still requires the current capability.
			accessHint: (
				input.capabilityVersion === loaded.snapshot.version
					? isGuestTrialModel(product.key, selection.skuKey)
					: PREVIOUS_GUEST_TRIAL_MODELS.some(
							(model) => model.productKey === product.key && model.skuKey === selection.skuKey,
						)
			)
				? ("guest-trial" as const)
				: ("paid-account" as const),
		};
	});

function runtimeControlAvailable(
	controls: ReadonlyArray<{ key: string; options: ReadonlyArray<{ key: string }> }>,
	key: "outputFormat" | "background",
	value: string | undefined,
): boolean {
	return (
		value === undefined ||
		Boolean(
			controls
				.find((control) => control.key === key)
				?.options.some((option) => option.key === value),
		)
	);
}
