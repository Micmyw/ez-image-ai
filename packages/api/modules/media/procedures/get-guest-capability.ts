import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import { EZPIC_PRODUCT_KEYS } from "@repo/config";
import {
	GUEST_TRIAL_ALLOWANCE_HEADER,
	GUEST_TRIAL_PRODUCT_KEYS,
	GUEST_UPLOAD_RETRY_HEADER,
} from "@repo/config/guest-trial";
import { hasSessionCredentials } from "@repo/utils/auth-cookie";
import { getRequestGuestTrialEligibility } from "@repo/utils/free-eligibility";
import { z } from "zod";

import { publicProcedure } from "../../../orpc/procedures";
import { ensureGuestBrowserSubject, readGuestBrowserSubject } from "../lib/guest-browser";

// Preserve a neutral action on an identity error. An unavailable session
// cannot authorize a benefit or make the browser look like a new visitor.
async function trialIdentity(headers: Headers) {
	if (!hasSessionCredentials(headers)) return null;
	try {
		const { auth } = await import("@repo/auth");
		return (await auth.api.getSession({ headers }))?.user ?? null;
	} catch {
		return undefined;
	}
}

// Only request-specific state crosses the wire. The editor already has the
// versioned public catalog, and admission checks the current switches.
const guestCapabilityResponseSchema = z
	.object({
		version: z.string().min(1).max(128),
		enabled: z.boolean(),
		reason: z.string().nullable(),
		disabledProducts: z.array(z.enum(EZPIC_PRODUCT_KEYS)).max(EZPIC_PRODUCT_KEYS.length),
	})
	.strict();

export const getGuestCapability = publicProcedure
	.route({
		method: "GET",
		path: "/media/guest-capability",
		tags: ["Media"],
		summary: "Get the fail-closed public guest trial capability",
		description: "Returns current guest eligibility and disabled image product keys.",
	})
	.output(guestCapabilityResponseSchema)
	.handler(async ({ context }) => {
		context.responseHeaders?.set("Cache-Control", "no-store");
		// No database switch can override either deployment gate. Closing
		// guest uploads alone should leave the local model picker intact.
		const generation = process.env.MEDIA_GENERATION_ENABLED === "true";
		const guest = process.env.GUEST_MEDIA_ENABLED === "true";
		if (!generation || !guest) {
			return {
				version: generation ? "guest-disabled" : "generation-disabled",
				enabled: false,
				reason: guest ? "GUEST_PRODUCTS_UNAVAILABLE" : "GUEST_ENVIRONMENT_DISABLED",
				disabledProducts: generation ? [] : [...EZPIC_PRODUCT_KEYS],
			};
		}
		const region = getRequestGuestTrialEligibility();
		const trialRequested = context.headers.get(GUEST_TRIAL_ALLOWANCE_HEADER) === "1";
		const check = trialRequested && region.status === "eligible";
		const prepared = check && context.responseHeaders ? new Headers() : undefined;
		const subject = !check
			? null
			: prepared
				? ensureGuestBrowserSubject(context.headers, prepared)
				: readGuestBrowserSubject(context.headers);
		const user = subject ? await trialIdentity(context.headers) : undefined;
		const account = user && !isAnonymousUser(user);
		const { loadGuestCapability } = await import("../lib/guest-capability");
		const { snapshot, trialUsed, uploadRetryAt } = await loadGuestCapability(
			process.env,
			subject && user !== undefined && !account
				? { browserSubjectHash: subject, ownerId: user?.id }
				: undefined,
		);
		// Upload capability also serves account/purchase handoff. Only sponsorship is regional.
		let reason =
			snapshot.enabled && region.status !== "eligible"
				? region.status === "excluded"
					? "REGION_EXCLUDED"
					: "REGION_UNVERIFIED"
				: snapshot.reason;
		// Issue only after the live switches authorize the upload. A staged
		// cookie is never published when the capability is disabled.
		// A region-limited trial selection stays local through login. A paid
		// handoff requests upload capability separately and still needs an identity.
		if (snapshot.enabled && context.responseHeaders && (!trialRequested || check)) {
			if (!subject) ensureGuestBrowserSubject(context.headers, context.responseHeaders);
			else {
				const cookie = prepared?.get("Set-Cookie");
				if (cookie) context.responseHeaders.append("Set-Cookie", cookie);
			}
		}
		if (snapshot.enabled && subject && !reason && user !== undefined) {
			if (
				account ||
				!GUEST_TRIAL_PRODUCT_KEYS.some((key) => !snapshot.disabledProducts.includes(key))
			)
				reason = "ACCOUNT_REQUIRED";
			else if (typeof trialUsed === "boolean")
				reason = trialUsed ? "TRIAL_USED" : "TRIAL_AVAILABLE";
		}
		// This private hint covers a new trial upload only. Keep counters and
		// policy limits off the wire and out of the capability fingerprint.
		if (check && reason === "TRIAL_AVAILABLE" && uploadRetryAt) {
			const seconds = Math.ceil((uploadRetryAt - Date.now()) / 1000);
			if (seconds > 0 && seconds <= 3600)
				context.responseHeaders?.set(GUEST_UPLOAD_RETRY_HEADER, String(seconds));
		}
		return {
			version: snapshot.version,
			enabled: snapshot.enabled,
			reason,
			disabledProducts: [...snapshot.disabledProducts],
		};
	});
