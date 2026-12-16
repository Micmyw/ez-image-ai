import type { db } from "../client";
import { guestTrialEntitlement } from "../schema/postgres";

type Client = Parameters<Parameters<typeof db.transaction>[0]>[0];
export function guestEntitlementSubjects(input: { ownerId: string; browserSubjectHash?: string }) {
	return [
		`owner:${input.ownerId}`,
		...(input.browserSubjectHash ? [`browser:${input.browserSubjectHash}`] : []),
	].sort();
}

/** Same caller-owned sorted subject locks and atomic job/funding transaction as Prisma. */
export async function reserveGuestLifetimeEntitlement(
	input: { ownerId: string; browserSubjectHash: string; trialId: string; jobId: string; now: Date },
	tx: Client,
) {
	for (const subjectKey of guestEntitlementSubjects(input)) {
		await tx.insert(guestTrialEntitlement).values({
			subjectKey,
			trialId: input.trialId,
			reservedJobId: input.jobId,
			createdAt: input.now,
		});
	}
}
