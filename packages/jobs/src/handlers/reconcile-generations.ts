import type { ReconciliationDependencies } from "../contracts";

/** A recovery deadline is not evidence that the supplier rejected the request. */
export const UNCONFIRMED_SUBMISSION_RECOVERY_MS = 30 * 60_000;
export const UNCONFIRMED_SUBMISSION_RETRY_MS = 10 * 60_000;

export async function reconcileGenerations(
	input: { limit?: number; leaseSeconds?: number; attemptId?: string },
	dependencies: ReconciliationDependencies,
): Promise<{
	claimed: number;
	reconciled: number;
	outboxCommitted?: boolean;
	phaseOwnershipLost?: true;
	phaseOwner?: import("@repo/database").ImagePhaseOwner;
}> {
	if (input.attemptId !== undefined && !input.attemptId.trim()) {
		throw new Error("INVALID_GENERATION_ATTEMPT_ID");
	}
	const now = dependencies.now?.() ?? new Date();
	const leases = await dependencies.store.claimStale({
		limit: input.attemptId === undefined ? Math.min(Math.max(input.limit ?? 25, 1), 100) : 1,
		leaseSeconds: Math.min(Math.max(input.leaseSeconds ?? 60, 10), 300),
		now,
		...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
	});
	let reconciled = 0;
	let outboxCommitted: boolean | undefined = false;
	for (const lease of leases) {
		if (!lease.providerTaskId) {
			if (
				typeof lease.submissionAgeMs === "number" &&
				Number.isFinite(lease.submissionAgeMs) &&
				lease.submissionAgeMs >= UNCONFIRMED_SUBMISSION_RECOVERY_MS
			) {
				// Preserve the same attempt and its reservation until authenticated
				// recovery or an audited administrator decision resolves acceptance.
				await dependencies.store.markUncertainForManualReconciliation(lease);
				continue;
			}
			await dependencies.store.releaseReconciliationLease(
				lease,
				"SUBMISSION_UNCERTAIN_MANUAL_REPAIR",
				new Date(now.getTime() + UNCONFIRMED_SUBMISSION_RETRY_MS),
			);
			continue;
		}
		let adapter: ReturnType<ReconciliationDependencies["getProvider"]> | undefined;
		try {
			if (!lease.completion) adapter = dependencies.getProvider(lease.provider);
		} catch {
			await dependencies.store.markUncertainForManualReconciliation(
				lease,
				"PROVIDER_RECOVERY_UNAVAILABLE",
			);
			continue;
		}
		try {
			const snapshot =
				lease.completion?.snapshot ??
				(await adapter!.retrieve({
					providerTaskId: lease.providerTaskId,
					...(lease.providerModelId ? { providerModelId: lease.providerModelId } : {}),
					statusUrl: lease.statusUrl,
					resultUrl: lease.resultUrl,
				}));
			const result = lease.completion?.result ?? (await adapter!.normalizeResult(snapshot));
			const progress = await dependencies.store.recordReconciled(lease, snapshot, result);
			if (progress?.phaseOwnershipLost)
				return {
					claimed: leases.length,
					reconciled,
					outboxCommitted: false,
					phaseOwnershipLost: true,
					...(lease.phaseOwner ? { phaseOwner: lease.phaseOwner } : {}),
				};
			if (progress?.outboxCommitted) outboxCommitted = true;
			else if (progress === undefined && outboxCommitted !== true) outboxCommitted = undefined;
			reconciled += 1;
			if (snapshot.status === "QUEUED" || snapshot.status === "RUNNING") {
				try {
					await dependencies.schedulePolling?.(lease.attemptId);
				} catch {
					// Polling admission is best effort; do not rewrite a persisted observation.
				}
			}
		} catch {
			const ageBand = Math.max(1, Math.floor(lease.staleAgeMinutes / 15));
			const delayMinutes = Math.min(60, 2 ** Math.min(ageBand, 6));
			await dependencies.store.releaseReconciliationLease(
				lease,
				"RECONCILIATION_RETRY",
				new Date(now.getTime() + delayMinutes * 60_000),
			);
		}
	}
	return {
		claimed: leases.length,
		reconciled,
		...(outboxCommitted === undefined ? {} : { outboxCommitted }),
	};
}
