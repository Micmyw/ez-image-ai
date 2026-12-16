import { call } from "@orpc/server";
import { runWithCloudflareFreeEligibility } from "@repo/utils/free-eligibility";
import { beforeEach, describe, expect, it, vi } from "vitest";

const database = vi.hoisted(() => ({
	loadBalance: vi.fn(),
	adminTestSkuKeys: vi.fn(),
}));
const freeCredits = vi.hoisted(() => ({ ensure: vi.fn() }));

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database/media-image-admin-test-access", () => ({
	loadImageAdminTestSkuKeys: database.adminTestSkuKeys,
}));
vi.mock("@repo/database/media-image-passes", () => ({
	getImageFundingBalance: database.loadBalance,
}));
vi.mock("@repo/database/client", () => ({ db: {}, getSnapshotReader: () => ({}) }));
vi.mock("@repo/database", () => ({}));
vi.mock("../lib/free-plan-credits", () => ({
	grantMissingLoginBonus: freeCredits.ensure,
}));

import { auth } from "@repo/auth";

import { readCreditAccount } from "../lib/credit-account";
import { getCreditAccount } from "./get-credit-account";

const balance = {
	paidPlan: { metadata: { planId: "creator" }, name: "ignored" },
	needsLoginBonus: false,
	spendableCredits: 6n,
	reservedCredits: 4n,
	creditDebt: 0n,
	version: 7,
	hasPaidCredits: false,
	imagePass: {
		available: 2,
		reserved: 1,
		consumed: 0,
		revoked: 0,
		availableSkuKeys: ["gpt-image-2-1k"],
		subscriptionFreeSkuKeys: [],
	},
};
describe("getCreditAccount", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "user-1" },
			session: { id: "session-1" },
		} as never);
		database.loadBalance.mockResolvedValue(balance);
		database.adminTestSkuKeys.mockResolvedValue(["gpt-image-2-6-sunburst-1k"]);
		freeCredits.ensure.mockResolvedValue({ status: "GRANTED" });
	});

	it("uses one private balance read without rechecking a previously granted allowance", async () => {
		const responseHeaders = new Headers();
		await expect(
			call(getCreditAccount, undefined, { context: { headers: new Headers(), responseHeaders } }),
		).resolves.toEqual({
			hasPaidImageAccess: true,
			adminTestSkuKeys: [],
			spendableCredits: "6",
			reservedCredits: "4",
			creditDebt: "0",
			version: 7,
			imagePass: balance.imagePass,
			maximumInputBytes: 20 * 1024 * 1024,
		});
		expect(responseHeaders.get("Cache-Control")).toBe("private, no-store");
		expect(freeCredits.ensure).not.toHaveBeenCalled();
		expect(database.loadBalance).toHaveBeenCalledExactlyOnceWith("user-1", expect.anything(), {
			checkLoginBonus: false,
			editor: false,
		});
		expect(database.adminTestSkuKeys).not.toHaveBeenCalled();
	});

	it("keeps the first render’s navigation counts outside the private balance response", async () => {
		const navigation = { unread: 2, hasPurchases: false, hasJobs: false };
		const video = {
			ownerId: "user-1",
			disabledKeys: new Set(),
			subscription: null,
			now: new Date(),
		};
		database.loadBalance.mockResolvedValue({ ...balance, navigation, video });
		const videoKeys = ["media.generation.enabled"];
		const snapshot = await readCreditAccount({ id: "user-1" }, "editor", videoKeys);
		expect(database.loadBalance.mock.calls[0][2]).toMatchObject({ editor: true, videoKeys });
		expect(snapshot.video).toBe(video);
		expect(snapshot.account).not.toHaveProperty("video");
		expect(snapshot.navigation).toEqual(navigation);
		expect(snapshot.account).not.toHaveProperty("navigation");
		const result = await call(getCreditAccount, undefined, { context: { headers: new Headers() } });
		expect(result).not.toHaveProperty("navigation");
		expect(result).not.toHaveProperty("video");
	});
	it("uses each request’s current plan without returning its metadata", async () => {
		database.loadBalance.mockResolvedValueOnce({
			...balance,
			paidPlan: null,
			hasPaidCredits: true,
		});
		const result = await readCreditAccount({ id: "user-1" }, "editor");
		expect(result.account).toMatchObject({
			hasPaidImageAccess: true,
			maximumInputBytes: 10 * 1024 * 1024,
		});
		expect(result.account).not.toHaveProperty("paidPlan");
		database.loadBalance.mockResolvedValueOnce({ ...balance, paidPlan: null });
		expect((await readCreditAccount({ id: "user-1" }, "api")).account.hasPaidImageAccess).toBe(
			false,
		);
		expect(database.loadBalance).toHaveBeenCalledTimes(2);
	});

	it("renders without issuing or exposing a missing grant and reloads its balance once after issuance", async () => {
		const absent = { ...balance, needsLoginBonus: true, spendableCredits: 0n };
		database.loadBalance.mockResolvedValueOnce(absent).mockResolvedValueOnce(absent);
		await runWithCloudflareFreeEligibility("US", async () => {
			expect(await readCreditAccount({ id: "user-1" }, "editor")).toMatchObject({
				needsLoginBonus: true,
				account: { spendableCredits: "0" },
			});
			expect(freeCredits.ensure).not.toHaveBeenCalled();
			const current = await call(getCreditAccount, undefined, {
				context: { headers: new Headers() },
			});
			expect(current.spendableCredits).toBe("6");
			expect(current).not.toHaveProperty("needsLoginBonus");
			expect(freeCredits.ensure).toHaveBeenCalledExactlyOnceWith("user-1");
			expect(database.loadBalance.mock.calls.map((args) => args[2])).toEqual([
				{ checkLoginBonus: true, editor: true },
				{ checkLoginBonus: true, editor: false },
				undefined,
			]);
			expect(database.loadBalance.mock.invocationCallOrder[2]).toBeGreaterThan(
				freeCredits.ensure.mock.invocationCallOrder[0]!,
			);
		});
	});

	it("checks the immutable grant in the same funding read for eligible returning customers", async () => {
		await runWithCloudflareFreeEligibility("US", () =>
			call(getCreditAccount, undefined, { context: { headers: new Headers() } }),
		);
		expect(database.loadBalance).toHaveBeenCalledExactlyOnceWith("user-1", expect.anything(), {
			checkLoginBonus: true,
			editor: false,
		});
		expect(freeCredits.ensure).not.toHaveBeenCalled();
	});
	it.each([false, true])(
		"exposes purchased-credit access independently of the free balance (%s)",
		async (hasPaidImageAccess) => {
			database.loadBalance.mockResolvedValue({
				...balance,
				paidPlan: null,
				hasPaidCredits: hasPaidImageAccess,
			});
			await expect(
				call(getCreditAccount, undefined, { context: { headers: new Headers() } }),
			).resolves.toMatchObject({ hasPaidImageAccess, spendableCredits: "6" });
			expect(database.loadBalance).toHaveBeenCalledWith("user-1", expect.anything(), {
				checkLoginBonus: false,
				editor: false,
			});
		},
	);
	it("returns only the current administrator's server-owned image test selections", async () => {
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "admin-1", role: "admin" },
			session: { id: "admin-session" },
		} as never);
		await expect(
			call(getCreditAccount, undefined, { context: { headers: new Headers() } }),
		).resolves.toMatchObject({
			adminTestSkuKeys: ["gpt-image-2-6-sunburst-1k"],
			spendableCredits: "6",
		});
		expect(database.adminTestSkuKeys).toHaveBeenCalledWith("admin-1", expect.anything());
	});
});
