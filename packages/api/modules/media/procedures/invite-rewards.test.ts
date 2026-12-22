import { call } from "@orpc/server";
import { auth } from "@repo/auth";
import { readInviteIntent } from "@repo/auth/lib/invite-intent";
import { db } from "@repo/database/client";
import {
	createInviteLink as issue,
	getInviteRewards as read,
	isInviteLinkActive,
} from "@repo/database/media-invite-rewards";
import { runWithCloudflareFreeEligibility } from "@repo/utils/free-eligibility";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { handleInviteLanding } from "../invite-landing";
import { createInviteLink, getInviteRewards } from "./invite-rewards";

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database/media-invite-rewards", () => ({
	createInviteLink: vi.fn(),
	getInviteRewards: vi.fn(),
	isInviteLinkActive: vi.fn(),
}));
vi.mock("@repo/database/client", () => ({ db: {}, getSnapshotReader: () => ({ readOnly: true }) }));
vi.mock("@repo/logs", () => ({ logger: { warn: vi.fn() } }));

const input = { expectedOwnerId: "owner" };
const status = { rewardCredits: 5, completed: 2, limit: 5 };
const code = "a".repeat(32);
const link = `https://app.example.test/api/rewards/invite?code=${code}`;
const request = () => ({
	context: {
		headers: new Headers({ host: "untrusted.example.test" }),
		responseHeaders: new Headers(),
	},
});
const cookies = (headers: Headers) =>
	headers
		.getSetCookie()
		.map((item) => item.split(";")[0])
		.join("; ");

describe("invite rewards", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://app.example.test");
		vi.stubEnv("BETTER_AUTH_SECRET", "invite-private-test-secret-longer-than-32");
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "owner", emailVerified: true },
			session: { id: "session" },
		} as never);
		vi.mocked(read).mockResolvedValue({ ...status, code });
		vi.mocked(issue).mockResolvedValue({ ...status, code });
		vi.mocked(isInviteLinkActive).mockResolvedValue(true);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.useRealTimers();
	});

	it.each(["IN", undefined, "US"])(
		"allows verified users in %s to explicitly create a link; reads never expose it",
		async (country) => {
			await runWithCloudflareFreeEligibility(country, async () => {
				const ctx = request();
				expect(await call(getInviteRewards, input, ctx)).toEqual({ ...status, link: null });
				expect(read).toHaveBeenCalledExactlyOnceWith("owner", { readOnly: true });
				expect(issue).not.toHaveBeenCalled();
				expect(ctx.context.responseHeaders.has("set-cookie")).toBe(false);
				expect(ctx.context.responseHeaders.get("cache-control")).toBe("private, no-store");
				expect(await call(createInviteLink, input, ctx)).toEqual({ ...status, link });
				expect(issue).toHaveBeenCalledExactlyOnceWith(
					{ ownerId: "owner", browserHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
					db,
				);
				const browser = cookies(ctx.context.responseHeaders);
				expect(browser).not.toContain("owner");
				const repeat = request();
				repeat.context.headers.set("cookie", browser);
				await call(createInviteLink, input, repeat);
				expect(issue).toHaveBeenLastCalledWith(vi.mocked(issue).mock.calls[0]![0], db);
				expect(repeat.context.responseHeaders.has("set-cookie")).toBe(false);
			});
		},
	);
	it("never publishes a capped invitation or assumes a stale account remains eligible", async () => {
		vi.mocked(issue)
			.mockResolvedValueOnce({ ...status, code, completed: 5 })
			.mockResolvedValueOnce(null);
		expect(await call(createInviteLink, input, request())).toEqual({
			...status,
			completed: 5,
			link: null,
		});
		expect(await call(createInviteLink, input, request())).toBeNull();
	});
	it.each([null, { user: { id: "owner", isAnonymous: true }, session: {} }])(
		"requires registered auth",
		async (session) => {
			vi.mocked(auth.api.getSession).mockResolvedValue(session as never);
			await expect(call(createInviteLink, input, request())).rejects.toMatchObject({
				code: "UNAUTHORIZED",
			});
			await expect(call(getInviteRewards, input, request())).rejects.toMatchObject({
				code: "UNAUTHORIZED",
			});
			expect(issue).not.toHaveBeenCalled();
			expect(read).not.toHaveBeenCalled();
		},
	);
	it("includes a verified administrator personally signed into their own account", async () => {
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "owner", emailVerified: true, role: "admin" },
			session: {},
		} as never);
		expect(await call(getInviteRewards, input, request())).toEqual({ ...status, link: null });
		expect(await call(createInviteLink, input, request())).toEqual({ ...status, link });
	});
	it.each([
		{ user: { id: "owner", emailVerified: false }, session: {} },
		{ user: { id: "owner", emailVerified: true, banned: true }, session: {} },
		{ user: { id: "owner", emailVerified: true }, session: { impersonatedBy: "admin" } },
	])("excludes ineligible or impersonated accounts", async (session) => {
		vi.mocked(auth.api.getSession).mockResolvedValue(session as never);
		expect(await call(createInviteLink, input, request())).toBeNull();
		expect(await call(getInviteRewards, input, request())).toBeNull();
		expect(read).not.toHaveBeenCalled();
		expect(issue).not.toHaveBeenCalled();
	});
	it("rejects changed owners and client-supplied reward state", async () => {
		const forged = { ...input, rewardCredits: 100, completed: 4, code };
		await expect(
			call(createInviteLink, { expectedOwnerId: "other" }, request()),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			call(getInviteRewards, { expectedOwnerId: "other" }, request()),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(call(createInviteLink, forged, request())).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		expect(issue).not.toHaveBeenCalled();
		expect(read).not.toHaveBeenCalled();
	});

	it("binds first click to its original browser only, strips code and discards unsafe redirects", async () => {
		vi.mocked(auth.api.getSession).mockResolvedValue(null);
		const response = await handleInviteLanding(
			new Request(`${link}&redirectTo=https://other.example.test`),
		);
		expect(response.status).toBe(302);
		expect(response.headers.get("Location")).toBe("/signup?redirectTo=%2Fcreate");
		expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
		expect(response.headers.get("Cache-Control")).toBe("private, no-store");
		expect(response.headers.get("X-Robots-Tag")).toContain("noindex");
		expect(isInviteLinkActive).toHaveBeenCalledExactlyOnceWith(code, { readOnly: true });
		const values = response.headers.getSetCookie();
		expect(values).toHaveLength(2);
		for (const value of values) {
			expect(value).toMatch(/^__Host-ezpic_invite/);
			expect(value).toContain("HttpOnly");
			expect(value).toContain("SameSite=Lax");
			expect(value).toContain("Secure");
			expect(value).not.toContain("Domain=");
		}
		const headers = new Headers({ cookie: cookies(response.headers) });
		expect(readInviteIntent(headers)).toMatchObject({
			code,
			browserHash: expect.stringMatching(/^[a-f0-9]{64}$/),
		});
		const repeated = await handleInviteLanding(
			new Request(link.replace(code, "b".repeat(32)), { headers }),
		);
		expect(repeated.headers.has("set-cookie")).toBe(false);
		const other = await handleInviteLanding(new Request(link));
		const swapped = new Headers({
			cookie: `${cookies(other.headers).split("; ")[0]}; ${cookies(response.headers).split("; ")[1]}`,
		});
		expect(readInviteIntent(swapped)).toBeNull();
		const clickedAt = readInviteIntent(headers)!.clickedAt.getTime();
		vi.useFakeTimers();
		vi.setSystemTime(clickedAt - 1);
		expect(readInviteIntent(headers)).toBeNull();
		vi.setSystemTime(clickedAt + 7 * 86_400_000);
		expect(readInviteIntent(headers)).toBeNull();
	});
	it("retains the sharing browser identity for the database's self-referral check", async () => {
		const ctx = request();
		await call(createInviteLink, input, ctx);
		const cookie = cookies(ctx.context.responseHeaders);
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "guest", isAnonymous: true },
			session: {},
		} as never);
		const response = await handleInviteLanding(new Request(link, { headers: { cookie } }));
		expect(response.headers.getSetCookie()).toHaveLength(1);
		expect(
			readInviteIntent(new Headers({ cookie: `${cookie}; ${cookies(response.headers)}` }))
				?.browserHash,
		).toBe(vi.mocked(issue).mock.calls[0]![0].browserHash);
	});
	it("sends already registered users to the creator without binding a referral", async () => {
		const response = await handleInviteLanding(new Request(link));
		expect(response.headers.get("Location")).toBe("/create");
		expect(response.headers.has("set-cookie")).toBe(false);
		expect(isInviteLinkActive).not.toHaveBeenCalled();
	});
	it("never binds prefetches, frames or malformed codes", async () => {
		for (const req of [
			new Request(link, { method: "HEAD" }),
			new Request(link, { headers: { "Sec-Purpose": "prefetch;prerender" } }),
			new Request(link, { headers: { "Sec-Fetch-Dest": "iframe" } }),
			new Request(link, { headers: { "Sec-Fetch-Mode": "cors" } }),
			new Request(`${link}&code=${code}`),
			new Request(link.replace(code, "invalid")),
		])
			expect((await handleInviteLanding(req)).headers.has("set-cookie")).toBe(false);
		expect(auth.api.getSession).not.toHaveBeenCalled();
		expect(isInviteLinkActive).not.toHaveBeenCalled();
	});
	it("keeps signup reachable without attribution for unavailable, inactive or unconfigured invites", async () => {
		vi.mocked(auth.api.getSession).mockResolvedValue(null);
		vi.mocked(isInviteLinkActive)
			.mockRejectedValueOnce(new Error("database unavailable"))
			.mockResolvedValueOnce(false);
		vi.stubEnv("BETTER_AUTH_SECRET", "");
		for (let i = 0; i < 3; i++) {
			const response = await handleInviteLanding(new Request(link));
			expect(response.headers.get("Location")).toBe("/signup?redirectTo=%2Fcreate");
			expect(response.headers.has("set-cookie")).toBe(false);
		}
	});
});
