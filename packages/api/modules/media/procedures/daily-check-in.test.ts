import { call } from "@orpc/server";
import { auth } from "@repo/auth";
import { db } from "@repo/database/client";
import {
	claimDailyCheckIn as grant,
	getDailyCheckIn as read,
} from "@repo/database/media-daily-check-in";
import { runWithCloudflareFreeEligibility } from "@repo/utils/free-eligibility";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { claimDailyCheckIn, getDailyCheckIn } from "./daily-check-in";

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database/media-daily-check-in", () => ({
	claimDailyCheckIn: vi.fn(),
	getDailyCheckIn: vi.fn(),
}));
vi.mock("@repo/database/client", () => ({ db: {}, getSnapshotReader: () => ({ readOnly: true }) }));

const owner = { expectedOwnerId: "owner" };
const today = { day: "2026-11-29", checkedIn: false, streakDays: 2, rewardCredits: 4 as const };
const input = { ...owner, day: today.day };
const request = () => ({ context: { headers: new Headers(), responseHeaders: new Headers() } });

describe("registered daily check-in", () => {
	beforeEach(() => {
		vi.resetAllMocks();
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "owner", emailVerified: true },
			session: { id: "session" },
		} as never);
		vi.mocked(read).mockResolvedValue(today);
		vi.mocked(grant).mockResolvedValue({ ...today, checkedIn: true, streakDays: 3 });
	});
	it("separates reading from claiming and uses the session owner", async () => {
		const ctx = request();
		await runWithCloudflareFreeEligibility("US", async () => {
			expect(await call(getDailyCheckIn, owner, ctx)).toEqual({
				...today,
				loginAllowance: "eligible",
			});
			expect(read).toHaveBeenCalledWith("owner", { readOnly: true });
			expect(grant).not.toHaveBeenCalled();
			expect(await call(claimDailyCheckIn, input, ctx)).toMatchObject({
				checkedIn: true,
				streakDays: 3,
				rewardCredits: 4,
			});
			expect(grant).toHaveBeenCalledWith("owner", today.day, db);
			expect(ctx.context.responseHeaders.get("Cache-Control")).toBe("private, no-store");
		});
	});
	it.each([null, { user: { id: "owner", isAnonymous: true }, session: { id: "guest" } }])(
		"requires a registered session",
		async (session) => {
			vi.mocked(auth.api.getSession).mockResolvedValue(session as never);
			await expect(call(getDailyCheckIn, owner, request())).rejects.toMatchObject({
				code: "UNAUTHORIZED",
			});
			await expect(call(claimDailyCheckIn, input, request())).rejects.toMatchObject({
				code: "UNAUTHORIZED",
			});
			expect(grant).not.toHaveBeenCalled();
		},
	);
	it.each([
		["IN", "excluded"],
		[undefined, "unverified"],
	])(
		"allows verified accounts to earn in %s without granting a welcome gift",
		async (country, loginAllowance) => {
			const ctx = request();
			ctx.context.headers.set("CF-IPCountry", "US");
			await runWithCloudflareFreeEligibility(country, async () => {
				expect(await call(getDailyCheckIn, owner, ctx)).toEqual({ ...today, loginAllowance });
				expect(grant).not.toHaveBeenCalled();
				expect(await call(claimDailyCheckIn, input, ctx)).toMatchObject({
					checkedIn: true,
					loginAllowance,
				});
				expect(grant).toHaveBeenCalledExactlyOnceWith("owner", today.day, db);
			});
		},
	);
	it.each([
		{ user: { id: "owner", emailVerified: false }, session: {} },
		{ user: { id: "owner", emailVerified: true, banned: true }, session: {} },
		{ user: { id: "owner", emailVerified: true }, session: { impersonatedBy: "admin" } },
	])("does not issue or advertise rewards to an ineligible session", async (session) => {
		vi.mocked(auth.api.getSession).mockResolvedValue(session as never);
		expect(await call(getDailyCheckIn, owner, request())).toBeNull();
		expect(await call(claimDailyCheckIn, input, request())).toBeNull();
		expect(read).not.toHaveBeenCalled();
		expect(grant).not.toHaveBeenCalled();
	});
	it("rejects changed owners and client-supplied reward amounts", async () => {
		await runWithCloudflareFreeEligibility("US", async () => {
			await expect(
				call(claimDailyCheckIn, { ...input, expectedOwnerId: "different" }, request()),
			).rejects.toMatchObject({ code: "CONFLICT" });
			const forged = { ...input, rewardCredits: 400 };
			await expect(call(claimDailyCheckIn, forged, request())).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		});
		expect(grant).not.toHaveBeenCalled();
	});
});
