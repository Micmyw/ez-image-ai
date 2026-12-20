import type { CheckoutReturnPath } from "@repo/auth/lib/checkout-return-ticket";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getSession, redirect } = vi.hoisted(() => ({
	getSession: vi.fn(),
	redirect: vi.fn((_url: string): never => {
		throw new Error("redirect");
	}),
}));
vi.mock("@auth/lib/server", () => ({ getSession }));
vi.mock("next/navigation", () => ({ redirect }));

import { getCheckoutReturnParams } from "./checkout-return-session";

const pack = "/credit-pack-checkout-return";
const subscription = "/checkout-return";
const owner = { user: { id: "owner" } };

async function loginTicket(
	path: CheckoutReturnPath,
	params: Parameters<typeof getCheckoutReturnParams>[1],
) {
	await expect(getCheckoutReturnParams(path, params)).rejects.toThrow("redirect");
	const login = new URL(redirect.mock.lastCall![0], "https://example.test");
	expect(login.pathname).toBe("/login");
	const target = new URL(login.searchParams.get("redirectTo")!, login.origin);
	expect(target.origin).toBe(login.origin);
	expect(target.pathname).toBe(path);
	expect([...target.searchParams.keys()]).toEqual(["resume"]);
	return target.searchParams.get("resume")!;
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.stubEnv("BETTER_AUTH_SECRET", "isolated-checkout-navigation-test-secret");
	getSession.mockResolvedValue(null);
});
afterEach(() => {
	vi.unstubAllEnvs();
	vi.useRealTimers();
});

describe("checkout sign-in continuations", () => {
	it("preserves a Starter checkout across reauthentication without claiming payment", async () => {
		const params = { expectedPlanId: "starter", checkoutIntentId: "starter-order" };
		const resume = await loginTicket(subscription, params);
		getSession.mockResolvedValue(owner);
		await expect(getCheckoutReturnParams(subscription, { resume })).resolves.toEqual(params);
	});
	it("restores two independent checkouts, including legacy explicit confirmation", async () => {
		const credit = await loginTicket(pack, {
			intentId: "my-intent",
			token: "my-order",
			PayerID: "discard",
		});
		const plan = await loginTicket(subscription, {
			expectedPlanId: "creator",
			checkoutIntentId: "second-intent",
			approved: "1",
			returnTo: "/history",
			organizationId: "org",
			subscription_id: "discard",
		});
		expect(credit).not.toContain("my-order");
		expect(await loginTicket(pack, { resume: credit })).toBe(credit);
		getSession.mockResolvedValue(owner);
		await expect(getCheckoutReturnParams(pack, { resume: credit, approved: "1" })).resolves.toEqual(
			{
				intentId: "my-intent",
				token: "my-order",
			},
		);
		await expect(getCheckoutReturnParams(subscription, { resume: plan })).resolves.toEqual({
			expectedPlanId: "creator",
			checkoutIntentId: "second-intent",
			approved: "1",
			returnTo: "/history",
			organizationId: "org",
		});
	});

	it("retains cancellation precedence, even when cancellation is added on a return visit", async () => {
		const approved = await loginTicket(pack, { intentId: "one", approved: "1", token: "order" });
		const canceled = await loginTicket(pack, { resume: approved, canceled: ["", "1"] });
		const repeated = await loginTicket(pack, {
			intentId: "two",
			approved: ["1", "1"],
			token: ["x", "y"],
		});
		getSession.mockResolvedValue(owner);
		await expect(getCheckoutReturnParams(pack, { resume: canceled })).resolves.toEqual({
			intentId: "one",
			canceled: "1",
		});
		await expect(getCheckoutReturnParams(pack, { resume: repeated })).resolves.toEqual({
			intentId: "two",
		});
	});

	it("requires a registered session and rejects invalid, expired or wrong-route continuations", async () => {
		vi.useFakeTimers();
		getSession.mockResolvedValue({ user: { isAnonymous: true } });
		const ticket = await loginTicket(pack, { intentId: "one" });
		getSession.mockResolvedValue(owner);
		for (const [path, resume] of [
			[subscription, ticket],
			[pack, ticket + "changed"],
		] as const) {
			await expect(getCheckoutReturnParams(path, { resume })).rejects.toThrow("redirect");
			expect(redirect).toHaveBeenLastCalledWith("/pricing");
		}
		vi.setSystemTime(new Date(Date.now() + 25 * 60 * 60 * 1_000));
		await expect(getCheckoutReturnParams(pack, { resume: ticket })).rejects.toThrow("redirect");
		expect(redirect).toHaveBeenLastCalledWith("/pricing");
	});

	it("keeps ordinary authenticated returns on the existing path and invalid links out of checkout", async () => {
		await expect(
			getCheckoutReturnParams(subscription, {
				expectedPlanId: "creator",
				organizationId: ["a", "b"],
			}),
		).rejects.toThrow("redirect");
		expect(redirect).toHaveBeenLastCalledWith("/login");
		getSession.mockResolvedValue(owner);
		const params = { intentId: "one", token: "original", approved: "1" };
		await expect(getCheckoutReturnParams(pack, params)).resolves.toBe(params);
	});
});
