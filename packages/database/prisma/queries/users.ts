import type { z } from "zod";

import { Prisma as RuntimePrisma } from "#prisma-runtime-client";

import { db, getRequestSqlDatabase } from "../client";
import type { Prisma } from "../generated/client";
import type { UserSchema } from "../zod";

export async function getUsers({
	limit,
	offset,
	query,
}: {
	limit: number;
	offset: number;
	query?: string;
}) {
	return await db.user.findMany({
		where: query
			? {
					OR: [
						{
							name: {
								contains: query,
								mode: "insensitive",
							},
						},
						{
							email: {
								contains: query,
								mode: "insensitive",
							},
						},
					],
				}
			: undefined,
		take: limit,
		skip: offset,
	});
}

export async function countAllUsers({ query }: { query?: string }) {
	return await db.user.count({
		where: query
			? {
					OR: [
						{
							name: {
								contains: query,
								mode: "insensitive",
							},
						},
						{
							email: {
								contains: query,
								mode: "insensitive",
							},
						},
					],
				}
			: undefined,
	});
}

export async function getUserById(id: string) {
	return await db.user.findUnique({
		where: {
			id,
		},
	});
}

export async function setPvuvAnalyticsConsent(userId: string, until: Date | null) {
	// Serialize even a repeated withdrawal with concurrent consent changes,
	// then skip the physical update when the recorded deadline is identical.
	await getRequestSqlDatabase().$executeRaw`
		WITH account AS (
			SELECT id, "pvuvAnalyticsUntil" FROM "user"
			WHERE id=${userId} AND "isAnonymous"=false FOR NO KEY UPDATE
		)
		UPDATE "user" u SET "pvuvAnalyticsUntil"=${until}::timestamptz
		FROM account a WHERE u.id=a.id AND a."pvuvAnalyticsUntil" IS DISTINCT FROM ${until}::timestamptz`;
}

export async function hasPvuvAnalyticsConsent(
	userId: string,
	now = new Date(),
	client: Prisma.TransactionClient = db,
) {
	return !!(await client.user.findFirst({
		where: { id: userId, isAnonymous: false, pvuvAnalyticsUntil: { gt: now } },
		select: { id: true },
	}));
}

/** Persist only a server-sanitized registration snapshot; later visits cannot replace it. */
export async function setUserRegistrationAttributionOnce(
	userId: string,
	snapshot: Prisma.InputJsonObject,
	client: Prisma.TransactionClient = db,
): Promise<boolean> {
	const changed = await client.user.updateMany({
		where: {
			id: userId,
			isAnonymous: false,
			registrationAttribution: { equals: RuntimePrisma.DbNull },
		},
		data: { registrationAttribution: snapshot },
	});
	return changed.count === 1;
}

export async function getUserByEmail(email: string) {
	return await db.user.findUnique({
		where: {
			email,
		},
	});
}

export async function createUser({
	email,
	name,
	role,
	emailVerified,
	onboardingComplete,
}: {
	email: string;
	name: string;
	role: "admin" | "user";
	emailVerified: boolean;
	onboardingComplete: boolean;
}) {
	return await db.user.create({
		data: {
			email,
			name,
			role,
			emailVerified,
			onboardingComplete,
			createdAt: new Date(),
			updatedAt: new Date(),
		},
	});
}

export async function getAccountById(id: string) {
	return await db.account.findUnique({
		where: {
			id,
		},
	});
}

export async function createUserAccount({
	userId,
	providerId,
	accountId,
	hashedPassword,
}: {
	userId: string;
	providerId: string;
	accountId: string;
	hashedPassword?: string;
}) {
	return await db.account.create({
		data: {
			userId,
			accountId,
			providerId,
			password: hashedPassword,
			createdAt: new Date(),
			updatedAt: new Date(),
		},
	});
}

export async function updateUser(user: Partial<z.infer<typeof UserSchema>> & { id: string }) {
	// Profile/admin updates cannot replace the write-once acquisition snapshot.
	const {
		registrationAttribution: _registrationAttribution,
		pvuvAnalyticsUntil: _pvuv,
		...mutableUser
	} = user;
	return await db.user.update({
		where: {
			id: user.id,
		},
		data: mutableUser,
	});
}
