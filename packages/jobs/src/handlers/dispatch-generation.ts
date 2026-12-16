import { MediaProviderError, type ProviderSubmission } from "@repo/ai";
import { sanitizeProviderDiagnosticMessage } from "@repo/config/provider-diagnostics";

import type { DispatchContinuation, DispatchDependencies, DispatchJobPayload } from "../contracts";

export async function dispatchGeneration(
	payload: DispatchJobPayload,
	dependencies: DispatchDependencies,
): Promise<{
	outcome: "SKIPPED" | "DEFERRED" | "SUBMITTED" | "RECONCILE" | "REJECTED" | "RECOVERY_REQUIRED";
	retryAfterMs?: number;
	continuation?: DispatchContinuation;
	phaseOwnershipLost?: true;
	phaseOwner?: import("@repo/database").ImagePhaseOwner;
}> {
	const generationEnabled =
		dependencies.isGenerationEnabled?.() ?? process.env.MEDIA_GENERATION_ENABLED === "true";
	if (!generationEnabled) {
		throw new Error("MEDIA_GENERATION_DISABLED");
	}
	const claim = await dependencies.store.claimDispatch(payload);
	if (!claim) return { outcome: "SKIPPED" };
	if ("phaseOwnershipLost" in claim) return { outcome: "SKIPPED", ...claim };
	if ("deferred" in claim) {
		return {
			outcome: "DEFERRED",
			retryAfterMs: claim.retryAfterMs,
			continuation: claim.continuation,
		};
	}
	if (claim.serviceClass === "GUEST_SLOW" && claim.attemptNumber !== 1) {
		throw new Error("GUEST_ATTEMPT_LIMIT_EXCEEDED");
	}
	let adapter;
	try {
		adapter = dependencies.getProvider(claim.provider);
	} catch {
		const held = await dependencies.store.recordProviderAdapterUnavailable(
			claim.attemptId,
			claim.phaseOwner,
		);
		return { outcome: "RECOVERY_REQUIRED", ...held };
	}
	let submission: ProviderSubmission | undefined;
	try {
		if ((await dependencies.store.consumeSubmissionPermit(claim)) !== true)
			return {
				outcome: "SKIPPED",
				phaseOwnershipLost: true,
				...(claim.phaseOwner ? { phaseOwner: claim.phaseOwner } : {}),
			};
		submission = await adapter.submit({
			attemptId: claim.attemptId,
			providerModelId: claim.providerModelId,
			input: claim.input,
			webhookUrl: claim.webhookUrl,
		});
		if (submission.outcome === "uncertain") {
			const held = await dependencies.store.recordUncertainSubmission(
				claim.attemptId,
				uncertaintyEvidenceFromSubmission(submission),
				claim.phaseOwner,
			);
			return { outcome: "RECONCILE", ...held };
		}
		if (submission.outcome === "rejected") {
			if (!submission.failure)
				throw new Error("Rejected provider submission omitted its failure evidence");
			const held = await dependencies.store.recordRejectedSubmission(
				claim.attemptId,
				submission.failure,
				claim.phaseOwner,
			);
			return { outcome: "REJECTED", ...held };
		}
		const result =
			submission.status === "SUCCEEDED" && submission.snapshot
				? await adapter.normalizeResult(submission.snapshot)
				: undefined;
		const continuation = await dependencies.store.recordSubmission(
			claim.attemptId,
			submission,
			result,
			claim.phaseOwner,
		);
		return "phaseOwnershipLost" in continuation
			? { outcome: "SUBMITTED", ...continuation }
			: { outcome: "SUBMITTED", continuation };
	} catch (error) {
		// A parsing or commit failure cannot turn a confirmed acceptance into
		// a rejection. Retain the original task for query-only recovery.
		if (submission?.outcome === "accepted") {
			const held = await dependencies.store.recordUncertainSubmission(
				claim.attemptId,
				uncertaintyEvidenceFromSubmission(submission),
				claim.phaseOwner,
			);
			return { outcome: "RECONCILE", ...held };
		}
		if (
			error instanceof MediaProviderError &&
			error.code !== "HTTP_ERROR" &&
			error.code !== "MALFORMED_PROVIDER_RESPONSE"
		) {
			const held = await dependencies.store.recordRejectedSubmission(
				claim.attemptId,
				{
					code: error.code,
					message: error.message,
					retryable: error.retryable,
				},
				claim.phaseOwner,
			);
			return { outcome: "REJECTED", ...held };
		}
		const held = await dependencies.store.recordUncertainSubmission(
			claim.attemptId,
			{
				classification:
					error instanceof MediaProviderError && error.code === "MALFORMED_PROVIDER_RESPONSE"
						? "malformed_2xx"
						: "transport",
				phase: "post_send",
				...(error instanceof MediaProviderError
					? {
							failure: {
								code: error.code,
								message:
									sanitizeProviderDiagnosticMessage(error.message) ?? "Provider request failed",
								retryable: error.retryable,
							},
						}
					: {}),
			},
			claim.phaseOwner,
		);
		return { outcome: "RECONCILE", ...held };
	}
}

function uncertaintyEvidenceFromSubmission(
	submission: Extract<ProviderSubmission, { outcome: "uncertain" | "accepted" }>,
) {
	return {
		...(submission.outcome === "uncertain"
			? submission.uncertainty
			: { classification: "transport" as const, phase: "post_send" as const }),
		...(submission.providerTaskId ? { providerTaskId: submission.providerTaskId } : {}),
		providerStatus: submission.status,
		...(submission.reconciliation.statusUrl
			? { statusUrl: submission.reconciliation.statusUrl }
			: {}),
		...(submission.reconciliation.resultUrl
			? { resultUrl: submission.reconciliation.resultUrl }
			: {}),
		...(submission.reconciliation.submissionToken
			? { submissionToken: submission.reconciliation.submissionToken }
			: {}),
		providerIdempotencySupported: submission.idempotency.providerSupported,
		...(submission.outcome === "uncertain" && submission.failure
			? { failure: submission.failure }
			: {}),
	};
}
