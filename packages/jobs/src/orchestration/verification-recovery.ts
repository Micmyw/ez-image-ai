import { MEDIA_VERIFICATION_POLICY_VERSION, MEDIA_VERIFICATION_RULE_VERSION } from "@repo/ai/media";
import {
	imageModerationProviderForEnvironment,
	isImageAutomaticDeletionEnabled,
} from "@repo/config";
import { getGuestRiskBudgetMicros } from "@repo/config/server";
import { readDueVerificationAssets, readScheduledWork } from "@repo/database";
import type { db, SnapshotReader } from "@repo/database/client";

import type { RecoverMediaVerificationCandidate } from "../handlers/recover-media-verifications";

function policyFor(environment: Record<string, string | undefined>) {
	return {
		provider: imageModerationProviderForEnvironment(environment),
		rule: MEDIA_VERIFICATION_RULE_VERSION,
		version: MEDIA_VERIFICATION_POLICY_VERSION,
	};
}

export function guestSafetyOptions(environment: Record<string, string | undefined>, now: Date) {
	return {
		guestEnvironmentEnabled: environment.GUEST_MEDIA_ENABLED === "true",
		guestPromotionPeriod: environment.GUEST_PROMOTION_PERIOD ?? "",
		guestRiskBudgetMicros: getGuestRiskBudgetMicros(environment),
		now,
	};
}

export function checkScheduledWork(
	database: SnapshotReader,
	environment: Record<string, string | undefined>,
	fiveMinute: Date | null,
	uploadsAt: Date | null,
) {
	return readScheduledWork(database, {
		...policyFor(environment),
		fiveMinute: fiveMinute ? guestSafetyOptions(environment, fiveMinute) : null,
		uploadsAt,
		autoDelete: isImageAutomaticDeletionEnabled(environment),
	});
}

export async function listVerificationRecoveryCandidates(
	database: Pick<typeof db, "$queryRaw">,
	input: { limit: number; now: Date },
	environment: Record<string, string | undefined>,
): Promise<RecoverMediaVerificationCandidate[]> {
	const assets = await readDueVerificationAssets(database, policyFor(environment), input);
	return assets.map((asset) => ({
		assetId: asset.id,
		...(["image/gif", "image/svg+xml"].includes(asset.mimeType)
			? { requiresGeneratedImageProcessing: true }
			: {}),
	}));
}
