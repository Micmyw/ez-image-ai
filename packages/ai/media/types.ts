import type {
	KieImageFailure,
	KieZeroCostRejectionEvidence,
	TechnicalGenerationFailureCode,
} from "@repo/config";

import type { MediaModelInput } from "./catalog/schemas";

export type ProviderKey = "replicate" | "fal" | "kie" | "gemini" | "openrouter";
export type ProviderTaskStatus =
	| "UNKNOWN"
	| "QUEUED"
	| "RUNNING"
	| "SUCCEEDED"
	| "FAILED"
	| "CANCELED";
export type SubmissionOutcome = "accepted" | "rejected" | "uncertain";

export interface ResolvedMediaAsset {
	assetId: string;
	transferUrl: string;
	/** Inspection metadata from the checksum-bound private asset, never browser input. */
	byteSize?: number;
	width?: number | null;
	height?: number | null;
	mimeType?: string;
}
export type ProviderExecutionInput =
	| Extract<MediaModelInput, { kind: "text-to-image" | "text-to-video" }>
	| (Omit<
			Extract<MediaModelInput, { kind: "image-to-image" }>,
			"sourceAssetId" | "referenceAssetId"
	  > & {
			sourceAsset: ResolvedMediaAsset;
			referenceAsset?: ResolvedMediaAsset;
	  })
	| (Omit<Extract<MediaModelInput, { kind: "image-to-video" }>, "sourceAssetId"> & {
			sourceAsset: ResolvedMediaAsset;
	  });

export interface ProviderSubmitInput {
	attemptId: string;
	providerModelId: string;
	input: ProviderExecutionInput;
	webhookUrl?: string;
}
export interface SubmissionUncertainty {
	classification: "ambiguous_http" | "malformed_2xx" | "transport";
	phase: "post_send";
	statusCode?: number;
}

interface ProviderSubmissionBase {
	providerTaskId?: string;
	status: ProviderTaskStatus;
	idempotency: { key?: string; providerSupported: boolean; replayed: boolean };
	snapshot?: ProviderTaskSnapshot;
	reconciliation: {
		submissionToken: string;
		statusUrl?: string;
		resultUrl?: string;
	};
}
export type ProviderSubmission =
	| (ProviderSubmissionBase & {
			/** Accepted may proceed to provider polling or finalization. */
			outcome: "accepted";
			failure?: never;
			uncertainty?: never;
	  })
	| (ProviderSubmissionBase & {
			/** Rejected may fail over only when its provider failure is retryable. */
			outcome: "rejected";
			failure: ProviderFailure;
			uncertainty?: never;
	  })
	| (ProviderSubmissionBase & {
			/** Uncertain submissions must reconcile and retain only bounded recovery evidence. */
			outcome: "uncertain";
			failure?: ProviderFailure;
			uncertainty: SubmissionUncertainty;
	  });
export interface ProviderRetrieveInput {
	/** Frozen on the server attempt, never supplied by the callback. */
	providerModelId?: string;
	providerTaskId: string;
	statusUrl?: string;
	resultUrl?: string;
}
export interface ProviderCancelInput {
	providerTaskId: string;
	idempotencyKey: string;
}
export interface ProviderCancelResult {
	status: ProviderTaskStatus;
	canceled: boolean;
	noCharge: boolean;
	retryable: boolean;
}
export interface ProviderFailure {
	code: string;
	message: string;
	retryable: boolean;
	/** Set by the HTTP submission adapter, never read from response/callback JSON. */
	messageOrigin?: "provider-response";
}
export interface ProviderTaskSnapshot {
	providerTaskId: string;
	status: ProviderTaskStatus;
	progress?: number;
	raw: unknown;
	/** Attached by authenticated retrieval, never derived from provider callback JSON. */
	retrieval?: {
		providerModelId?: string;
		source:
			| "kie-record-info"
			| "kie-veo-record-info"
			| "kie-legacy-record-info"
			| "fal-status"
			| "replicate-prediction";
		observedAt: string;
	};
}
export type ProviderOutput =
	| { kind: "remote-url"; url: string; trust: "untrusted-transfer-candidate" }
	| {
			kind: "inline-base64";
			mimeType: string;
			data: string;
			trust: "untrusted-transfer-candidate";
	  };
export interface NormalizedResult {
	outputs: ProviderOutput[];
	progress: number | null;
	providerCostMicros: number | null;
	failure: ProviderFailure | null;
	retryable: boolean;
	providerCharged: boolean;
	/** Only set for a validated terminal task failure, never a transport timeout. */
	confirmedTechnicalFailure?: TechnicalGenerationFailureCode;
	confirmedKieFailure?: KieImageFailure;
	confirmedZeroCostRejection?: KieZeroCostRejectionEvidence;
}
export interface VerifiedProviderEvent {
	eventId: string;
	providerTaskId: string;
	status: ProviderTaskStatus;
	receivedAt: Date;
	providerOccurredAt?: Date;
	providerSequence?: bigint;
}
