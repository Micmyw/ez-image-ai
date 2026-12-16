import { Prisma } from "#prisma-runtime-client";

import { getRequestSqlDatabase } from "../client";
import type { Session } from "../generated/client";
import type { AuthUser } from "./auth-session";

const userFields = Prisma.sql`id,name,email,"emailVerified",image,"createdAt","updatedAt",role,banned,"banReason",
    "banExpires","onboardingComplete",locale,"twoFactorEnabled","lastActiveOrganizationId","isAnonymous"`;

function check(valid: boolean): asserts valid {
	if (!valid) throw new Error("GUEST_PRINCIPAL_INVALID");
}

function exactFields(data: object, fields: string[]) {
	return (
		fields.length === Object.keys(data).length && fields.every((key) => Object.hasOwn(data, key))
	);
}

// Prisma stores these columns as UTC timestamps without a time zone.
function utc(date: Date | string) {
	check(date instanceof Date && Number.isFinite(date.getTime()));
	return Prisma.sql`${date}::timestamptz AT TIME ZONE 'UTC'`;
}

/** Storage for the three model calls made by Better Auth's anonymous plugin.
 * The adapter still applies defaults and hooks, generates the token and issues
 * cookies. A lease-bound user can never select or create a registered identity. */
export function anonymousBootstrapModels(email: string) {
	check(/^guest-[0-9a-f]{48}@anonymous\.invalid$/.test(email));
	const sql = getRequestSqlDatabase();
	return {
		user: {
			async create({ data, select }: { data: Prisma.UserCreateInput; select?: unknown }) {
				check(
					!select &&
						exactFields(data, [
							"name",
							"email",
							"emailVerified",
							"createdAt",
							"updatedAt",
							"role",
							"banned",
							"isAnonymous",
							"twoFactorEnabled",
						]) &&
						typeof data.name === "string" &&
						data.email === email &&
						data.isAnonymous === true &&
						data.emailVerified === false &&
						data.role === "user" &&
						data.banned === false &&
						data.twoFactorEnabled === false,
				);
				const [user] = await sql.$queryRaw<AuthUser[]>`
                    INSERT INTO "user" (id,name,email,"emailVerified","createdAt","updatedAt",role,banned,"twoFactorEnabled","isAnonymous")
                    VALUES (gen_random_uuid()::text,${data.name},${email},false,${utc(data.createdAt)},${utc(data.updatedAt)},'user',false,false,true)
                    RETURNING ${userFields}`;
				check(!!user);
				return user;
			},
			async findFirst({
				where,
				select,
			}: {
				where: { id?: { equals?: string } };
				select?: unknown;
			}) {
				const id = where.id?.equals;
				check(
					!select &&
						!!id &&
						exactFields(where, ["id"]) &&
						!!where.id &&
						exactFields(where.id, ["equals"]),
				);
				const [user] = await sql.$queryRaw<AuthUser[]>`
                    SELECT ${userFields} FROM "user"
                    WHERE id=${id} AND email=${email} AND "isAnonymous" IS TRUE`;
				return user ?? null;
			},
		},
		session: {
			async create({
				data,
				select,
			}: {
				data: Prisma.SessionUncheckedCreateInput;
				select?: unknown;
			}) {
				check(
					!select &&
						exactFields(data, [
							"expiresAt",
							"token",
							"createdAt",
							"updatedAt",
							"ipAddress",
							"userAgent",
							"userId",
							"activeOrganizationId",
						]) &&
						!!data.userId &&
						!!data.token &&
						data.activeOrganizationId === null,
				);
				const [session] = await sql.$queryRaw<Session[]>`
                    INSERT INTO session (id,token,"userId","ipAddress","userAgent","createdAt","updatedAt","expiresAt")
                    SELECT gen_random_uuid()::text,${data.token},id,${data.ipAddress},${data.userAgent},
                        ${utc(data.createdAt)},${utc(data.updatedAt)},${utc(data.expiresAt)}
                    FROM "user" WHERE id=${data.userId} AND email=${email} AND "isAnonymous" IS TRUE
                        AND banned IS FALSE AND role='user' AND "twoFactorEnabled" IS FALSE
                        AND "emailVerified" IS FALSE AND "lastActiveOrganizationId" IS NULL
                        AND ${utc(data.expiresAt)} > (clock_timestamp() AT TIME ZONE 'UTC')
                    FOR UPDATE
                    RETURNING id,token,"userId","ipAddress","userAgent","createdAt","updatedAt","expiresAt",
                        "activeOrganizationId","impersonatedBy"`;
				check(!!session);
				return session;
			},
		},
	};
}
