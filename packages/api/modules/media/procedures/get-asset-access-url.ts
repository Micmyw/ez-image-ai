import { ORPCError } from "@orpc/server";
import { z } from "zod";

import { protectedProcedure } from "../../../orpc/procedures";
import { requireReadyOwnedMediaAsset } from "../lib/asset-authorization";
import { signAuthorizedAssetReadUrl } from "../lib/asset-read-url";
import { createFlowTiming } from "../lib/flow-timing";
import { getAuthorizedImageResult, signImageResultReadUrl } from "../lib/image-result";

export const getAssetAccessUrl = protectedProcedure
	.route({
		method: "POST",
		path: "/media/assets/{assetId}/access",
		tags: ["Media"],
		summary: "Create a short-lived private asset URL",
	})
	.input(
		z.strictObject({
			assetId: z.string().min(1).max(256),
			jobId: z.string().min(1).max(128).optional(),
			disposition: z.enum(["inline", "attachment"]).default("inline"),
		}),
	)
	.handler(async ({ context: { user, requestId, responseHeaders }, input }) => {
		responseHeaders?.set("Cache-Control", "private, no-store");
		const timing = createFlowTiming({ requestId, assetId: input.assetId });
		const authorizationStarted = performance.now();
		let asset;
		try {
			asset = await requireReadyOwnedMediaAsset(input.assetId, user.id);
		} catch (error) {
			// Stored outputs use the current authorized key (and R2 if archived).
			// Only an unimported or still-verifying output can need an early receipt.
			if (!(error instanceof ORPCError)) throw error;
			if (
				input.jobId &&
				(error.code === "NOT_FOUND" ||
					(error.code === "PRECONDITION_FAILED" && error.message === "ASSET_SAFETY_PENDING"))
			) {
				const early = await getAuthorizedImageResult(input.jobId, user.id, input.assetId);
				if (early && !early.receipt.context.guest)
					return signImageResultReadUrl(
						early.receipt,
						input.disposition,
						user.id,
						early.visibleUntil,
					);
			}
			throw error;
		}
		timing.mark("asset.authorization", performance.now() - authorizationStarted);
		return timing.measure("asset.sign", () => signAuthorizedAssetReadUrl(asset, input.disposition));
	});
