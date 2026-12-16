import { ORPCError } from "@orpc/server";
import { getRequestSqlDatabase } from "@repo/database/client";
import { renameImageEditSessionForOwner } from "@repo/database/media-edit-sessions";

import { protectedProcedure } from "../../../orpc/procedures";
import { renameEditSessionInputSchema } from "../types";

export const renameEditSession = protectedProcedure
	.route({ method: "PATCH", path: "/media/edit-sessions/{sessionId}", tags: ["Media"] })
	.input(renameEditSessionInputSchema)
	.handler(async ({ context: { user, responseHeaders }, input }) => {
		responseHeaders?.set("Cache-Control", "private, no-store");
		const session = await renameImageEditSessionForOwner(
			{
				ownerType: "USER",
				ownerId: user.id,
				sessionId: input.sessionId,
				title: input.title,
			},
			getRequestSqlDatabase(),
		);
		if (!session) throw new ORPCError("NOT_FOUND");
		return {
			id: session.id,
			title: session.title,
			updatedAt: session.updatedAt.toISOString(),
		};
	});
