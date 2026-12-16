import { createHmac, randomUUID } from "node:crypto";

import { anonymousBootstrapModels } from "@repo/database/auth";
import {
	createLazyDatabaseClient,
	createRuntimeDatabaseClient,
	createSnapshotReader,
	runWithDatabaseClient,
} from "@repo/database/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { assertSafeTestDatabaseUrl } from "../test-support/database";
import { runAnonymousBootstrapIdentity } from "./anonymous-boundary";

const secret = "isolated-editor-session-integration-check-only";
const url = assertSafeTestDatabaseUrl();
const client = createRuntimeDatabaseClient(url);
const userId = randomUUID();
const token = randomUUID();
let auth: typeof import("../auth").auth;

beforeAll(async () => {
	vi.stubEnv("BETTER_AUTH_SECRET", secret);
	vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "http://localhost:3000");
	({ auth } = await import("../auth"));
	const now = new Date();
	await client.user.create({
		data: {
			id: userId,
			name: "Editor",
			email: `${userId}@example.invalid`,
			emailVerified: true,
			createdAt: now,
			updatedAt: now,
			onboardingComplete: true,
			lastActiveOrganizationId: "last-org",
			banned: false,
			banReason: "appeal",
			banExpires: now,
			role: "admin",
			twoFactorEnabled: true,
			paymentsCustomerId: "private-customer",
			registrationAttribution: { private: true },
			pvuvAnalyticsUntil: now,
			locale: "de",
			image: "private-image",
		},
	});
	await client.session.create({
		data: {
			id: randomUUID(),
			userId,
			token,
			createdAt: now,
			updatedAt: now,
			expiresAt: new Date(now.getTime() + 400 * 86400000),
			activeOrganizationId: "active-org",
			userAgent: "fixture",
			ipAddress: "127.0.0.1",
			impersonatedBy: "admin",
		},
	});
});
afterAll(async () => {
	vi.unstubAllEnvs();
	try {
		await client.user.deleteMany({ where: { id: userId } });
	} finally {
		await client.$disconnect();
	}
});

function getSession(
	value = token,
	signature = createHmac("sha256", secret).update(value).digest("base64"),
) {
	const cookie = `better-auth.session_token=${encodeURIComponent(value + "." + signature)}`;
	return auth.api.getSession({ headers: new Headers({ cookie }) });
}

async function withReader<T>(
	read: (reader: ReturnType<typeof createSnapshotReader>) => Promise<T>,
) {
	const reader = createSnapshotReader(url);
	const request = createLazyDatabaseClient(() =>
		createRuntimeDatabaseClient(url, undefined, { pool: reader.getPool() }),
	);
	try {
		return await runWithDatabaseClient(request, () => read(reader), reader);
	} finally {
		await request.$disconnect().finally(() => reader.$disconnect());
	}
}

function leaseEmail() {
	return (
		"guest-" +
		randomUUID().replaceAll("-", "") +
		randomUUID().replaceAll("-", "").slice(0, 16) +
		"@anonymous.invalid"
	);
}

describe("anonymous session storage", () => {
	it("requires the same unprivileged anonymous principal at creation and session issuance", () =>
		withReader(async (reader) => {
			const email = leaseEmail();
			const { user, session } = anonymousBootstrapModels(email);
			const another = anonymousBootstrapModels(leaseEmail());
			const now = new Date();
			const input = {
				name: "Test",
				email,
				emailVerified: false,
				createdAt: now,
				updatedAt: now,
				role: "user",
				banned: false,
				isAnonymous: true,
				twoFactorEnabled: false,
			};
			const invalid = "GUEST_PRINCIPAL_INVALID";
			await expect(another.user.create({ data: input })).rejects.toThrow(invalid);
			await expect(user.create({ data: { ...input, isAnonymous: false } })).rejects.toThrow(
				invalid,
			);
			await expect(user.create({ data: { ...input, role: "admin" } })).rejects.toThrow(invalid);
			await expect(user.create({ data: { ...input, locale: "de" } })).rejects.toThrow(invalid);
			await reader.getPool().query("SET TIME ZONE 'Asia/Shanghai'");
			const guest = await user.create({ data: input });
			try {
				expect(guest).toMatchObject(input);
				expect(guest).not.toHaveProperty("paymentsCustomerId");
				expect(guest).not.toHaveProperty("registrationAttribution");
				expect(guest).not.toHaveProperty("pvuvAnalyticsUntil");
				const where = { id: { equals: guest.id } };
				expect(await another.user.findFirst({ where })).toBeNull();
				expect(await user.findFirst({ where })).toEqual(guest);
				const data = {
					token: randomUUID(),
					userId: guest.id,
					ipAddress: "127.0.0.1",
					userAgent: "test",
					createdAt: now,
					updatedAt: now,
					expiresAt: new Date(now.getTime() + 60000),
					activeOrganizationId: null,
				};
				await expect(another.session.create({ data })).rejects.toThrow(invalid);
				for (const change of [
					{ userId },
					{ activeOrganizationId: "admin" },
					{ impersonatedBy: "admin" },
					{ expiresAt: new Date(0) },
				]) {
					await expect(session.create({ data: { ...data, ...change } })).rejects.toThrow(invalid);
				}
				for (const change of [
					{ role: "admin" },
					{ banned: true },
					{ isAnonymous: false },
					{ twoFactorEnabled: true },
					{ emailVerified: true },
					{ lastActiveOrganizationId: "org" },
				]) {
					await client.user.update({
						where: { id: guest.id },
						data: { ...input, lastActiveOrganizationId: null, ...change },
					});
					await expect(session.create({ data })).rejects.toThrow(invalid);
				}
				expect(await client.session.count({ where: { userId: guest.id } })).toBe(0);
				await client.user.update({
					where: { id: guest.id },
					data: { ...input, lastActiveOrganizationId: null },
				});
				expect(await session.create({ data })).toMatchObject(data);
				expect(await client.session.findUnique({ where: { token: data.token } })).toMatchObject(
					data,
				);
			} finally {
				await client.user.delete({ where: { id: guest.id } });
			}
		}));

	it("lets Better Auth remove an expired session during anonymous sign-in", () =>
		withReader(async () => {
			const value = randomUUID();
			const email = leaseEmail();
			const now = new Date();
			await client.session.create({
				data: { token: value, userId, expiresAt: new Date(0), createdAt: now, updatedAt: now },
			});
			const signature = createHmac("sha256", secret).update(value).digest("base64");
			const cookie = "better-auth.session_token=" + encodeURIComponent(value + "." + signature);
			try {
				const origin = "http://localhost:3000";
				const response = await runAnonymousBootstrapIdentity(email, () =>
					auth.handler(
						new Request(origin + "/api/auth/sign-in/anonymous", {
							method: "POST",
							headers: { cookie, origin, "content-type": "application/json" },
							body: "{}",
						}),
					),
				);
				expect(response.ok).toBe(true);
				expect(response.headers.getSetCookie().length).toBeGreaterThan(0);
				expect(await client.session.count({ where: { token: value } })).toBe(0);
				const guest = await client.user.findUniqueOrThrow({
					where: { email },
					include: { sessions: true },
				});
				expect(guest).toMatchObject({
					isAnonymous: true,
					banned: false,
					role: "user",
					sessions: [{ activeOrganizationId: null, impersonatedBy: null }],
				});
			} finally {
				await client.user.deleteMany({ where: { email } });
			}
		}));
});

describe("Better Auth request session", () => {
	it("reads the same fields in one statement, including changed roles and guest status", async () => {
		for (const isAnonymous of [false, true]) {
			await client.user.update({
				where: { id: userId },
				data: { isAnonymous, role: isAnonymous ? null : "admin" },
			});
			const expected = await runWithDatabaseClient(client, () => getSession());
			expect(expected?.user.isAnonymous).toBe(isAnonymous);
			await withReader(async (reader) => {
				const query = vi.spyOn(reader, "$queryRaw");
				const result = await getSession();
				expect(result).toStrictEqual(expected);
				expect(result?.user).not.toHaveProperty("paymentsCustomerId");
				expect(result?.user).not.toHaveProperty("registrationAttribution");
				expect(result?.user).not.toHaveProperty("pvuvAnalyticsUntil");
				expect(query).toHaveBeenCalledOnce();
			});
		}
	});
	it("shares one connection with Prisma and preserves lossless scalars", () =>
		withReader(async (reader) => {
			const [before] = await reader.$queryRaw<
				{ pid: number; value: bigint; date: Date }[]
			>`SELECT pg_backend_pid() AS pid, 9007199254740993::bigint AS value, TIMESTAMP '2026-01-01 01:02:03.004' AS date`;
			expect(before?.value).toBe(9007199254740993n);
			expect(before?.date.toISOString()).toBe("2026-01-01T01:02:03.004Z");
			const { db } = await import("@repo/database/client");
			const [inside] = await db.$transaction(
				(tx) =>
					tx.$queryRaw<
						{ pid: number; value: bigint }[]
					>`SELECT pg_backend_pid() AS pid, 9007199254740993::bigint AS value`,
			);
			expect(inside).toEqual({ pid: before!.pid, value: before!.value });
		}));
	it("does not cache a revoked identity or allow a forged, absent or expired token", () =>
		withReader(async (reader) => {
			const query = vi.spyOn(reader, "$queryRaw");
			expect(await getSession(token, "invalid")).toBeNull();
			expect(query).not.toHaveBeenCalled();
			expect(await getSession(randomUUID())).toBeNull();
			expect(await getSession()).not.toBeNull();
			await client.session.update({ where: { token }, data: { expiresAt: new Date(0) } });
			expect(await getSession()).toBeNull();
			expect(await client.session.count({ where: { token } })).toBe(0);
			expect(await getSession()).toBeNull();
		}));
});
