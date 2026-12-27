import { randomBytes } from "node:crypto";

import { isPhotoIdeaRoute } from "@repo/config/photo-ideas";
import { db } from "@repo/database/client";
import { completeGuestLinkIntentTransaction } from "@repo/database/media-editor";
import { z } from "zod";

import { dispatchCommittedTask } from "../../../lib/dispatch-committed-task";
import { protectedProcedure } from "../../../orpc/procedures";
import {
	accountInputCopyStatusSchema,
	publicAccountInputCopyStatus,
} from "../lib/account-input-copy-status";
import { hashGuestSecret } from "../lib/guest-capability";
import { guestJobOutputSchema } from "../lib/guest-job-response";
import { readGuestJob } from "../lib/guest-result";
import { GUEST_LINK_INTENT_COOKIE, guestLinkIntentCookie } from "./begin-guest-link-intent";

export const completeGuestLinkIntent = protectedProcedure
	.route({
		method: "POST",
		path: "/media/guest-links/complete",
		tags: ["Media"],
		summary: "Complete a fenced guest account link",
		description:
			"Transfers only a pre-admission draft or grants only the exact expiring guest result.",
	})
	.input(z.object({}).strict())
	.output(
		z.discriminatedUnion("mode", [
			z
				.object({
					mode: z.literal("DRAFT"),
					draftId: z.string().min(1),
					returnPath: z.enum(["/try", "/create", "/pricing"]),
					preparation: accountInputCopyStatusSchema.optional(),
				})
				.strict(),
			z
				.object({
					mode: z.literal("RESULT"),
					job: guestJobOutputSchema,
					returnPath: z.literal("/try"),
				})
				.strict(),
		]),
	)
	.handler(async ({ context }) => {
		const token = readCookie(context.headers.get("cookie"), GUEST_LINK_INTENT_COOKIE);
		if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) {
			throw new Error("GUEST_LINK_UNAVAILABLE");
		}
		const result = await completeGuestLinkIntentTransaction(
			{
				tokenHash: hashGuestSecret(token),
				registeredUserId: context.user.id,
				grantTokenHash: hashGuestSecret(randomBytes(32).toString("base64url")),
				now: new Date(),
			},
			db,
		);
		context.responseHeaders?.set("Cache-Control", "no-store");
		// Keep the one-time cookie retryable if reading the committed grant fails.
		const completed =
			result.mode === "RESULT"
				? {
						mode: result.mode,
						returnPath: "/try" as const,
						job: await readGuestJob({ jobId: result.jobId }, { registeredUserId: context.user.id }),
					}
				: {
						mode: result.mode,
						draftId: result.draftId,
						returnPath: result.returnPath,
						...(result.preparation
							? { preparation: publicAccountInputCopyStatus(result.preparation) }
							: {}),
					};
		context.responseHeaders?.append(
			"Set-Cookie",
			guestLinkIntentCookie("", 0, process.env.NODE_ENV === "production"),
		);
		if (result.mode === "DRAFT") {
			if (result.preparation?.status === "COPYING")
				await dispatchCommittedTask(
					"media-copy-account-input",
					{ promotionId: result.preparation.promotionId },
					`account-input-copy:${result.preparation.promotionId}`,
					context.defer,
				);
			// Reuse the editor's owner-checked draft recovery after the
			// transfer commits. Preset-based article editors share this same private flow.
			context.responseHeaders?.append(
				"Set-Cookie",
				[
					`media_claimed_draft=${encodeURIComponent(result.draftId)}`,
					"HttpOnly",
					"SameSite=Lax",
					process.env.NODE_ENV === "production" ? "Secure" : "",
					`Path=${claimedDraftCookiePath(context.headers.get("cookie"))}`,
					"Max-Age=86400",
				]
					.filter(Boolean)
					.join("; "),
			);
		}
		return completed;
	});

function claimedDraftCookiePath(header: string | null): string {
	let effectReturn: string | null;
	try {
		effectReturn = readCookie(header, "media_effect_return");
	} catch {
		return "/create";
	}
	if (!effectReturn || effectReturn.length > 512) return "/create";
	if (effectReturn === "/reference-image-editor") return effectReturn;
	if (
		/^\/what-animal-do-i-look-like-ai(?:\?look=(?:fox|deer|cat|leopard|surprise))?$/.test(
			effectReturn,
		)
	)
		return "/what-animal-do-i-look-like-ai";
	if (effectReturn === "/photo-to-figurine" || effectReturn.startsWith("/photo-to-figurine?")) {
		const query = new URLSearchParams(effectReturn.slice("/photo-to-figurine".length));
		if (
			[...query].every(
				([key, value]) =>
					query.getAll(key).length === 1 &&
					((key === "look" && ["camera", "guitar", "postcard"].includes(value)) ||
						(key === "lang" && ["en", "de", "es", "fr"].includes(value))),
			)
		)
			return "/photo-to-figurine";
	}
	// The app handoff validates publication and preset membership before writing
	// this HttpOnly cookie. Recheck its shape when limiting the recovery scope.
	const match = effectReturn.match(
		/^\/(?:effects|blog)\/([a-z0-9]+(?:-[a-z0-9]+)*)\?preset=[a-z0-9]+(?:-[a-z0-9]+)*$/,
	);
	return match && isPhotoIdeaRoute(match[1]!) ? `/blog/${match[1]}` : "/create";
}

function readCookie(header: string | null, name: string): string | null {
	for (const entry of header?.split(";") ?? []) {
		const [key, ...value] = entry.trim().split("=");
		if (key === name) return decodeURIComponent(value.join("="));
	}
	return null;
}
