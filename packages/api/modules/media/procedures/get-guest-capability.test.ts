import { call } from "@orpc/server";
import { EZPIC_PRODUCT_KEYS } from "@repo/config";
import { GUEST_TRIAL_ALLOWANCE_HEADER } from "@repo/config/guest-trial";
import { runWithCloudflareFreeEligibility } from "@repo/utils/free-eligibility";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const capabilityMocks = vi.hoisted(() => ({
	loadGuestCapability: vi.fn(),
	session: vi.fn(),
	trialUsed: vi.fn(),
}));
vi.mock("@repo/auth", () => ({ auth: { api: { getSession: capabilityMocks.session } } }));

vi.mock("../lib/guest-capability", () => capabilityMocks);

import { readGuestBrowserSubject } from "../lib/guest-browser";
import { getGuestCapability } from "./get-guest-capability";

describe("getGuestCapability", () => {
	afterEach(() => vi.unstubAllEnvs());
	beforeEach(() => {
		vi.resetAllMocks();
		vi.stubEnv("MEDIA_GENERATION_ENABLED", "true");
		vi.stubEnv("GUEST_MEDIA_ENABLED", "true");
		vi.stubEnv("BETTER_AUTH_SECRET", "capability-handshake-secret-longer-than-32");
		capabilityMocks.loadGuestCapability.mockImplementation(async (_environment, lookup) => ({
			uploadRetryAt: Date.now() + 30_000,
			trialUsed: lookup ? await capabilityMocks.trialUsed(lookup) : undefined,
			snapshot: {
				version: "guest-v1",
				enabled: true,
				reason: null,
				disabledProducts: ["image-minimax-h3"],
				providerModelId: "only-on-server",
			},
		}));
	});

	it.each([
		["US", null],
		["CA", null],
		["GB", null],
		["FR", null],
		["CN", "REGION_EXCLUDED"],
		["BR", "REGION_EXCLUDED"],
		["IN", "REGION_EXCLUDED"],
		[undefined, "REGION_UNVERIFIED"],
	])(
		"advertises only trusted region eligibility for %s while preserving account uploads",
		async (country, reason) => {
			const responseHeaders = new Headers();
			const result = await runWithCloudflareFreeEligibility(country, () =>
				call(getGuestCapability, undefined, {
					context: { headers: new Headers({ "cf-ipcountry": "US" }), responseHeaders },
				}),
			);
			expect(result).toMatchObject({ enabled: true, reason, version: "guest-v1" });
			expect(result.disabledProducts).toEqual(["image-minimax-h3"]);
			expect(responseHeaders.get("Cache-Control")).toBe("no-store");
		},
	);

	it.each([
		["true", "false", "GUEST_ENVIRONMENT_DISABLED"],
		["true", undefined, "GUEST_ENVIRONMENT_DISABLED"],
		["false", "true", "GUEST_PRODUCTS_UNAVAILABLE"],
		["false", "false", "GUEST_ENVIRONMENT_DISABLED"],
	])(
		"skips policy, identity and cookies for generation=%s, guest=%s",
		async (generation, guest, reason) => {
			vi.stubEnv("MEDIA_GENERATION_ENABLED", generation);
			vi.stubEnv("GUEST_MEDIA_ENABLED", guest);
			const responseHeaders = new Headers();
			const headers = new Headers({
				cookie: "better-auth.session_token=example",
				[GUEST_TRIAL_ALLOWANCE_HEADER]: "1",
			});
			const result = await runWithCloudflareFreeEligibility("US", () =>
				call(getGuestCapability, undefined, { context: { headers, responseHeaders } }),
			);
			expect(result).toMatchObject({ enabled: false, reason });
			expect(result.disabledProducts).toEqual(generation === "true" ? [] : EZPIC_PRODUCT_KEYS);
			expect(responseHeaders.get("cache-control")).toBe("no-store");
			expect(responseHeaders.has("set-cookie")).toBe(false);
			expect(capabilityMocks.loadGuestCapability).not.toHaveBeenCalled();
			expect(capabilityMocks.session).not.toHaveBeenCalled();
		},
	);

	it.each(["BR", undefined])(
		"keeps a region-limited selection local but still issues an upload identity for paid handoff (%s)",
		async (country) => {
			for (const checkTrial of [true, false]) {
				const responseHeaders = new Headers();
				const headers = new Headers({ "cf-ipcountry": "US" });
				if (checkTrial) headers.set(GUEST_TRIAL_ALLOWANCE_HEADER, "1");
				const result = await runWithCloudflareFreeEligibility(country, () =>
					call(getGuestCapability, undefined, { context: { headers, responseHeaders } }),
				);
				expect(result.reason).toBe(country ? "REGION_EXCLUDED" : "REGION_UNVERIFIED");
				expect(result.disabledProducts).toEqual(["image-minimax-h3"]);
				expect(responseHeaders.has("set-cookie")).toBe(!checkTrial);
			}
			expect(capabilityMocks.trialUsed).not.toHaveBeenCalled();
			expect(capabilityMocks.session).not.toHaveBeenCalled();
		},
	);

	it("only sends eligibility, policy identity and disabled keys", async () => {
		const responseHeaders = new Headers();
		const result = await call(getGuestCapability, undefined, {
			context: { headers: new Headers(), responseHeaders },
		});

		expect(Object.keys(result).sort()).toEqual([
			"disabledProducts",
			"enabled",
			"reason",
			"version",
		]);
		expect(JSON.stringify(result)).not.toMatch(/provider|modelId|costMicros|retry|window|limit/i);
		expect(responseHeaders.has("x-ezpic-upload-retry-after")).toBe(false);
		expect(responseHeaders.get("Cache-Control")).toBe("no-store");
		expect(responseHeaders.get("set-cookie")).toContain("HttpOnly");
	});

	it("checks signed browser and anonymous owner receipts only for an explicit photo availability check", async () => {
		const responseHeaders = new Headers();
		const request = (headers: Headers) =>
			runWithCloudflareFreeEligibility("US", () =>
				call(getGuestCapability, undefined, { context: { headers, responseHeaders } }),
			);
		await request(new Headers());
		expect(capabilityMocks.session).not.toHaveBeenCalled();
		const headers = new Headers({
			cookie: responseHeaders.get("set-cookie")!.split(";")[0]!,
			[GUEST_TRIAL_ALLOWANCE_HEADER]: "1",
		});
		capabilityMocks.trialUsed.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
		expect((await request(headers)).reason).toBe("TRIAL_AVAILABLE");
		expect((await request(headers)).reason).toBe("TRIAL_USED");
		expect(capabilityMocks.session).not.toHaveBeenCalled();
		headers.append("cookie", "__Secure-better-auth.session_token=example");
		capabilityMocks.session.mockResolvedValue({ user: { id: "guest", isAnonymous: true } });
		capabilityMocks.trialUsed.mockResolvedValueOnce(true).mockResolvedValueOnce(undefined);
		expect((await request(headers)).reason).toBe("TRIAL_USED");
		expect((await request(headers)).reason).toBeNull();
	});

	it.each(["browser", "anonymous", "account", "unavailable"])(
		"checks the newly issued identity within the first photo handshake (%s)",
		async (principal) => {
			const headers = new Headers({
				[GUEST_TRIAL_ALLOWANCE_HEADER]: "1",
			});
			const responseHeaders = new Headers();
			if (principal === "unavailable") {
				headers.set("authorization", "Bearer unavailable");
				capabilityMocks.session.mockRejectedValueOnce(new Error());
			} else if (principal !== "browser") {
				headers.set("cookie", "better-auth.session_token=example");
				capabilityMocks.session.mockResolvedValueOnce({
					user: { id: "owner", isAnonymous: principal === "anonymous" },
				});
			}
			capabilityMocks.trialUsed.mockResolvedValueOnce(principal === "anonymous");
			const response = await runWithCloudflareFreeEligibility("US", () =>
				call(getGuestCapability, undefined, { context: { headers, responseHeaders } }),
			);
			expect(responseHeaders.getSetCookie()).toHaveLength(1);
			expect(responseHeaders.has("x-ezpic-upload-retry-after")).toBe(principal === "browser");
			const subject = readGuestBrowserSubject(
				new Headers({ cookie: responseHeaders.get("set-cookie")!.split(";")[0]! }),
			);
			expect(subject).toMatch(/^[a-f0-9]{64}$/);
			expect(response.disabledProducts).toEqual(["image-minimax-h3"]);
			expect(response).not.toHaveProperty("products");
			expect(capabilityMocks.session).toHaveBeenCalledTimes(principal === "browser" ? 0 : 1);
			expect(capabilityMocks.loadGuestCapability).toHaveBeenCalledOnce();
			if (principal === "anonymous" || principal === "browser") {
				expect(capabilityMocks.trialUsed).toHaveBeenCalledExactlyOnceWith({
					ownerId: principal === "anonymous" ? "owner" : undefined,
					browserSubjectHash: subject,
				});
				expect(response.reason).toBe(principal === "anonymous" ? "TRIAL_USED" : "TRIAL_AVAILABLE");
			} else expect(capabilityMocks.trialUsed).not.toHaveBeenCalled();
			if (principal === "account") expect(response.reason).toBe("ACCOUNT_REQUIRED");
			if (principal === "unavailable") expect(response.reason).toBeNull();
		},
	);

	it("discards a prepared cookie when the live switches disable the trial", async () => {
		capabilityMocks.loadGuestCapability.mockResolvedValueOnce({
			snapshot: {
				version: "v",
				enabled: false,
				reason: "GUEST_RUNTIME_DISABLED",
				disabledProducts: [],
			},
		});
		const responseHeaders = new Headers();
		const response = await runWithCloudflareFreeEligibility("US", () =>
			call(getGuestCapability, undefined, {
				context: { headers: new Headers({ [GUEST_TRIAL_ALLOWANCE_HEADER]: "1" }), responseHeaders },
			}),
		);
		expect(response.enabled).toBe(false);
		expect(responseHeaders.has("set-cookie")).toBe(false);
		expect(capabilityMocks.session).not.toHaveBeenCalled();
	});
	it("does not serialize unknown or private identifiers", async () => {
		capabilityMocks.loadGuestCapability.mockResolvedValueOnce({
			snapshot: { version: "v1", enabled: true, reason: null, disabledProducts: ["private-route"] },
		});
		await expect(
			call(getGuestCapability, undefined, {
				context: { headers: new Headers(), responseHeaders: new Headers() },
			}),
		).rejects.toThrow();
	});
});
