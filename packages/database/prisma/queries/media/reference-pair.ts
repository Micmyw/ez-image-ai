import {
	assertTemporaryReferenceUsable,
	TEMPORARY_REFERENCE_PREFIX,
	TEMPORARY_REFERENCE_RESERVATION_PREFIX,
	temporaryReferenceObjectKey,
	temporaryReferenceSchema,
} from "@repo/config";

import { Prisma } from "#prisma-runtime-client";

import { approvedAssetSql, assetPromptAllowedSql } from "./assets";
import { latestEvidence } from "./reviewed-asset";
import type { TemporaryReferenceVerificationProfile } from "./temporary-references";

/** Shared by preflight and the locked admission read. A pair always requires
 * two completed current reviews. It cannot adopt a pending single upload. */
export function approvedReferencePairSql(input: {
	ownerId: string;
	now: Date;
	sourceAssetId?: string;
	referenceAssetId: string;
	temporaryReference?: unknown;
	referenceTemporary?: unknown;
	verification?: Partial<TemporaryReferenceVerificationProfile>;
}) {
	const { ownerId, now, sourceAssetId, referenceAssetId } = input;
	const { provider, ruleVersion, policyVersion } = input.verification ?? {};
	if (!sourceAssetId || !referenceAssetId || sourceAssetId === referenceAssetId)
		throw new Error("ASSET_NOT_READY");
	if (!provider || !ruleVersion || !policyVersion)
		throw new Error("ASSET_MODERATION_EVIDENCE_STALE");
	const current = approvedAssetSql(
		{ provider, ruleVersion, policyVersion, now },
		Prisma.sql`${now}`,
	);

	function select(assetId: string, value: unknown) {
		let identity = Prisma.sql`NOT starts_with(asset."objectKey", ${TEMPORARY_REFERENCE_PREFIX})`;
		if (value !== undefined) {
			const parsed = temporaryReferenceSchema.safeParse(value);
			if (!parsed.success) throw new Error("TEMPORARY_REFERENCE_INVALID");
			const receipt = parsed.data;
			assertTemporaryReferenceUsable(receipt, ownerId, assetId, now);
			identity = Prisma.sql`asset.kind='INPUT'
				AND asset."objectKey"=${temporaryReferenceObjectKey(receipt)}
				AND asset.checksum=${receipt.checksum} AND asset."byteSize"=${BigInt(receipt.bytes)}
				AND asset."mimeType"=${receipt.contentType} AND asset."deleteAfter"=${new Date(receipt.expiresAt)}
				AND EXISTS (
					SELECT 1 FROM storage_usage_reservation r
					WHERE r."referenceKey"=${TEMPORARY_REFERENCE_RESERVATION_PREFIX + assetId}
						AND r."ownerType"='USER' AND r."ownerId"=asset."ownerId"
						AND r.status='COMMITTED' AND r."releasedAt" IS NULL
						AND r.bytes=asset."byteSize" AND r."expiresAt"=asset."deleteAfter"
				)`;
		}
		// The library accepts historical approvals for viewing, but every
		// new edit requires an approval under the active detector.
		return Prisma.sql`SELECT asset.* FROM media_asset asset ${latestEvidence}
			WHERE asset.id=${assetId} AND asset."ownerType"='USER' AND asset."ownerId"=${ownerId}
				AND asset."retentionClass"='ACCOUNT' AND asset."finalizedAt" IS NOT NULL
				AND asset."verificationProvider"=${provider} AND asset."verificationGeneration">0
				AND ${identity} AND ${current} AND ${assetPromptAllowedSql}`;
	}
	return {
		source: select(sourceAssetId, input.temporaryReference),
		reference: select(referenceAssetId, input.referenceTemporary),
	};
}
