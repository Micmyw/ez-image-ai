import type { JobPayload, SettlementDependencies } from "../contracts";

export function settleGeneration({ jobId }: JobPayload, { store }: SettlementDependencies) {
	return store.settleForJob(jobId);
}
