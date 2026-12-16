import { Prisma } from "#prisma-runtime-client";

import type { MediaAsset } from "../../generated/client";
import type { hasCurrentApprovedMediaAssetEvidence } from "./assets";

export type Approval = Parameters<typeof hasCurrentApprovedMediaAssetEvidence>[0];
type Evidence = Approval["moderationResults"][number];
export type StoredEvidence = (Omit<Evidence, "validUntil"> & { validUntil: string | null }) | null;

// Only the latest decision participates in authorization. Do not transfer raw
// provider envelopes, categories or any previous attempts to the Worker.
function joinLatestEvidence(extra: Prisma.Sql, allStatuses = false) {
	return Prisma.sql`LEFT JOIN LATERAL (
			SELECT result."status", result."reasonCode", result."assetChecksum",
				result."verificationGeneration", result."attemptNumber", result."evidenceKind",
				result."provider", result."providerTaskId", result."ruleVersion", result."policyVersion",
				result."validUntil"${extra}
			FROM "asset_moderation_result" result
			WHERE result."assetId" = asset."id" ${
				allStatuses
					? Prisma.empty
					: Prisma.sql`AND (asset."status" IN ('VERIFYING', 'READY')
				OR (asset."kind"='INPUT' AND asset."status"='QUARANTINED'))`
			}
			ORDER BY result."verificationGeneration" DESC, result."attemptNumber" DESC,
				result."createdAt" DESC, result."id" DESC LIMIT 1
		) evidence ON TRUE`;
}

export const latestEvidence = joinLatestEvidence(Prisma.empty);
// A denied direct read also reports the public reason for a quarantined output.
export const latestAccessEvidence = joinLatestEvidence(Prisma.empty, true);
// The upload UI may explain a confirmed rejection. No envelope is needed
// for approvals, recovery, delivery, or account copies.
export const latestUploadEvidence = joinLatestEvidence(Prisma.sql`, CASE
	WHEN result."reasonCode"='SEEAPI_CONTENT_NOT_ALLOWED' AND asset.status='QUARANTINED'
	THEN result."rawEnvelope" END AS "rawEnvelope"`);

export function decision(evidence: NonNullable<StoredEvidence>): Evidence {
	return { ...evidence, validUntil: evidence.validUntil ? new Date(evidence.validUntil) : null };
}

export type ReviewedAsset = Omit<Approval, "moderationResults"> &
	Pick<
		MediaAsset,
		| "id"
		| "ownerType"
		| "ownerId"
		| "byteSize"
		| "deleteAfter"
		| "retentionClass"
		| "verificationEngine"
	> & { evidence: StoredEvidence };

export const reviewedAssetFields = Prisma.sql`asset."id",asset."ownerType",asset."ownerId",asset."status",asset."deletedAt",asset."deleteAfter",
			asset."kind",asset."mimeType",asset."byteSize",asset."checksum",asset."retentionClass",
			asset."verificationEngine",asset."verificationGeneration",asset."verificationAttemptCount",
			asset."verificationProvider",asset."verificationProviderTaskId",asset."verificationRuleVersion",
			asset."verificationPolicyVersion",asset."verificationValidUntil",to_jsonb(evidence) AS "evidence"`;

export function withLatestDecision<T extends { evidence: StoredEvidence }>({
	evidence,
	...asset
}: T) {
	return { ...asset, moderationResults: evidence ? [decision(evidence)] : [] };
}
