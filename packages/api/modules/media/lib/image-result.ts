import { createHmac, timingSafeEqual } from "node:crypto";

import {
	MEDIA_VERIFICATION_RULE_VERSION,
	MEDIA_VERIFICATION_POLICY_VERSION,
} from "@repo/ai/media/moderation/types";
import {
	imageResultPriorReview,
	isApprovedImageResult,
	type ImageResultReceipt,
} from "@repo/config/image-result";
import { db, getSnapshotReader, type SnapshotReader } from "@repo/database/client";
import { getImageResultAccess } from "@repo/database/media-image-result-access";
import {
	imageResultEventId,
	isImageResultAssetId,
	readImageResult,
} from "@repo/jobs/realtime/image-result";

import { currentMediaAssetVerificationBoundary } from "./asset-authorization";

// The callback may beat task binding or the switch to a converted/retried review.
// Once bound, neither the asset nor the latest evidence can name an unrelated task.
function matchesPendingReviewTasks(
	receipt: ImageResultReceipt,
	assetTaskId?: string | null,
	evidenceTaskId?: string | null,
) {
	const current = receipt.submission.moderationTaskId;
	const prior = imageResultPriorReview(receipt)?.moderationTaskId;
	return (
		(assetTaskId == null || assetTaskId === current || assetTaskId === prior) &&
		(evidenceTaskId == null || evidenceTaskId === current || evidenceTaskId === prior)
	);
}

type ResultAccess = {
	ownerId: string;
	status: string;
	attemptId?: string;
	providerTaskId?: string | null;
	uncertainSubmission?: boolean;
	attemptStatus?: string;
	assetStatus?: string | null;
	approvedTaskId?: string | null;
	verificationProviderTaskId?: string | null;
	latestReviewStatus?: string;
	latestReviewTaskId?: string | null;
	verificationValidUntil?: Date | null;
	deletedAt?: Date | null;
	deleteAfter?: Date | null;
	verificationGeneration?: number | null;
	promptRejected?: boolean;
};

function canUseImageResult(input: ResultAccess, now: number) {
	return Boolean(
		input.attemptId &&
		input.providerTaskId &&
		!input.uncertainSubmission &&
		["PROVIDER_PENDING", "PROVIDER_RUNNING", "FINALIZING", "SUCCEEDED"].includes(input.status) &&
		!input.promptRejected &&
		!["SUBMISSION_UNCERTAIN", "NEEDS_RECONCILIATION", "FAILED"].includes(
			input.attemptStatus ?? "",
		) &&
		!input.deletedAt &&
		(!input.deleteAfter || input.deleteAfter.getTime() > now) &&
		(input.verificationGeneration ?? 0) <= 1,
	);
}

function isCurrentImageResult(receipt: ImageResultReceipt, input: ResultAccess, now = Date.now()) {
	return (
		isApprovedImageResult(receipt, now) &&
		receipt.submission.ruleVersion === MEDIA_VERIFICATION_RULE_VERSION &&
		receipt.policyVersion === MEDIA_VERIFICATION_POLICY_VERSION &&
		receipt.context.ownerId === input.ownerId &&
		receipt.context.attemptId === input.attemptId &&
		receipt.completion.providerTaskId === input.providerTaskId &&
		canUseImageResult(input, now) &&
		(input.assetStatus == null ||
			(input.assetStatus === "VERIFYING" &&
				(!input.verificationValidUntil || input.verificationValidUntil.getTime() > now) &&
				(!input.latestReviewStatus || input.latestReviewStatus === "PENDING") &&
				matchesPendingReviewTasks(
					receipt,
					input.verificationProviderTaskId,
					input.latestReviewTaskId,
				)) ||
			(input.assetStatus === "READY" &&
				(input.verificationValidUntil?.getTime() ?? 0) > now &&
				input.approvedTaskId === receipt.submission.moderationTaskId))
	);
}

/** Only the temporary, attempt-bound result can exist before asset import. */
export async function getAuthorizedImageResult(jobId: string, ownerId: string, assetId: string) {
	if (!isImageResultAssetId(assetId)) return null;
	const receipt = await readImageResult(jobId, "approved").catch(() => null);
	if (!receipt || receipt.context.jobId !== jobId || receipt.assetId !== assetId) return null;
	const access = await authorizeImageResult(receipt, ownerId);
	return access && { receipt, visibleUntil: resultDeadline(access) };
}

export function resultDeadline(access: ResultAccess & { guestExpiresAt?: Date | null }) {
	return Math.min(
		access.verificationValidUntil?.getTime() ?? Infinity,
		access.deleteAfter?.getTime() ?? Infinity,
		access.guestExpiresAt?.getTime() ?? Infinity,
	);
}

export async function authorizeImageResult(
	receipt: ImageResultReceipt,
	ownerId: string,
	reader: SnapshotReader = getSnapshotReader(),
	source?: "original",
) {
	// Pending receipts need no access query. Recheck expiry after the read below.
	if (!isApprovedImageResult(receipt, Date.now())) return null;
	const access = await getImageResultAccess(
		receipt.context.jobId,
		receipt.assetId,
		reader,
		ownerId,
		currentMediaAssetVerificationBoundary(),
		source ? receipt : undefined,
	);
	return access &&
		isCurrentImageResult(receipt, access) &&
		(access.guestExpiresAt != null) === receipt.context.guest &&
		(access.ownerId === ownerId || (receipt.context.guest && access.grantedUserId === ownerId)) &&
		(!receipt.context.guest ||
			(access.guestExpiresAt && access.guestExpiresAt.getTime() > Date.now()))
		? access
		: null;
}

/** Explicit edit action can materialize its approved input without waiting for
 * the background worker, R2 archival, credit settlement, or another SeeAPI call. */
export async function materializeImageResultForEdit(
	jobId: string,
	ownerId: string,
	assetId: string,
) {
	const result = await getAuthorizedImageResult(jobId, ownerId, assetId);
	if (!result) return false;
	const { importImageResult } = await import("@repo/jobs/realtime/import-image-result");
	return importImageResult(result.receipt, db);
}

function signature(value: string) {
	const secret = process.env.WORKFLOWS_DISPATCH_SECRET ?? "";
	if (secret.length < 32) throw new Error("IMAGE_RESULT_ACCESS_UNAVAILABLE");
	return createHmac("sha256", secret).update(`image-result-read:v1:${value}`).digest();
}

export function signImageResultReadUrl(
	receipt: ImageResultReceipt,
	disposition: "inline" | "attachment" = "inline",
	requesterId = receipt.context.ownerId,
	visibleUntil = Infinity,
) {
	const expires = Math.min(
		Date.now() + 300_000,
		receipt.context.expiresAt,
		(receipt.approvedAt ?? 0) + 86_400_000,
		visibleUntil,
	);
	if (!isApprovedImageResult(receipt) || expires <= Date.now())
		throw new Error("IMAGE_RESULT_EXPIRED");
	const payload = Buffer.from(
		JSON.stringify({
			jobId: receipt.context.jobId,
			assetId: receipt.assetId,
			ownerId: requesterId,
			expires,
			disposition,
		}),
	).toString("base64url");
	const url = new URL("/api/media/original", process.env.NEXT_PUBLIC_SAAS_URL);
	url.searchParams.set("result", payload);
	url.searchParams.set("signature", signature(payload).toString("base64url"));
	return {
		assetId: receipt.assetId,
		url: url.toString(),
		expiresAt: new Date(expires).toISOString(),
		expiresIn: Math.max(1, Math.floor((expires - Date.now()) / 1_000)),
	};
}

export function verifyImageResultReadUrl(url: URL) {
	try {
		const value = url.searchParams.get("result") ?? "";
		const supplied = url.searchParams.get("signature") ?? "";
		if (!value || value.length > 2048 || !/^[\w-]{43}$/.test(supplied)) return null;
		if (!timingSafeEqual(Buffer.from(supplied, "base64url"), signature(value))) return null;
		const grant = JSON.parse(Buffer.from(value, "base64url").toString()) as {
			jobId: string;
			assetId: string;
			ownerId: string;
			expires: number;
			disposition: "inline" | "attachment";
		};
		return Number.isSafeInteger(grant.expires) &&
			grant.expires > Date.now() &&
			grant.expires <= Date.now() + 300_000 &&
			[grant.jobId, grant.assetId, grant.ownerId].every(
				(id) => typeof id === "string" && /^[\w-]{1,128}$/.test(id),
			) &&
			["inline", "attachment"].includes(grant.disposition)
			? grant
			: null;
	} catch {
		return null;
	}
}

/** A stored output has its own current, signed access path. Consult the hub only
 * between confirmed provider acceptance and the first review commit. */
export async function earlyImagePreview(
	jobId: string,
	access: ResultAccess,
	needsPreview: (version: string, visibleUntil: number) => boolean,
	assetId?: string,
) {
	if (access.status === "SUCCEEDED" || !canUseImageResult(access, Date.now())) return;
	const receipt = await readImageResult(jobId, "approved").catch(() => null);
	if (
		!receipt ||
		receipt.context.jobId !== jobId ||
		(assetId && receipt.assetId !== assetId) ||
		!isCurrentImageResult(receipt, access)
	)
		return;
	const visibleUntil = Math.min(
		receipt.context.expiresAt,
		receipt.approvedAt! + 86_400_000,
		resultDeadline(access),
	);
	const contentVersion = imageResultEventId(receipt.assetId, receipt.submission.moderationTaskId);
	return {
		id: receipt.assetId,
		kind: "OUTPUT",
		mimeType: receipt.mimeType,
		byteSize: receipt.preparedIdentity?.bytes.toString() ?? "0",
		width: null,
		height: null,
		durationMillis: null,
		createdAt: new Date(receipt.approvedAt!).toISOString(),
		contentVersion,
		visibleUntil: new Date(visibleUntil).toISOString(),
		preview: needsPreview(contentVersion, visibleUntil)
			? signImageResultReadUrl(receipt, "inline", receipt.context.ownerId, visibleUntil)
			: null,
	};
}
