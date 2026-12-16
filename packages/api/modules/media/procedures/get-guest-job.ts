import { ORPCError } from "@orpc/server";
import { z } from "zod";

import { guestResultProcedure } from "../guest-procedure";
import { signAuthorizedAssetReadUrl } from "../lib/asset-read-url";
import { guestJobOutputSchema } from "../lib/guest-job-response";
import { readGuestJob, readGuestResult } from "../lib/guest-result";

const jobId = z.string().min(1).max(256);

export const getGuestJob = guestResultProcedure
	.route({
		method: "GET",
		path: "/media/guest-generations/{jobId}",
		tags: ["Media"],
		summary: "Read an owned or explicitly granted guest result",
	})
	.input(z.strictObject({ jobId, knownInput: z.literal(true).optional() }))
	.output(guestJobOutputSchema)
	.handler(async ({ context, input }) => {
		context.responseHeaders?.set("Cache-Control", "private, no-store");
		return readGuestJob(input, context.guestReader);
	});

export const getGuestAssetAccessUrl = guestResultProcedure
	.route({
		method: "POST",
		path: "/media/guest-generations/{jobId}/assets/{assetId}/access",
		tags: ["Media"],
		summary: "Create a short-lived guest result URL",
		description: "Signs only the exact approved watermarked output before its deletion deadline.",
	})
	.input(
		z.strictObject({
			jobId,
			assetId: z.string().min(1).max(256),
			disposition: z.enum(["inline", "attachment"]).default("inline"),
		}),
	)
	.output(
		z.strictObject({
			assetId: z.string().min(1),
			expiresIn: z.number().int().positive().max(300),
			url: z.string().url(),
		}),
	)
	.handler(async ({ context, input }) => {
		context.responseHeaders?.set("Cache-Control", "private, no-store");
		const { snapshot, earlyPreview } = await readGuestResult(input, context.guestReader);
		const stored = snapshot.approvedResult;
		const access =
			stored?.id === input.assetId
				? await signAuthorizedAssetReadUrl(stored, input.disposition)
				: earlyPreview;
		if (!access) throw new ORPCError("NOT_FOUND");
		const { assetId, expiresIn, url } = access;
		return { assetId, expiresIn, url };
	});
