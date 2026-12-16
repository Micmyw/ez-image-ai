import { Prisma } from "#prisma-runtime-client";

// Only the server can seal a validated, conditionally written private upload.
// Bind the receipt to the exact bytes and location without logging the key.
// Both statements alias the actual row "asset". A new generation must inspect again.
export const sealedImageDigest = Prisma.sql`encode(sha256(convert_to(jsonb_build_array(
	asset.id,asset."ownerType",asset."ownerId",asset.kind,asset."retentionClass",
	asset."objectKey",asset."mimeType",asset."byteSize",asset.checksum,
	asset."storageEtag",asset."storageVersionId",extract(epoch FROM asset."finalizedAt"),
	GREATEST(1,asset."verificationGeneration")
)::text,'UTF8')), 'hex')`;

export const canSealImage = Prisma.sql`asset.kind='INPUT' AND asset."verificationEngine"='legacy'
	AND asset."verificationGeneration" IN (0,1) AND asset."finalizedAt" IS NOT NULL
	AND asset."mimeType" IN ('image/png','image/jpeg','image/webp') AND asset."byteSize">0
	AND COALESCE(asset."storageEtag",'')<>'' AND asset.checksum ~ '^[0-9a-f]{64}$'`;
