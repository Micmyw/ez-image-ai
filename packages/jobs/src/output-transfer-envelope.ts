import type { NormalizedResult, ProviderOutput } from "@repo/ai";
import { hasKieChargeOrOutputEvidence, hasKieOutputEvidence } from "@repo/config";
import {
	readProviderTerminalEvidence,
	type ProviderAttemptIdentity,
} from "@repo/config/provider-terminal-evidence";
import { decodedBase64ByteLength, isCanonicalBase64 } from "@repo/utils/lib/base64";

const MAX_OUTPUTS = 4;
const MAX_REMOTE_URL_LENGTH = 4_096;
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
const INLINE_IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

type TransferOutput =
	| { kind: "remote-url"; url: string }
	| { kind: "inline-base64"; mimeType: "image/jpeg" | "image/png" | "image/webp"; data: string };

export type OutputTransferEnvelope = {
	version: 1;
	outputs: TransferOutput[];
};

export function createOutputTransferEnvelope(
	mediaKind: "image" | "video",
	outputs: readonly ProviderOutput[],
): OutputTransferEnvelope | null {
	if (outputs.length === 0 || outputs.length > MAX_OUTPUTS) return null;
	let remainingBytes = MAX_INLINE_IMAGE_BYTES;
	const projected: TransferOutput[] = [];
	for (const output of outputs) {
		const transferOutput = projectOutput(mediaKind, output, remainingBytes);
		if (!transferOutput) return null;
		if (transferOutput.kind === "inline-base64")
			remainingBytes -= decodedBase64ByteLength(transferOutput.data);
		projected.push(transferOutput);
	}
	return { version: 1, outputs: projected };
}

export function parseOutputTransferEnvelope(
	mediaKind: "image" | "video",
	value: unknown,
): OutputTransferEnvelope | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	if (record.version !== 1 || !Array.isArray(record.outputs)) return null;
	return createOutputTransferEnvelope(mediaKind, record.outputs as ProviderOutput[]);
}

export function providerOutputsFromTransferEnvelope(
	mediaKind: "image" | "video",
	value: unknown,
): ProviderOutput[] {
	const envelope = parseOutputTransferEnvelope(mediaKind, value);
	return (
		envelope?.outputs.map((output) => ({
			...output,
			trust: "untrusted-transfer-candidate" as const,
		})) ?? []
	);
}

export function responseSnapshotForResult(
	result: Pick<
		NormalizedResult,
		| "outputs"
		| "providerCharged"
		| "confirmedTechnicalFailure"
		| "confirmedZeroCostRejection"
		| "confirmedKieFailure"
	>,
	previous?: ProviderAttemptIdentity & { responseSnapshot: unknown },
) {
	const prior =
		previous?.provider === "kie" &&
		previous.responseSnapshot &&
		typeof previous.responseSnapshot === "object" &&
		!Array.isArray(previous.responseSnapshot)
			? (previous.responseSnapshot as Record<string, unknown>)
			: null;
	const priorOutputCount = Math.max(
		typeof prior?.outputCount === "number" &&
			Number.isSafeInteger(prior.outputCount) &&
			prior.outputCount > 0
			? prior.outputCount
			: 0,
		Array.isArray(prior?.outputs) ? prior.outputs.length : 0,
	);
	const providerTerminalEvidence = previous
		? readProviderTerminalEvidence(prior?.providerTerminalEvidence, previous)
		: null;
	return {
		providerCharged: result.providerCharged || prior?.providerCharged === true,
		outputCount: Math.max(result.outputs.length, priorOutputCount),
		...(providerTerminalEvidence ? { providerTerminalEvidence } : {}),
		...(previous?.provider === "kie" && hasKieOutputEvidence(previous.responseSnapshot)
			? { kieOutputConflict: true }
			: {}),
		...(result.confirmedKieFailure ? { confirmedKieFailure: result.confirmedKieFailure } : {}),
		...(previous?.provider === "kie" && hasKieChargeOrOutputEvidence(previous.responseSnapshot)
			? { zeroCostRejectionConflict: true }
			: {}),
		...(result.confirmedTechnicalFailure ? { failureCode: result.confirmedTechnicalFailure } : {}),
		...(result.confirmedZeroCostRejection
			? { confirmedZeroCostRejection: result.confirmedZeroCostRejection }
			: {}),
	};
}

export function providerCostForResult(
	result: Pick<NormalizedResult, "providerCostMicros">,
	previous: { provider: string; providerCostMicros: bigint | null },
): bigint | undefined {
	if (result.providerCostMicros === null) return undefined;
	const incoming = BigInt(result.providerCostMicros);
	return previous.provider === "kie" &&
		previous.providerCostMicros !== null &&
		previous.providerCostMicros > incoming
		? previous.providerCostMicros
		: incoming;
}

function projectOutput(
	mediaKind: "image" | "video",
	output: unknown,
	remainingBytes: number,
): TransferOutput | null {
	if (!output || typeof output !== "object") return null;
	const record = output as Record<string, unknown>;
	if (record.kind === "remote-url") {
		const url = safeRemoteUrl(record.url);
		return url ? { kind: "remote-url", url } : null;
	}
	if (record.kind !== "inline-base64" || mediaKind !== "image") return null;
	if (
		typeof record.mimeType !== "string" ||
		!INLINE_IMAGE_MIME_TYPES.has(record.mimeType) ||
		!isCanonicalBase64(record.data, remainingBytes)
	) {
		return null;
	}
	return {
		kind: "inline-base64",
		mimeType: record.mimeType as "image/jpeg" | "image/png" | "image/webp",
		data: record.data,
	};
}

function safeRemoteUrl(value: unknown): string | null {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_REMOTE_URL_LENGTH)
		return null;
	if (value !== value.trim()) return null;
	try {
		const parsed = new URL(value);
		if (
			parsed.protocol !== "https:" ||
			!parsed.hostname ||
			parsed.username ||
			parsed.password ||
			parsed.port ||
			parsed.hash
		) {
			return null;
		}
		return value;
	} catch {
		return null;
	}
}
