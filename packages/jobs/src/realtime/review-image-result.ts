import { createHash } from "node:crypto";

import { createConfiguredImageSafetyAdapter } from "@repo/ai/media/moderation/configured";
import {
	MEDIA_VERIFICATION_RULE_VERSION,
	MEDIA_VERIFICATION_POLICY_VERSION,
	type MediaSafetyAdapter,
} from "@repo/ai/media/moderation/types";
import {
	isApprovedImageResult,
	isGuestImageResultTechnicalFailure,
	isInvalidImageResultMedia,
	isTerminalImageResult,
	type ImageResultContext,
	type ImageResultReceipt,
} from "@repo/config/image-result";
import { prepareProviderImageModeration } from "@repo/storage/lib/image-moderation-input";

import { providerCdnAllowlist } from "../provider-output-policy";
import { imageResultAssetId, claimImageResultQuery, writeImageResult } from "./image-result";

type Options = {
	environment?: NodeJS.ProcessEnv;
	safety?: MediaSafetyAdapter;
	prepare?: typeof prepareProviderImageModeration;
	write?: typeof writeImageResult;
	wait?: (ms: number) => Promise<void>;
	now?: () => number;
	forceThumbnail?: boolean;
	priorReview?: ImageResultReceipt["priorReview"];
};

export function resultMimeType(
	context: ImageResultContext,
	url: string,
): ImageResultReceipt["mimeType"] {
	const suffix = /\.(png|jpe?g|webp|gif|svg)$/i.exec(new URL(url).pathname)?.[1]?.toLowerCase();
	const format = suffix === "jpg" ? "jpeg" : (suffix ?? context.format);
	return format === "svg" ? "image/svg+xml" : (`image/${format}` as ImageResultReceipt["mimeType"]);
}

/** First external operation for ordinary rasters is SeeAPI POST. No DB, hub read,
 * source GET/HEAD, byte digest or R2 operation is allowed before that submission. */
export async function submitImageResult(
	context: ImageResultContext,
	completion: ImageResultReceipt["completion"],
	options: Options & { technicalRetry?: ImageResultReceipt } = {},
) {
	const retry = options.technicalRetry;
	const environment = options.environment ?? process.env;
	const now = options.now ?? Date.now;
	if (
		context.expiresAt <= now() ||
		context.providerModelId !== completion.providerModelId ||
		!providerCdnAllowlist(environment).includes(new URL(completion.outputUrl).hostname)
	)
		throw new Error("IMAGE_RESULT_CONTEXT_INVALID");
	const safety = options.safety ?? createConfiguredImageSafetyAdapter(environment);
	if (!safety.submitImage) throw new Error("IMAGE_REVIEW_UNAVAILABLE");
	const assetId = imageResultAssetId(context.jobId, context.attemptId);
	const mimeType = resultMimeType(context, completion.outputUrl);
	const prepared =
		!options.forceThumbnail && ["image/png", "image/jpeg"].includes(mimeType)
			? undefined
			: await (options.prepare ?? prepareProviderImageModeration)({
					url: completion.outputUrl,
					mimeType,
					allowedHosts: providerCdnAllowlist(environment),
					...(context.frameCount ? { expectedGifFrameCount: context.frameCount } : {}),
				});
	if (
		retry &&
		(!prepared ||
			prepared.checksum !== retry.preparedIdentity?.checksum ||
			prepared.bytes !== retry.preparedIdentity?.bytes ||
			context.expiresAt <= now())
	)
		return { receipt: retry, created: false };
	// SeeAPI owns the idempotency fence. Identical callback retries send the same body/key.
	// This is explicitly a request key, NOT an image checksum.
	const reviewInput = prepared ? ("thumbnail" as const) : ("provider-url" as const);
	const key = `output-url-${createHash("sha256")
		.update(
			JSON.stringify([
				assetId,
				completion.outputUrl,
				MEDIA_VERIFICATION_RULE_VERSION,
				reviewInput,
				...(retry ? ["guest-technical-retry-v1", retry.submission.moderationTaskId] : []),
			]),
		)
		.digest("hex")}`;
	const submission = await safety.submitImage({
		assetUrl: prepared?.assetUrl ?? completion.outputUrl,
		ruleVersion: MEDIA_VERIFICATION_RULE_VERSION,
		idempotencyKey: key,
	});
	if (retry?.submission.moderationTaskId === submission.moderationTaskId)
		throw new Error("IMAGE_REVIEW_RETRY_IDENTITY_INVALID");
	if (submission.idempotency.key !== key || !submission.idempotency.providerSupported)
		throw new Error("IMAGE_REVIEW_IDEMPOTENCY_INVALID");
	const receipt: ImageResultReceipt = {
		context,
		completion,
		assetId,
		mimeType,
		submission,
		reviewInput,
		policyVersion: MEDIA_VERIFICATION_POLICY_VERSION,
		...(options.priorReview ? { priorReview: options.priorReview } : {}),
		nextQueryAt: now() + Math.max(2_000, submission.retryAfterMs ?? 0),
		...(prepared
			? { preparedIdentity: { checksum: prepared.checksum, bytes: prepared.bytes } }
			: {}),
		...(submission.completedDecision ? { decision: submission.completedDecision } : {}),
	};
	if (receipt.decision?.decision === "ALLOW") receipt.approvedAt = now();
	return (options.write ?? writeImageResult)(receipt);
}

/** Query-only recovery is shared by the short request and the durable image Workflow. */
export async function pollImageResult(
	receipt: ImageResultReceipt,
	options: Options & { maximumQueries?: number; claim?: typeof claimImageResultQuery } = {},
): Promise<ImageResultReceipt> {
	const now = options.now ?? Date.now;
	const wait =
		options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	if (receipt.policyVersion !== MEDIA_VERIFICATION_POLICY_VERSION)
		throw new Error("IMAGE_REVIEW_POLICY_CHANGED");
	const deadline = now() + 15_000;
	const convert = (invalid: ImageResultReceipt) =>
		submitImageResult(invalid.context, invalid.completion, {
			...options,
			forceThumbnail: true,
			priorReview: {
				moderationTaskId: invalid.submission.moderationTaskId,
				idempotencyKey: invalid.submission.idempotency.key,
				decision: invalid.decision!,
			},
		});
	const retryTechnicalFailure = (failed: ImageResultReceipt) =>
		submitImageResult(failed.context, failed.completion, {
			...options,
			forceThumbnail: true,
			technicalRetry: failed,
			priorReview: {
				moderationTaskId: failed.submission.moderationTaskId,
				idempotencyKey: failed.submission.idempotency.key,
				decision: failed.decision!,
			},
		});
	const recover = async (current: ImageResultReceipt) => {
		if (current.context.expiresAt <= now()) return current;
		if (isInvalidImageResultMedia(current)) return (await convert(current)).receipt;
		if (!current.priorReview && isGuestImageResultTechnicalFailure(current))
			return (await retryTechnicalFailure(current)).receipt;
		return current;
	};
	receipt = await recover(receipt);
	if (isTerminalImageResult(receipt)) return receipt;
	const safety =
		options.safety ?? createConfiguredImageSafetyAdapter(options.environment ?? process.env);
	if (!safety.retrieveImage) throw new Error("IMAGE_REVIEW_UNAVAILABLE");
	const claim = options.claim ?? claimImageResultQuery;
	for (let query = 0; query < (options.maximumQueries ?? 15); query++) {
		if (isTerminalImageResult(receipt)) break;
		if (receipt.context.expiresAt <= now()) break;
		const delay = Math.max(0, receipt.nextQueryAt - now());
		if (now() + delay > deadline) break;
		if (delay) await wait(delay);
		if (receipt.context.expiresAt <= now() || now() > deadline) break;
		// A retrieval-only result already has a single database verification lease.
		// A callback result can also have a separate, live callback polling it.
		if (receipt.completion.source === "kie-image-success-callback") {
			const requestedAt = now();
			const current = await claim(receipt);
			if (current) {
				receipt = await recover(current);
				if (!isTerminalImageResult(receipt) && receipt.nextQueryAt <= now()) await wait(1_000);
				continue;
			}
			// Honour a grant acquired at the end of this polling window only
			// while its 16s lease can still cover the entire 15s provider timeout.
			if (receipt.context.expiresAt <= now() || now() - requestedAt >= 1_000) break;
		}
		const decision = await safety.retrieveImage({
			moderationTaskId: receipt.submission.moderationTaskId,
			ruleVersion: receipt.submission.ruleVersion,
			assetUrl: "",
		});
		receipt = {
			...receipt,
			decision,
			nextQueryAt: now() + Math.max(1_000, decision.retryAfterMs ?? 0),
		};
		if (decision.decision === "ALLOW") receipt.approvedAt = now();
		// Complete, authenticated ALLOW is the only publishing authority.
		if (decision.decision === "ALLOW" && !isApprovedImageResult(receipt, now()))
			throw new Error("IMAGE_REVIEW_INVALID_APPROVAL");
		receipt = (await (options.write ?? writeImageResult)(receipt)).receipt;
		receipt = await recover(receipt);
	}
	return receipt;
}
