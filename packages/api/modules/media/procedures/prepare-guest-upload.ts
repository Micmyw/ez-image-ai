import { optionalGenerationJourneyRefsSchema } from "@repo/config/generation-journey";
import { logger } from "@repo/logs";
import { MediaValidationError } from "@repo/storage";
import { z } from "zod";

import { publicProcedure } from "../../../orpc/procedures";
import { loadGuestCapability } from "../lib/guest-capability";
import {
	guestUploadCompletionIdentity,
	prepareGuestUpload,
	recordGuestUploadSealed,
} from "../lib/guest-upload-preparation";

export const prepareGuestDraftUpload = publicProcedure
	.route({
		method: "POST",
		path: "/media/guest-drafts/upload-preparations",
		tags: ["Media"],
		summary: "Seal a guest reference and start its existing private review",
		description:
			"Preserves the completion token and upload identity. SEALED is not approval and creates no draft or generation.",
	})
	.input(
		z
			.object({
				sessionId: z.string().min(1).max(128),
				completionToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
				capabilityVersion: z.string().min(1).max(128),
				sha256: z.string().regex(/^[a-f0-9]{64}$/),
				journey: optionalGenerationJourneyRefsSchema,
			})
			.strict(),
	)
	.output(
		z.discriminatedUnion("status", [
			z.object({ status: z.literal("SEALED") }).strict(),
			z.object({ status: z.literal("INVALID_IMAGE") }).strict(),
			z
				.object({
					status: z.literal("PENDING"),
					retryAfterMs: z.number().int().min(100).max(5_000),
				})
				.strict(),
		]),
	)
	.handler(async ({ context, input }) => {
		context.responseHeaders?.set("Cache-Control", "no-store");
		const identity = guestUploadCompletionIdentity(
			input,
			context.headers,
			await loadGuestCapability(),
		);
		const result = await prepareGuestUpload(identity).catch((error: unknown) => {
			// The authorized seal checks already rejected this upload. Never expose storage details.
			if (error instanceof MediaValidationError && error.code === "OUTPUT_MEDIA_TYPE_MISMATCH") {
				logger.warn("media.guest_upload.preparation_invalid_image");
				return { status: "INVALID_IMAGE" as const };
			}
			throw error;
		});
		if (result.status !== "SEALED") return result;
		await recordGuestUploadSealed(result.assetId, context, input.journey);
		return { status: "SEALED" as const };
	});
