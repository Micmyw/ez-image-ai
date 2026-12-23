import {
	VIDEO_MODEL_CATALOG,
	VIDEO_CUSTOMER_ACCESS_KEY,
	videoGenerationKeys,
} from "@repo/config/video-models";
import { needsVideoRetailEligibility } from "@repo/config/video-pricing.server";
import { canAccessVideoV1, readVideoV1Config } from "@repo/config/video-v1";
import { getSnapshotReader } from "@repo/database/client";
import type { getImageFundingBalance } from "@repo/database/media-image-passes";
import {
	readVideoCatalogEligibility,
	videoEligibility,
} from "@repo/database/video-retail-eligibility";
import { getVideoWorkflowReadinessBindings } from "@repo/jobs/video-v1/workflow-binding";

import { protectedProcedure } from "../../orpc/procedures";
import { hasAvailableVideoModel } from "./catalog";

const catalogProducts = VIDEO_MODEL_CATALOG.map((model) => model.productKey);

type VideoUser = NonNullable<Parameters<typeof canAccessVideoV1>[1]>;

export function videoCatalogPolicy(user: VideoUser) {
	const config = readVideoV1Config(process.env);
	const accessAllowed = canAccessVideoV1(config, user);
	return {
		config,
		accessAllowed,
		bindings: getVideoWorkflowReadinessBindings(),
		query: {
			ownerId: user.id,
			catalogKeys: accessAllowed ? videoGenerationKeys(catalogProducts, user.role !== "admin") : [],
		},
	};
}

export async function readCatalogPolicy(user: VideoUser) {
	const { query, ...policy } = videoCatalogPolicy(user);
	const checkEligibility = policy.accessAllowed && needsVideoRetailEligibility(process.env);
	const snapshot = await readVideoCatalogEligibility(
		{ ...query, checkEligibility },
		getSnapshotReader(),
	);
	return {
		...policy,
		...snapshot,
		accessAllowed: policy.accessAllowed && !snapshot.disabledKeys.has(VIDEO_CUSTOMER_ACCESS_KEY),
	};
}

function navigationStatus({
	accessAllowed,
	bindings,
	eligibility,
	disabledKeys,
}: Awaited<ReturnType<typeof readCatalogPolicy>>) {
	return {
		available: hasAvailableVideoModel(
			process.env,
			bindings,
			accessAllowed,
			disabledKeys,
			eligibility ? { audience: eligibility.audience, eligibility } : undefined,
		),
		...(eligibility ? { pricingValidUntil: eligibility.validUntil } : {}),
	};
}

// Sidebar display only. The editor and video admission always read current policy.
export function editorVideoAvailability(
	policy: ReturnType<typeof videoCatalogPolicy>,
	snapshot: Awaited<ReturnType<typeof getImageFundingBalance>>["video"],
) {
	if (
		!policy.accessAllowed ||
		snapshot?.ownerId !== policy.query.ownerId ||
		snapshot.disabledKeys.has(VIDEO_CUSTOMER_ACCESS_KEY)
	)
		return { available: false };
	// A missing or invalid video price may hide the link, but must not
	// discard the image balance, storage limits or account navigation.
	try {
		return navigationStatus({
			...policy,
			disabledKeys: snapshot.disabledKeys,
			eligibility: needsVideoRetailEligibility(process.env)
				? videoEligibility(snapshot.ownerId, snapshot.subscription, snapshot.now)
				: undefined,
		});
	} catch (error) {
		console.warn("editor_video_unavailable", error instanceof Error ? error.name : "unknown");
		return { available: false };
	}
}

export const availability = protectedProcedure
	.route({ method: "GET", path: "/video-v1/availability", tags: ["Video V1"] })
	.handler(async ({ context: { user, responseHeaders } }) => {
		responseHeaders?.set("Cache-Control", "private, no-store");
		return navigationStatus(await readCatalogPolicy(user));
	});
