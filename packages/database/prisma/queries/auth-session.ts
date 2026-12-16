import { Prisma } from "#prisma-runtime-client";

import { db, getSnapshotReader } from "../client";
import type { Session, User } from "../generated/client";

// Better Auth inspects the generated client's scalar columns on first use.
// Its Prisma adapter skips relation fields. Expose exactly the same columns
// from generated metadata without opening a connection or starting the engine.
export function authDatabaseModel() {
	const columns: Pick<typeof Prisma, `${Prisma.ModelName}ScalarFieldEnum`> = Prisma;
	return {
		models: Object.fromEntries(
			Object.values(Prisma.ModelName).map((model) => [
				model,
				{
					fields: Object.keys(columns[`${model}ScalarFieldEnum`]).map((name) => ({
						name,
						kind: "scalar",
					})),
				},
			]),
		),
	};
}

export type AuthUser = Omit<
	User,
	"paymentsCustomerId" | "registrationAttribution" | "pvuvAnalyticsUntil"
>;
type SessionRow = Session &
	Omit<AuthUser, "createdAt" | "updatedAt" | "id"> & { userCreated: Date; userUpdated: Date };

// Only the website's request-scoped reader has this projection. No session,
// token, user or query result survives the call. A missing row stays missing.
export function readRequestSession(token: string) {
	const reader = getSnapshotReader();
	if (reader === db) return;
	return reader.$queryRaw<SessionRow[]>`
		SELECT s.id, s.token, s."expiresAt", s."createdAt", s."updatedAt", s."userId",
			s."ipAddress", s."userAgent", s."impersonatedBy", s."activeOrganizationId",
			u.name, u.email, u."emailVerified", u.image, u."createdAt" AS "userCreated",
			u."updatedAt" AS "userUpdated", u.role, u.banned, u."banReason", u."banExpires",
			u."twoFactorEnabled", u."isAnonymous", u."onboardingComplete", u.locale,
			u."lastActiveOrganizationId"
		FROM session s JOIN "user" u ON u.id=s."userId"
		WHERE s.token=${token}
	`.then(([row]) => {
		if (!row) return null;
		const {
			id,
			token,
			expiresAt,
			createdAt,
			updatedAt,
			userId,
			ipAddress,
			userAgent,
			impersonatedBy,
			activeOrganizationId,
			userCreated,
			userUpdated,
			...user
		} = row;
		return {
			id,
			token,
			expiresAt,
			createdAt,
			updatedAt,
			userId,
			ipAddress,
			userAgent,
			impersonatedBy,
			activeOrganizationId,
			user: { ...user, id: userId, createdAt: userCreated, updatedAt: userUpdated },
		};
	});
}
