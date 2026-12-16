import { Prisma } from "#prisma-runtime-client";

type GuestIdentity = { ownerId: string; browserSubjectHash?: string };

export function guestEntitlementSubjects(input: GuestIdentity) {
	return [
		`owner:${input.ownerId}`,
		...(input.browserSubjectHash ? [`browser:${input.browserSubjectHash}`] : []),
	].sort();
}

/** Check before calling external services and again under the issuance locks. */
export function guestTrialUsedSql(input: GuestIdentity) {
	return Prisma.sql`(EXISTS (SELECT 1 FROM "guest_trial_entitlement" WHERE "subjectKey"=ANY(${guestEntitlementSubjects(input)}::text[]))
		OR EXISTS (SELECT 1 FROM "guest_media_trial" WHERE "ownerId"=${input.ownerId}))`;
}
