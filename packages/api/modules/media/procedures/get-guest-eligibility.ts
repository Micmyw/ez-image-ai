import { ORPCError } from "@orpc/server";
import { imageAspectRatioSchema } from "@repo/ai/media/catalog/schemas";
import {
	IMAGE_CATALOG_SWITCH_KEYS,
	parseImageSelection,
	imageBackgroundSchema,
	type ImageBackground,
} from "@repo/config";
import { guestPromotionPeriod } from "@repo/config/guest-media";
import {
	GUEST_TRIAL_PRODUCT_KEYS,
	GUEST_TRIAL_SKU_KEYS,
	isGuestTrialModel,
	type GuestTrialProductKey,
	type GuestTrialSkuKey,
} from "@repo/config/guest-trial";
import { getSnapshotReader } from "@repo/database/client";
import {
	getGuestEligibilitySnapshot,
	type GuestEligibilitySnapshot,
} from "@repo/database/media-guest-runtime";
import { getRequestGuestTrialEligibility } from "@repo/utils/free-eligibility";
import { z } from "zod";

import { guestMediaProcedure } from "../guest-procedure";
import { readGuestBrowserSubject } from "../lib/guest-browser";
import { resolveGuestCapability } from "../lib/guest-capability";
import { guestJobOutputSchema } from "../lib/guest-job-response";
import { readGuestJob } from "../lib/guest-result";

export const getGuestEligibility = guestMediaProcedure
	.route({
		method: "GET",
		path: "/media/guest-eligibility",
		tags: ["Media"],
		summary: "Get guest image admission eligibility",
		description:
			"Returns the one-time guest allowance and recoverable edit for this anonymous owner.",
	})
	.input(z.strictObject({}))
	.output(
		z
			.object({
				capabilityVersion: z.string().min(1),
				eligible: z.boolean(),
				reason: z.enum([
					"AVAILABLE",
					"EXISTING_TRIAL",
					"LINK_IN_PROGRESS",
					"DISABLED",
					"REGION_EXCLUDED",
					"REGION_UNVERIFIED",
					"BROWSER_UNVERIFIED",
				]),
				job: guestJobOutputSchema.nullable(),
				trialAllowance: z
					.object({
						limit: z.number().int(),
						remaining: z.number().int(),
						resetsAt: z.null(),
					})
					.nullable(),
				claimedDraft: z
					.object({
						sourceAssetId: z.string().min(1),
						prompt: z.string().min(1),
						productKey: z.enum(GUEST_TRIAL_PRODUCT_KEYS),
						skuKey: z.enum(GUEST_TRIAL_SKU_KEYS),
						aspectRatio: imageAspectRatioSchema,
						background: imageBackgroundSchema.optional(),
					})
					.strict()
					.nullable(),
			})
			.strict(),
	)
	.handler(async ({ context }) => {
		context.responseHeaders?.set("Cache-Control", "no-store");
		const promotionPeriod = guestPromotionPeriod(process.env.GUEST_PROMOTION_PERIOD);
		if (!promotionPeriod || process.env.GUEST_MEDIA_ENABLED !== "true") return unavailable();
		const browserSubjectHash = readGuestBrowserSubject(context.headers);
		const snapshot = await getGuestEligibilitySnapshot(
			{
				ownerId: context.user.id,
				browserSubjectHash: browserSubjectHash ?? undefined,
				promotionPeriod,
				catalogKeys: IMAGE_CATALOG_SWITCH_KEYS,
				now: new Date(),
			},
			getSnapshotReader(),
		);
		if (!snapshot) throw new ORPCError("UNAUTHORIZED");
		const loaded = resolveGuestCapability(process.env, snapshot.switches);
		if (!loaded.config.enabled || loaded.config.promotionPeriod !== promotionPeriod)
			return unavailable();
		const freeEligibility = getRequestGuestTrialEligibility();
		const { activeJobId, trialJobId, trialUsed, draft } = snapshot;
		const jobId = activeJobId ?? trialJobId;
		const claimedDraft = resolveClaimedDraft(draft);
		// A running job remains recoverable while new trials or its model are off.
		const available =
			loaded.snapshot.enabled &&
			GUEST_TRIAL_PRODUCT_KEYS.some(
				(key) =>
					(!claimedDraft || key === claimedDraft.productKey) &&
					!loaded.snapshot.disabledProducts.includes(key),
			);
		const reason = eligibilityReason(
			freeEligibility.status,
			browserSubjectHash,
			snapshot,
			available,
		);
		return {
			capabilityVersion: loaded.snapshot.version,
			eligible: reason === "AVAILABLE",
			reason,
			job: jobId ? await readGuestJob({ jobId }, context.guestReader) : null,
			trialAllowance: {
				limit: 1,
				remaining: available && freeEligibility.status === "eligible" && !trialUsed ? 1 : 0,
				resetsAt: null,
			},
			claimedDraft,
		};
	});

function eligibilityReason(
	region: ReturnType<typeof getRequestGuestTrialEligibility>["status"],
	browser: string | null | undefined,
	snapshot: GuestEligibilitySnapshot,
	available: boolean,
) {
	if (region !== "eligible") return region === "excluded" ? "REGION_EXCLUDED" : "REGION_UNVERIFIED";
	if (!browser) return "BROWSER_UNVERIFIED";
	if (snapshot.activeJobId || snapshot.trialUsed) return "EXISTING_TRIAL";
	if (snapshot.linkInProgress) return "LINK_IN_PROGRESS";
	return available ? "AVAILABLE" : "DISABLED";
}

function unavailable() {
	return {
		capabilityVersion: "guest-disabled",
		eligible: false,
		reason: "DISABLED" as const,
		job: null,
		claimedDraft: null,
		trialAllowance: null,
	};
}

function resolveClaimedDraft(draft: GuestEligibilitySnapshot["draft"]): {
	sourceAssetId: string;
	prompt: string;
	productKey: GuestTrialProductKey;
	skuKey: GuestTrialSkuKey;
	aspectRatio: z.infer<typeof imageAspectRatioSchema>;
	background?: ImageBackground;
} | null {
	if (!draft?.sourceAssetId || typeof draft.prompt !== "string") return null;
	const prompt = draft.prompt.trim();
	if (!prompt) return null;
	const productKey = draft.productKey as GuestTrialProductKey;
	const skuKey = draft.skuKey as GuestTrialSkuKey;
	if (!isGuestTrialModel(productKey, skuKey)) return null;
	const selection = parseImageSelection(productKey, {
		skuKey,
		aspectRatio: draft.aspectRatio ?? "auto",
		background: draft.background ?? undefined,
	});
	if (!selection) return null;
	return {
		sourceAssetId: draft.sourceAssetId,
		prompt,
		productKey,
		skuKey,
		aspectRatio: selection.aspectRatio,
		...(selection.background === undefined ? {} : { background: selection.background }),
	};
}
