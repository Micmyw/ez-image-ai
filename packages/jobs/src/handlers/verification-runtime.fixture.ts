import type {
	VerificationEvidence,
	leaseVerificationAttempt,
	commitVerificationAttempt,
} from "@repo/database";

/** In-memory writes for the runtime policy tests. The PostgreSQL tests exercise
 * locking, immutable evidence and the real atomic SQL. */
type Store = {
	mediaAsset: { update(input: { data: Record<string, unknown> }): Promise<unknown> };
	assetModerationResult: { createMany(input: { data: VerificationEvidence }): Promise<unknown> };
	outboxEvent: {
		createMany(input: unknown): Promise<{ count: number }>;
		findUniqueOrThrow(input: unknown): Promise<{ id: string }>;
	};
};
export const verificationWrites = {
	leaseVerificationAttempt(
		tx: Store,
		asset: Parameters<typeof leaseVerificationAttempt>[1],
		claim: Parameters<typeof leaseVerificationAttempt>[2],
	) {
		return tx.mediaAsset.update({
			data: {
				verificationGeneration: Math.max(1, asset.verificationGeneration),
				verificationAttemptCount: asset.verificationAttemptCount + 1,
				verificationLeaseToken: claim.leaseToken,
				verificationLeasedUntil: claim.leasedUntil,
				verificationDeadlineAt: claim.deadlineAt,
				verificationProvider: claim.provider,
				verificationRuleVersion: claim.ruleVersion,
				verificationPolicyVersion: claim.policyVersion,
				verificationNextAttemptAt: null,
				verificationLastErrorCode: null,
			},
		});
	},
	async appendVerificationEvidence(tx: Store, data: VerificationEvidence) {
		await tx.assetModerationResult.createMany({ data });
	},
	async commitVerificationAttempt(
		tx: Store,
		data: VerificationEvidence,
		_token: string,
		action: Parameters<typeof commitVerificationAttempt>[3],
	) {
		await tx.assetModerationResult.createMany({ data });
		await tx.mediaAsset.update({
			data: {
				status:
					action.kind === "poll"
						? "VERIFYING"
						: data.status === "APPROVED"
							? "READY"
							: "QUARANTINED",
				verificationLeaseToken: null,
				verificationLeasedUntil: null,
				verificationNextAttemptAt: action.kind === "poll" ? action.retryAt : null,
			},
		});
		if (action.kind === "verdict") return { inserted: false, eventId: null };
		const dedupeKey = `media-asset-verify:${data.assetId}:g${data.verificationGeneration}:poll`;
		const event = { id: crypto.randomUUID(), dedupeKey, eventType: "MEDIA_ASSET_VERIFY" };
		const inserted = await tx.outboxEvent.createMany({ data: event, skipDuplicates: true });
		return {
			inserted: inserted.count === 1,
			eventId: (await tx.outboxEvent.findUniqueOrThrow({ where: { dedupeKey } })).id,
		};
	},
};

export function observedAsset(asset: object, copy = false) {
	return {
		...asset,
		phaseKey: null,
		workflowId: null,
		epoch: null,
		phaseOwnerCurrent: true,
		hasAccountInputCopy: copy,
		failureCount: 0,
		previousReviewId: null,
		previousLastErrorCode: null,
		previousLastFailureAt: null,
	};
}
