import { call } from "@orpc/server";
import { auth } from "@repo/auth";
import { setPvuvAnalyticsConsent } from "@repo/database/analytics";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { syncPvuvConsent } from "./sync-pvuv-consent";

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database/analytics", () => ({ setPvuvAnalyticsConsent: vi.fn() }));
const origin = "https://ezimageai.com";
function sync(allowed: boolean, extra: Record<string, string> = {}) {
	return call(
		syncPvuvConsent,
		{ allowed, expectedUserId: "account" },
		{
			context: {
				headers: new Headers({ origin, cookie: "consent=true; consent_version=2", ...extra }),
			},
		},
	);
}
describe("server-side PVUV permission", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", origin);
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "account" },
			session: {},
		} as never);
	});
	afterEach(() => vi.unstubAllEnvs());
	it("stores the browser expiry and clears on withdrawal or a privacy signal", async () => {
		const until = Date.now() + 86_400_000;
		await sync(true, { cookie: `consent=true; consent_version=2; pvuv_consent_until=${until}` });
		expect(setPvuvAnalyticsConsent).toHaveBeenLastCalledWith("account", new Date(until));
		await sync(false);
		expect(setPvuvAnalyticsConsent).toHaveBeenLastCalledWith("account", null);
		await sync(true, { "sec-gpc": "1" });
		expect(setPvuvAnalyticsConsent).toHaveBeenLastCalledWith("account", null);
	});
	it("requires the same origin and registered account", async () => {
		await expect(sync(true, { origin: "https://example.test" })).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		vi.mocked(auth.api.getSession).mockResolvedValue(null);
		await expect(sync(true)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
		expect(setPvuvAnalyticsConsent).not.toHaveBeenCalled();
	});
	it.each([
		{ user: { id: "next-account" }, session: {} },
		{ user: { id: "account" }, session: { impersonatedBy: "operator" } },
		{ user: { id: "account", role: "admin" }, session: {} },
	])("ignores a stale or internal session", async (session) => {
		vi.mocked(auth.api.getSession).mockResolvedValue(session as never);
		await sync(true);
		expect(setPvuvAnalyticsConsent).not.toHaveBeenCalled();
	});
});
