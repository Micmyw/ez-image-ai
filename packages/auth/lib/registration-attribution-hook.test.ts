import { generateKeyPairSync, sign } from "node:crypto";

import {
	ATTRIBUTION_COOKIE_NAME,
	type RegistrationAttribution,
} from "@repo/utils/lib/acquisition-attribution";
import { ANALYTICS_CONSENT_VERSION } from "@repo/utils/lib/analytics-policy";
import { runWithRequestDefer } from "@repo/utils/request-lifecycle";
import type { BetterAuthOptions } from "better-auth";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	memory: {} as Record<string, Record<string, unknown>[]>,
	snapshots: new Map<string, RegistrationAttribution>(),
	save: vi.fn(),
	sendEmail: vi.fn(),
	loginBonus: vi.fn(),
	registerInvite: vi.fn(),
	settleInvite: vi.fn(),
	allowanceAllowed: true,
	journeySave: vi.fn(),
	logger: { error: vi.fn() },
}));

vi.mock("@repo/database/auth", () => ({
	readRequestSession: () => undefined,
	ensureOneTimeLoginCreditGrant: state.loginBonus,
	getInvitationById: vi.fn(),
	getOrganizationMembership: vi.fn(),
	getPurchasesByOrganizationId: vi.fn(),
	getPurchasesByUserId: vi.fn(),
	getUserByEmail: vi.fn(),
	getUserById: vi.fn(async () => ({ lastActiveOrganizationId: null })),
	setUserRegistrationAttributionOnce: state.save,
	recordGrowthEvent: state.journeySave,
}));
vi.mock("@repo/utils/free-eligibility", () => ({
	canReceiveNewFreeAllowance: () => state.allowanceAllowed,
}));
vi.mock("@repo/database/media-invite-rewards", () => ({
	recordInviteRegistration: state.registerInvite,
	settleInviteReward: state.settleInvite,
}));
vi.mock("better-auth/adapters/prisma", async () => {
	const { memoryAdapter } = await import("better-auth/adapters/memory");
	return { prismaAdapter: () => memoryAdapter(state.memory) };
});
vi.mock("better-auth/minimal", async (importOriginal) => {
	const actual = await importOriginal<typeof import("better-auth/minimal")>();
	return {
		...actual,
		// PostgreSQL generates IDs in production; the isolated memory fixture must do so itself.
		betterAuth: (options: BetterAuthOptions) =>
			actual.betterAuth({
				...options,
				advanced: {
					...options.advanced,
					database: { ...options.advanced?.database, generateId: "uuid" },
				},
			}),
	};
});
vi.mock("@repo/logs", () => ({ logger: state.logger }));
vi.mock("@repo/mail", () => ({ sendEmail: state.sendEmail }));
vi.mock("@repo/notifications", () => ({ createWelcomeNotification: vi.fn() }));
vi.mock("@repo/payments", () => ({ cancelProviderSubscription: vi.fn() }));

import { runAnonymousBootstrapIdentity } from "./anonymous-boundary";
import { writeInviteIntent } from "./invite-intent";

const origin = "http://localhost:3000";
const password = "isolated-test-password";
let auth: typeof import("../auth").auth;

function inviteCookies() {
	const headers = new Headers();
	writeInviteIntent("a".repeat(32), new Headers(), headers);
	return headers
		.getSetCookie()
		.map((cookie) => cookie.split(";")[0])
		.join("; ");
}

function sourceCookie(landingPath = "/blog/new-photo-ideas", consent = "true"): string {
	return `consent=${consent}; consent_version=${ANALYTICS_CONSENT_VERSION}; ${ATTRIBUTION_COOKIE_NAME}=${encodeURIComponent(
		JSON.stringify({
			version: 1,
			landingPath,
			referrerOrigin: "https://www.google.com/search?token=private",
			source: "referral",
			utmSource: null,
			utmMedium: null,
			utmCampaign: null,
			capturedAt: new Date().toISOString(),
		}),
	)}`;
}

function post(path: string, body: unknown, cookie = "") {
	return auth.handler(
		new Request(`${origin}/api/auth${path}`, {
			method: "POST",
			headers: { "content-type": "application/json", origin, cookie },
			body: JSON.stringify(body),
		}),
	);
}

async function signup(email: string, cookie = sourceCookie()) {
	const response = await post(
		"/sign-up/email",
		{ name: "Attribution fixture", email, password },
		cookie,
	);
	expect(response.status).toBe(200);
	return {
		response,
		body: (await response.json()) as { user: { id: string }; token: string | null },
	};
}

function latestMailUrl(): string {
	const latest = state.sendEmail.mock.calls.at(-1)?.[0] as
		| { context?: { url?: string } }
		| undefined;
	if (!latest?.context?.url) throw new Error("Verification mail fixture was not generated");
	return latest.context.url;
}

function sessionCookie(response: Response): string {
	const cookies = response.headers
		.getSetCookie()
		.filter((cookie) => cookie.includes("session_token="));
	return cookies.map((cookie) => cookie.split(";")[0]).join("; ");
}

describe("Better Auth registration attribution hooks with an isolated memory adapter", () => {
	beforeAll(async () => {
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", origin);
		vi.stubEnv(
			"BETTER_AUTH_SECRET",
			"registration-attribution-isolated-test-secret-at-least-32-characters",
		);
		vi.stubEnv("GOOGLE_CLIENT_ID", "isolated-google-client");
		vi.stubEnv("GOOGLE_CLIENT_SECRET", "isolated-google-secret");
		vi.stubEnv("GITHUB_CLIENT_ID", "isolated-github-client");
		vi.stubEnv("GITHUB_CLIENT_SECRET", "isolated-github-secret");
		auth = (await import("../auth")).auth;
	});
	beforeEach(() => {
		for (const model of [
			"user",
			"account",
			"session",
			"verification",
			"organization",
			"member",
			"invitation",
			"twoFactor",
		])
			state.memory[model] = [];
		state.snapshots.clear();
		vi.clearAllMocks();
		state.save.mockImplementation(async (userId: string, snapshot: RegistrationAttribution) => {
			if (state.snapshots.has(userId)) return false;
			state.snapshots.set(userId, snapshot);
			return true;
		});
		state.sendEmail.mockResolvedValue(undefined);
		state.loginBonus.mockResolvedValue({ status: "GRANTED" });
		state.allowanceAllowed = true;
	});
	afterAll(() => vi.unstubAllEnvs());
	afterEach(() => vi.unstubAllGlobals());

	it("binds a signed invitation once and settles after cross-device verification, independent of region or analytics", async () => {
		state.allowanceAllowed = false;
		const cookie = `consent=false; ${inviteCookies()}`;
		const email = "invited-friend@example.test";
		const response = await post(
			"/sign-up/email",
			{ email, password, name: "Friend", callbackURL: "/create" },
			cookie,
		);
		expect(response.status).toBe(200);
		const { user } = await response.json();
		expect(state.registerInvite).toHaveBeenCalledExactlyOnceWith(
			{
				code: "a".repeat(32),
				clickedAt: expect.any(Date),
				browserHash: expect.stringMatching(/^[a-f0-9]{64}$/),
				inviteeId: user.id,
			},
			expect.anything(),
		);
		expect(state.settleInvite).not.toHaveBeenCalled();
		expect(state.save).not.toHaveBeenCalled();
		expect(
			response.headers
				.getSetCookie()
				.some((item) => item.startsWith("ezpic_invite=") && item.includes("Max-Age=0")),
		).toBe(true);
		expect(
			response.headers.getSetCookie().some((item) => item.startsWith("ezpic_invite_browser=")),
		).toBe(false);

		const verified = await auth.handler(new Request(latestMailUrl()));
		expect(verified.status).toBe(302);
		expect(new URL(verified.headers.get("location")!, origin).pathname).toBe("/create");
		expect(state.settleInvite).toHaveBeenCalledExactlyOnceWith(user.id, expect.anything());
		expect(state.loginBonus).not.toHaveBeenCalled();
		await post("/sign-in/email", { email, password }, cookie);
		expect(state.registerInvite).toHaveBeenCalledOnce();
		expect(state.settleInvite).toHaveBeenCalledTimes(2);
	});

	it("never trusts invitation data from a request body, anonymous user or tampered cookie", async () => {
		const cookie = inviteCookies();
		await runAnonymousBootstrapIdentity("invited-guest@anonymous.invalid", () =>
			post("/sign-in/anonymous", {}, cookie),
		);
		expect(state.settleInvite).not.toHaveBeenCalled();
		await post(
			"/sign-up/email",
			{
				email: "invalid-invite@example.test",
				password,
				name: "Invalid",
				inviteCode: "a".repeat(32),
			},
			cookie.replace(/ezpic_invite=[a-f0-9]{32}/, `ezpic_invite=${"b".repeat(32)}`),
		);
		expect(state.registerInvite).not.toHaveBeenCalled();
	});

	it("keeps auth available on invite storage failures without logging credentials", async () => {
		const error = new Error("private-invite-token");
		state.registerInvite.mockRejectedValueOnce(error);
		state.settleInvite.mockRejectedValueOnce(error);
		await signup("invite-error@example.test", inviteCookies());
		const verified = await auth.handler(new Request(latestMailUrl()));
		expect(verified.status).toBe(302);
		expect(state.logger.error).toHaveBeenCalledWith("Invite registration could not be saved", {
			ctx: "inviteRegistration",
		});
		expect(state.logger.error).toHaveBeenCalledWith("Invite reward could not be settled", {
			ctx: "inviteReward",
		});
		expect(JSON.stringify(state.logger.error.mock.calls)).not.toContain("private-invite-token");
	});

	it("snapshots actual email signup, clears its cookie, and ignores client-supplied attribution", async () => {
		const response = await post(
			"/sign-up/email",
			{
				name: "Attribution fixture",
				email: "registration@example.test",
				password,
				registrationAttribution: { landingPath: "/admin", userId: "other-user" },
			},
			sourceCookie(),
		);
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			user: { id: string; registrationAttribution?: unknown };
		};
		expect(state.snapshots.get(body.user.id)).toMatchObject({
			landingPath: "/blog/new-photo-ideas",
			referrerOrigin: "https://www.google.com",
		});
		expect(body.user.registrationAttribution).toBeUndefined();
		expect(
			response.headers
				.getSetCookie()
				.some(
					(cookie) =>
						cookie.startsWith(`${ATTRIBUTION_COOKIE_NAME}=`) && cookie.includes("Max-Age=0"),
				),
		).toBe(true);
	});

	it.each([
		"",
		sourceCookie("/blog/declined", "false"),
		`consent=true; consent_version=2; ${ATTRIBUTION_COOKIE_NAME}=malformed`,
	])(
		"creates the account without recording absent, declined or malformed source (%s)",
		async (cookie) => {
			await signup("no-source@example.test", cookie);
			expect(state.save).not.toHaveBeenCalled();
		},
	);

	it("does not overwrite a registered user's source on email verification or later login", async () => {
		const { body } = await signup("existing@example.test");
		const initial = state.snapshots.get(body.user.id);
		const verified = await auth.handler(
			new Request(latestMailUrl(), { headers: { cookie: sourceCookie("/pricing") } }),
		);
		expect(verified.status).toBe(302);
		const login = await post(
			"/sign-in/email",
			{ email: "existing@example.test", password },
			sourceCookie("/create"),
		);
		expect(login.status).toBe(200);
		expect(state.loginBonus).toHaveBeenCalledWith({ ownerId: body.user.id }, expect.anything());
		expect(state.save).toHaveBeenCalledTimes(1);
		expect(state.snapshots.get(body.user.id)).toEqual(initial);
		expect(
			login.headers
				.getSetCookie()
				.some(
					(cookie) =>
						cookie.startsWith(`${ATTRIBUTION_COOKIE_NAME}=`) && cookie.includes("Max-Age=0"),
				),
		).toBe(true);
	});

	it("keeps verified login available if the idempotent bonus temporarily fails", async () => {
		const { body } = await signup("bonus-retry@example.test");
		await auth.handler(new Request(latestMailUrl()));
		state.loginBonus.mockRejectedValueOnce(new Error("temporary database error"));
		const login = await post("/sign-in/email", { email: "bonus-retry@example.test", password });
		expect(login.status).toBe(200);
		expect(state.loginBonus).toHaveBeenLastCalledWith({ ownerId: body.user.id }, expect.anything());
		expect(state.logger.error).toHaveBeenCalledWith("Login credit bonus could not be granted", {
			ctx: "loginCreditBonus",
			userId: body.user.id,
			errorType: "Error",
		});
	});
	it("keeps sign-in available while skipping a new allowance for excluded or unverified requests", async () => {
		const { body } = await signup("no-free-allowance@example.test");
		await auth.handler(new Request(latestMailUrl()));
		state.loginBonus.mockClear();
		state.allowanceAllowed = false;
		const login = await post("/sign-in/email", {
			email: "no-free-allowance@example.test",
			password,
		});
		expect(login.status).toBe(200);
		expect((await login.json()).user.id).toBe(body.user.id);
		expect(state.loginBonus).not.toHaveBeenCalled();
	});

	it("counts only the final session after the two-factor plugin has settled the result", async () => {
		const { body } = await signup("two-factor-journey@example.test");
		await auth.handler(new Request(latestMailUrl()));
		const user = state.memory.user.find((candidate) => candidate.id === body.user.id)!;
		user.twoFactorEnabled = true;
		state.journeySave.mockClear();
		state.settleInvite.mockClear();
		const cookie = `${sourceCookie()}; ezpic_analytics_session=sha256:${"a".repeat(64)}`;
		const pending = await post(
			"/sign-in/email",
			{ email: "two-factor-journey@example.test", password },
			cookie,
		);
		expect(await pending.json()).toMatchObject({ twoFactorRedirect: true });
		expect(state.journeySave).not.toHaveBeenCalled();
		expect(state.settleInvite).not.toHaveBeenCalled();
		user.twoFactorEnabled = false;
		await post("/sign-in/email", { email: "two-factor-journey@example.test", password }, cookie);
		expect(state.journeySave).toHaveBeenCalledWith(
			expect.objectContaining({
				diagnostics: expect.objectContaining({
					stage: "auth_session_established",
					authMethod: "email",
				}),
			}),
		);
	});
	it("includes a newly verified user with the administrator role", async () => {
		const { body } = await signup("invited-admin@example.test", inviteCookies());
		const user = state.memory.user.find((candidate) => candidate.id === body.user.id)!;
		user.role = "admin";
		const verified = await auth.handler(new Request(latestMailUrl()));
		expect(verified.status).toBe(302);
		expect(state.settleInvite).toHaveBeenCalledExactlyOnceWith(body.user.id, expect.anything());
	});

	it("returns the final session while invitation settlement and diagnostics remain in the managed request lifetime", async () => {
		await signup("managed-journey@example.test");
		await auth.handler(new Request(latestMailUrl()));
		let release!: () => void;
		const pendingWrite = new Promise<void>((resolve) => {
			release = resolve;
		});
		state.journeySave.mockImplementationOnce(() => pendingWrite);
		state.settleInvite.mockImplementationOnce(() => pendingWrite);
		const managed: Promise<unknown>[] = [];
		const response = await runWithRequestDefer(
			(work) => {
				managed.push(work);
			},
			() =>
				post(
					"/sign-in/email",
					{ email: "managed-journey@example.test", password },
					`${sourceCookie()}; ezpic_analytics_session=sha256:${"c".repeat(64)}`,
				),
		);
		expect(response.status).toBe(200);
		expect(managed).toHaveLength(2);
		let completed = 0;
		for (const task of managed)
			void task.then(() => {
				completed++;
			});
		await Promise.resolve();
		expect(completed).toBe(0);
		release();
		await Promise.all(managed);
		expect(completed).toBe(2);
	});

	it("validates One Tap locally, preserves the guest, and attributes the final registered account", async () => {
		const guest = await runAnonymousBootstrapIdentity("one-tap-guest@anonymous.invalid", () =>
			post("/sign-in/anonymous", {}),
		);
		const guestUser = (await guest.json()).user as { id: string };
		const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const kid = "isolated-one-tap-key";
		const payload = {
			iss: "https://accounts.google.com",
			aud: "isolated-google-client",
			sub: "one-tap-fixture",
			email: "one-tap@example.test",
			email_verified: true,
			name: "One Tap fixture",
			iat: Math.floor(Date.now() / 1000),
			exp: Math.floor(Date.now() / 1000) + 120,
		};
		const content = [
			Buffer.from(JSON.stringify({ alg: "RS256", kid, typ: "JWT" })).toString("base64url"),
			Buffer.from(JSON.stringify(payload)).toString("base64url"),
		].join(".");
		const token = `${content}.${sign("sha256", Buffer.from(content), privateKey).toString("base64url")}`;
		const fetch = vi.fn(async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
			expect(url).toBe("https://www.googleapis.com/oauth2/v3/certs");
			return Response.json({
				keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "RS256", use: "sig" }],
			});
		});
		vi.stubGlobal("fetch", fetch);
		const cookie = `${sessionCookie(guest)}; ${inviteCookies()}; ${sourceCookie("/blog/one-tap-entry")}; ezpic_analytics_session=sha256:${"b".repeat(64)}`;
		const response = await post("/one-tap/callback", { idToken: token }, cookie);
		expect(response.status).toBe(200);
		const registered = (await response.json()).user as { id: string; isAnonymous?: boolean };
		expect(registered.isAnonymous).not.toBe(true);
		expect(registered.id).not.toBe(guestUser.id);
		expect(state.registerInvite).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ inviteeId: registered.id }),
			expect.anything(),
		);
		expect(state.settleInvite).toHaveBeenCalledExactlyOnceWith(registered.id, expect.anything());
		expect(state.registerInvite.mock.invocationCallOrder[0]).toBeLessThan(
			state.settleInvite.mock.invocationCallOrder[0]!,
		);
		expect(state.memory.user.some((candidate) => candidate.id === guestUser.id)).toBe(true);
		expect(state.snapshots.get(registered.id)).toMatchObject({
			landingPath: "/blog/one-tap-entry",
		});
		expect(state.journeySave).toHaveBeenCalledWith(
			expect.objectContaining({
				diagnostics: expect.objectContaining({
					stage: "auth_session_established",
					authMethod: "google_one_tap",
				}),
			}),
		);
		expect(fetch).toHaveBeenCalledOnce();
		const session = await auth.handler(
			new Request(`${origin}/api/auth/get-session`, {
				headers: { origin, cookie: sessionCookie(response) },
			}),
		);
		expect((await session.json()).user.id).toBe(registered.id);
		const rejected = await post("/one-tap/callback", { idToken: "not-a-google-id-token" }, cookie);
		expect(rejected.status).toBe(400);
	});
	it("retries the same account benefit on new verified sessions without writing on session reads", async () => {
		const { body } = await signup("repeat-bonus@example.test");
		await auth.handler(new Request(latestMailUrl()));
		state.loginBonus.mockClear();
		const login = await post("/sign-in/email", { email: "repeat-bonus@example.test", password });
		expect(login.status).toBe(200);
		const read = await auth.handler(
			new Request(`${origin}/api/auth/get-session`, {
				headers: { cookie: sessionCookie(login), origin },
			}),
		);
		expect(read.status).toBe(200);
		expect(state.loginBonus).toHaveBeenCalledOnce();
		state.loginBonus.mockResolvedValueOnce({ status: "ALREADY_GRANTED" });
		const repeated = await post("/sign-in/email", { email: "repeat-bonus@example.test", password });
		expect(repeated.status).toBe(200);
		expect(state.loginBonus.mock.calls.map(([input]) => input)).toEqual([
			{ ownerId: body.user.id },
			{ ownerId: body.user.id },
		]);
	});

	it("does not query registered credit grants for a new anonymous session", async () => {
		const guest = await runAnonymousBootstrapIdentity("gift-guest@anonymous.invalid", () =>
			post("/sign-in/anonymous", {}),
		);
		expect(guest.status).toBe(200);
		const body = (await guest.json()) as { user: { id: string; isAnonymous: boolean } };
		expect(body.user.isAnonymous).toBe(true);
		expect(state.loginBonus).not.toHaveBeenCalled();
		expect(state.logger.error).not.toHaveBeenCalled();
	});

	it("retains source until magic-link verification creates the new user", async () => {
		const cookie = sourceCookie("/blog/magic-link-entry");
		const requested = await post(
			"/sign-in/magic-link",
			{ email: "magic@example.test", callbackURL: "/dashboard" },
			cookie,
		);
		expect(requested.status).toBe(200);
		expect(state.save).not.toHaveBeenCalled();
		expect(
			requested.headers
				.getSetCookie()
				.some((value) => value.startsWith(`${ATTRIBUTION_COOKIE_NAME}=`)),
		).toBe(false);
		const verified = await auth.handler(new Request(latestMailUrl(), { headers: { cookie } }));
		expect(verified.status).toBe(302);
		const registered = state.memory.user.find((user) => user.email === "magic@example.test");
		expect(registered?.isAnonymous).not.toBe(true);
		expect(state.loginBonus).toHaveBeenCalledWith({ ownerId: registered?.id }, expect.anything());
		expect([...state.snapshots.values()]).toHaveLength(1);
		expect([...state.snapshots.values()][0]).toMatchObject({
			landingPath: "/blog/magic-link-entry",
		});
		expect(
			verified.headers
				.getSetCookie()
				.some(
					(value) => value.startsWith(`${ATTRIBUTION_COOKIE_NAME}=`) && value.includes("Max-Age=0"),
				),
		).toBe(true);
	});

	it("rejects legacy cross-purpose verification records as magic links without creating a session", async () => {
		const token = "legacy-oauth-state-cannot-authorize-magic-link";
		const context = await auth.$context;
		await context.internalAdapter.createVerificationValue({
			identifier: token,
			value: JSON.stringify({
				email: "unproven-identity@example.test",
				name: "Unproven identity",
				codeVerifier: "oauth-only-proof",
				callbackURL: `${origin}/dashboard`,
			}),
			expiresAt: new Date(Date.now() + 60_000),
		});
		const response = await auth.handler(
			new Request(`${origin}/api/auth/magic-link/verify?token=${token}&callbackURL=/dashboard`),
		);
		expect(response.status).toBe(302);
		expect(new URL(response.headers.get("location")!, origin).searchParams.get("error")).toBe(
			"INVALID_TOKEN",
		);
		expect(sessionCookie(response)).toBe("");
		expect(state.memory.session).toHaveLength(0);
		expect(state.memory.user).toHaveLength(0);
		expect(state.loginBonus).not.toHaveBeenCalled();
		expect(await context.internalAdapter.findVerificationValue(token)).not.toBeNull();
	});

	it("consumes a valid magic link only once", async () => {
		const requested = await post("/sign-in/magic-link", {
			email: "one-use-magic@example.test",
			callbackURL: "/dashboard",
		});
		expect(requested.status).toBe(200);
		const url = latestMailUrl();
		const first = await auth.handler(new Request(url));
		expect(first.status).toBe(302);
		expect(sessionCookie(first)).not.toBe("");
		const sessionCount = state.memory.session.length;
		const replay = await auth.handler(new Request(url));
		expect(new URL(replay.headers.get("location")!, origin).searchParams.get("error")).toBe(
			"INVALID_TOKEN",
		);
		expect(sessionCookie(replay)).toBe("");
		expect(state.memory.session).toHaveLength(sessionCount);
	});

	it("preserves the first touch across the actual OAuth redirect and snapshots its callback", async () => {
		const cookie = `${sourceCookie("/blog/oauth-entry")}; ${inviteCookies()}`;
		const requested = await post(
			"/sign-in/social",
			{ provider: "github", callbackURL: "/dashboard" },
			cookie,
		);
		expect(requested.status).toBe(200);
		const authorize = (await requested.json()) as { url: string };
		expect(state.save).not.toHaveBeenCalled();
		expect(
			requested.headers
				.getSetCookie()
				.some((value) => value.startsWith(`${ATTRIBUTION_COOKIE_NAME}=`)),
		).toBe(false);
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL) => {
				const url =
					typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
				if (url === "https://github.com/login/oauth/access_token")
					return Response.json({
						access_token: "mock-oauth-token",
						token_type: "bearer",
						scope: "user:email",
					});
				if (url === "https://api.github.com/user")
					return Response.json({
						id: 101,
						name: "OAuth fixture",
						login: "oauth-fixture",
						email: "oauth@example.test",
					});
				if (url === "https://api.github.com/user/emails")
					return Response.json([{ email: "oauth@example.test", primary: true, verified: true }]);
				throw new Error(`Unexpected fixture request: ${url}`);
			}),
		);
		const callback = new URL(`${origin}/api/auth/callback/github`);
		callback.searchParams.set("code", "mock-oauth-code");
		callback.searchParams.set("state", new URL(authorize.url).searchParams.get("state") ?? "");
		const oauthCookies = requested.headers
			.getSetCookie()
			.map((value) => value.split(";")[0])
			.join("; ");
		const completed = await auth.handler(
			new Request(callback, { headers: { cookie: `${oauthCookies}; ${cookie}` } }),
		);
		expect(completed.status).toBe(302);
		expect(state.registerInvite).toHaveBeenCalledOnce();
		expect(state.settleInvite).toHaveBeenCalledExactlyOnceWith(
			state.registerInvite.mock.calls[0]![0].inviteeId,
			expect.anything(),
		);
		expect(new URL(completed.headers.get("location") ?? "", origin).toString()).toBe(
			`${origin}/dashboard`,
		);
		expect([...state.snapshots.values()]).toHaveLength(1);
		expect([...state.snapshots.values()][0]).toMatchObject({ landingPath: "/blog/oauth-entry" });
		expect(
			completed.headers
				.getSetCookie()
				.some(
					(value) => value.startsWith(`${ATTRIBUTION_COOKIE_NAME}=`) && value.includes("Max-Age=0"),
				),
		).toBe(true);
	});

	it("attributes the newly registered principal after anonymous bootstrap, leaving the guest without a snapshot", async () => {
		const cookie = sourceCookie("/try");
		const guest = await runAnonymousBootstrapIdentity("attribution-guest@anonymous.invalid", () =>
			post("/sign-in/anonymous", {}, cookie),
		);
		expect(guest.status).toBe(200);
		const guestBody = (await guest.json()) as { user: { id: string } };
		expect(state.save).not.toHaveBeenCalled();
		expect(
			guest.headers.getSetCookie().some((value) => value.startsWith(`${ATTRIBUTION_COOKIE_NAME}=`)),
		).toBe(false);
		const registered = await signup(
			"guest-registration@example.test",
			`${sessionCookie(guest)}; ${cookie}`,
		);
		expect(registered.body.user.id).not.toBe(guestBody.user.id);
		expect(state.snapshots.get(guestBody.user.id)).toBeUndefined();
		expect(state.snapshots.get(registered.body.user.id)).toMatchObject({ landingPath: "/try" });
	});

	it("does not backfill an existing account when a guest logs into it", async () => {
		const existing = await signup("guest-login-existing@example.test", "");
		await auth.handler(new Request(latestMailUrl()));
		const cookie = sourceCookie("/blog/later-guest-session");
		const guest = await runAnonymousBootstrapIdentity(
			"existing-login-guest@anonymous.invalid",
			() => post("/sign-in/anonymous", {}, cookie),
		);
		expect(guest.status).toBe(200);
		const login = await post(
			"/sign-in/email",
			{ email: "guest-login-existing@example.test", password },
			`${sessionCookie(guest)}; ${cookie}`,
		);
		expect(login.status).toBe(200);
		expect(state.save).not.toHaveBeenCalled();
		expect(state.snapshots.get(existing.body.user.id)).toBeUndefined();
	});

	it("clears a lingering source cookie on actual sign-out without changing account attribution", async () => {
		const existing = await signup("signout@example.test");
		const verified = await auth.handler(new Request(latestMailUrl()));
		const original = state.snapshots.get(existing.body.user.id);
		const signedOut = await post(
			"/sign-out",
			{},
			`${sessionCookie(verified)}; ${sourceCookie("/blog/later-session")}`,
		);
		expect(signedOut.status).toBe(200);
		expect(await signedOut.json()).toEqual({ success: true });
		expect(
			signedOut.headers
				.getSetCookie()
				.some(
					(value) => value.startsWith(`${ATTRIBUTION_COOKIE_NAME}=`) && value.includes("Max-Age=0"),
				),
		).toBe(true);
		expect(state.save).toHaveBeenCalledTimes(1);
		expect(state.snapshots.get(existing.body.user.id)).toEqual(original);
	});

	it("does not emit attribution cookie cleanup when sign-out uses a rejected HTTP method", async () => {
		const rejected = await auth.handler(
			new Request(`${origin}/api/auth/sign-out`, {
				method: "GET",
				headers: { cookie: sourceCookie() },
			}),
		);
		expect(rejected.status).toBeGreaterThanOrEqual(400);
		expect(
			rejected.headers
				.getSetCookie()
				.some((value) => value.startsWith(`${ATTRIBUTION_COOKIE_NAME}=`)),
		).toBe(false);
		expect(state.save).not.toHaveBeenCalled();
	});

	it("keeps two browser registration sources separate", async () => {
		const first = await signup("source-a@example.test", sourceCookie("/blog/source-a"));
		const second = await signup("source-b@example.test", sourceCookie("/blog/source-b"));
		expect(state.snapshots.get(first.body.user.id)).toMatchObject({
			landingPath: "/blog/source-a",
		});
		expect(state.snapshots.get(second.body.user.id)).toMatchObject({
			landingPath: "/blog/source-b",
		});
	});

	it("keeps signup successful if optional analytics persistence fails and logs no source URL", async () => {
		state.save.mockRejectedValueOnce(new Error("private-token-in-database-error"));
		await signup("analytics-failure@example.test");
		expect(state.logger.error).toHaveBeenCalledWith(
			"Registration attribution could not be saved",
			expect.objectContaining({ ctx: "registrationAttribution", errorType: "Error" }),
		);
		expect(JSON.stringify(state.logger.error.mock.calls)).not.toContain(
			"private-token-in-database-error",
		);
	});
});
