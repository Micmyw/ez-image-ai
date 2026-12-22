import { ORPCError } from "@orpc/server";
import { getSnapshotReader } from "@repo/database/client";
import { getImageEditSessionForOwner } from "@repo/database/media-edit-sessions";

import { protectedProcedure } from "../../../orpc/procedures";
import { currentMediaAssetVerificationBoundary } from "../lib/asset-authorization";
import { publicImageGenerationInput } from "../lib/public-generation-input";
import { editSessionIdInputSchema } from "../types";

export const getEditSession = protectedProcedure
	.route({ method: "GET", path: "/media/edit-sessions/{sessionId}", tags: ["Media"] })
	.input(editSessionIdInputSchema)
	.handler(async ({ context: { user, responseHeaders }, input }) => {
		responseHeaders?.set("Cache-Control", "private, no-store");
		const session = await getImageEditSessionForOwner(
			{
				ownerType: "USER",
				ownerId: user.id,
				sessionId: input.sessionId,
				verification: currentMediaAssetVerificationBoundary(),
			},
			getSnapshotReader(),
		);
		if (!session) throw new ORPCError("NOT_FOUND");
		return {
			id: session.id,
			rootAssetId: session.rootAssetId,
			title: session.title,
			createdAt: session.createdAt.toISOString(),
			updatedAt: session.updatedAt.toISOString(),
			versions: session.jobs.map((job) => {
				const selection = publicImageGenerationInput(job.productKey, job.inputSnapshot);
				const pass = job.fundingSource === "IMAGE_PASS";
				const state = job.deleted
					? ("DELETED" as const)
					: job.outputId
						? ("READY" as const)
						: ("UNAVAILABLE" as const);
				return {
					id: job.id,
					parentJobId: job.parentJobId,
					productKey: job.productKey,
					prompt: selection?.prompt ?? "",
					sourceAssetId: selection?.sourceAssetId ?? null,
					...(selection?.referenceAssetId ? { referenceAssetId: selection.referenceAssetId } : {}),
					skuKey: selection?.skuKey ?? null,
					aspectRatio: selection?.aspectRatio ?? null,
					credits: job.credits,
					fundingSource: pass ? ("IMAGE_PASS" as const) : ("CREDITS" as const),
					imagePassUnits: pass ? 1 : 0,
					status: job.status,
					createdAt: new Date(job.createdAt).toISOString(),
					output: { state, assetId: state === "READY" ? job.outputId : null },
					canEditAgain:
						state === "READY" &&
						["SUCCEEDED", "FINALIZING"].includes(job.status) &&
						["image/jpeg", "image/png", "image/webp"].includes(job.mimeType ?? ""),
				};
			}),
		};
	});
