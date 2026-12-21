import { z } from "zod";

export const KIE_ZERO_COST_REJECTION_CODE = "PROVIDER_POLICY_REJECTED_NO_CHARGE";
/** Provider zero consumption and customer credit settlement are independent facts. */
export const KIE_CHARGED_POLICY_REJECTION_CODE = "PROVIDER_POLICY_REJECTED_CHARGED";
export const KIE_POLICY_REJECTION_BILLING_POLICY = "charge-quoted-credits-v1";
export const KIE_SENSITIVE_REJECTION_MESSAGE =
	"The input or output was flagged as sensitive. Please try again with different inputs.";
const KIE_OPENAI_REJECTION_MESSAGE =
	"Sorry, but the image we created may violate OpenAI's content policies.";
export const KIE_GOOGLE_REJECTION_MESSAGE =
	"No images found in AI response. The image was filtered out because it violated Google's Generative AI Prohibited Use policy.";
export const kiePolicyRejectionMessage = z.enum([
	KIE_SENSITIVE_REJECTION_MESSAGE,
	KIE_OPENAI_REJECTION_MESSAGE,
	KIE_GOOGLE_REJECTION_MESSAGE,
]);

export function isKiePolicyRejectionCode(code: string | null) {
	return code === KIE_ZERO_COST_REJECTION_CODE || code === KIE_CHARGED_POLICY_REJECTION_CODE;
}

// This is deliberately narrower than a generic 400/FAILED or providerCharged=false.
// Dashboard evidence is an audited administrator attestation, never a webhook assertion.
export const kieZeroCostRejectionEvidenceSchema = z
	.strictObject({
		version: z.literal(1),
		provider: z.literal("kie"),
		source: z.enum(["record-info", "dashboard-log"]),
		taskId: z.string().trim().min(1).max(512),
		model: z.string().trim().min(1).max(256).optional(),
		state: z.literal("fail"),
		failCode: z.enum(["400", "422"]),
		failMsg: kiePolicyRejectionMessage,
		consumptionField: z.enum(["creditsConsumed", "consumeCredits"]),
		consumedCredits: z.literal(0),
		outputCount: z.literal(0),
		observedAt: z.iso.datetime(),
	})
	.superRefine((value, context) => {
		// The two additional pairs were observed on authenticated GPT Image 2 edit records.
		const originalPair =
			value.failCode === "400" && value.failMsg === KIE_SENSITIVE_REJECTION_MESSAGE;
		const gptEditRetrieval =
			value.source === "record-info" && value.model === "gpt-image-2-image-to-image";
		const gptEditMessage =
			value.failCode === "422" ? KIE_SENSITIVE_REJECTION_MESSAGE : KIE_OPENAI_REJECTION_MESSAGE;
		const googleRejection =
			value.source === "record-info" &&
			value.model === "nano-banana-2-lite" &&
			value.failCode === "400" &&
			value.failMsg === KIE_GOOGLE_REJECTION_MESSAGE;
		if (
			!originalPair &&
			!googleRejection &&
			!(gptEditRetrieval && value.failMsg === gptEditMessage)
		) {
			context.addIssue({
				code: "custom",
				message: "Unsupported Kie rejection for this model and evidence source",
			});
		}
		if (
			(value.source === "record-info" && value.consumptionField !== "creditsConsumed") ||
			(value.source === "dashboard-log" &&
				(value.consumptionField !== "consumeCredits" || !value.model))
		)
			context.addIssue({
				code: "custom",
				message: "Evidence source and consumption field must agree",
			});
	});

export type KieZeroCostRejectionEvidence = z.infer<typeof kieZeroCostRejectionEvidenceSchema>;

/** Authenticated task outcome. Only a separate, validated policy receipt can authorize a charge. */
export const kieImageFailureSchema = z.strictObject({
	version: z.literal(1),
	source: z.literal("record-info"),
	taskId: z.string().min(1).max(512),
	model: z.string().min(1).max(256).optional(),
	state: z.literal("fail"),
	outputCount: z.literal(0),
	consumedCredits: z.number().finite().nonnegative().nullable(),
	observedAt: z.iso.datetime(),
});
export type KieImageFailure = z.infer<typeof kieImageFailureSchema>;

/** Historical snapshots may contain outputs rather than outputCount. Unknown shapes stay held. */
export function hasKieChargeOrOutputEvidence(snapshot: unknown): boolean {
	if (hasKieOutputEvidence(snapshot)) return true;
	const value = snapshot as Record<string, unknown> | null;
	return (
		value?.zeroCostRejectionConflict === true ||
		(value?.providerCharged !== undefined && value.providerCharged !== false)
	);
}

/** Preserve evidence of output separately from the running poll's provisional cost. */
export function hasKieOutputEvidence(snapshot: unknown): boolean {
	if (snapshot === null || snapshot === undefined) return false;
	if (typeof snapshot !== "object" || Array.isArray(snapshot)) return true;
	const value = snapshot as Record<string, unknown>;
	return (
		value.kieOutputConflict === true ||
		value.phaseCompletion !== undefined ||
		(value.providerCharged !== undefined && typeof value.providerCharged !== "boolean") ||
		(value.outputCount !== undefined && value.outputCount !== 0) ||
		(value.outputs !== undefined && (!Array.isArray(value.outputs) || value.outputs.length > 0))
	);
}

/** Reject unknown result shapes instead of treating an unrecognized output key as no output. */
export function isKieRejectionWithoutOutput(
	resultJson: unknown,
	taskId: string,
	failCode = "400",
	failMsg: string = KIE_SENSITIVE_REJECTION_MESSAGE,
): boolean {
	if (resultJson === null || resultJson === undefined || resultJson === "") return true;
	if (typeof resultJson !== "string") return false;
	try {
		const parsed = z
			.strictObject({
				code: z.literal(Number(failCode)).optional(),
				task_id: z.literal(taskId).optional(),
				message: z.literal(failMsg).optional(),
				resultUrls: z.array(z.never()).optional(),
			})
			.safeParse(JSON.parse(resultJson));
		return parsed.success;
	} catch {
		return false;
	}
}
