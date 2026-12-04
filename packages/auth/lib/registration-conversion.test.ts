import { reportPvuvEvent } from "@repo/utils/lib/pvuv-server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { persistRegistrationConversion } from "./registration-conversion";

const hash = `sha256:${"a".repeat(64)}`;
const headers = new Headers({
	cookie: `consent=true; consent_version=2; ezpic_analytics_session=${hash}`,
	"user-agent": "iPhone Mobile",
});
describe("server registration observation", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
	});
	it("reports a committed signup without requiring a first-party analytics session and retries the same ID", async () => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://ezimageai.com");
		vi.stubEnv("PVUV_INGEST_TOKEN", "test-only-credential");
		const send = vi
			.fn<typeof fetch>()
			.mockRejectedValueOnce(new Error("interrupted"))
			.mockResolvedValue(new Response(JSON.stringify({ duplicate: 1 })));
		vi.stubGlobal("fetch", send);
		const visitor = "cc90257a-d603-4280-a960-cebf5264b838";
		const createdAt = new Date(Date.now() - 1000);
		const save = vi.fn();
		await persistRegistrationConversion(
			{ id: "new-user", createdAt },
			{
				path: "/callback/google",
				headers: new Headers({ cookie: `consent=true; consent_version=2; _pv_id=${visitor}` }),
			},
			{ origin: "https://ezimageai.com", save },
		);
		expect(save).not.toHaveBeenCalled();
		expect(send).toHaveBeenCalledTimes(2);
		const [target, request] = send.mock.calls[0]!;
		expect(target).toBe("https://api.pvuv.ai/v1/sites/rTVWLsSg/events");
		expect(request?.redirect).toBe("manual");
		expect(request?.body).toEqual(send.mock.calls[1]![1]?.body);
		if (typeof request?.body !== "string") throw new Error("Expected a JSON body");
		expect(JSON.parse(request.body).events).toEqual([
			{
				name: "signup",
				user_id: "new-user",
				visitor_id: visitor,
				id: expect.stringMatching(/^[a-f0-9]{64}$/),
				ts: createdAt.getTime(),
			},
		]);
		for (const cookie of ["consent=false", ""]) {
			await persistRegistrationConversion(
				{ id: "new-user" },
				{ path: "/sign-up/email", headers: new Headers({ cookie }) },
				{ origin: "https://ezimageai.com", save },
			);
		}
		await reportPvuvEvent({
			name: "signup",
			userId: "private@example.com",
			key: "signup:invalid",
			timestamp: Date.now(),
		});
		await reportPvuvEvent({
			name: "signup",
			userId: "old-account",
			key: "signup:old-account",
			timestamp: Date.now() - 8 * 86_400_000,
		});
		expect(send).toHaveBeenCalledTimes(2);
	});
	it.each([
		"/sign-up/email",
		"/callback/google",
		"/callback/github",
		"/magic-link/verify",
		"/one-tap/callback",
	])("links a newly created account on %s with a stable server-only ID", async (path) => {
		const save = vi.fn();
		expect(
			await persistRegistrationConversion(
				{ id: "new-user" },
				{ path, headers },
				{ origin: "https://ezimageai.com", save },
			),
		).toBe(true);
		expect(save).toHaveBeenCalledWith(
			expect.objectContaining({
				id: "registration:new-user",
				name: "registration_confirmed",
				userId: "new-user",
				sessionHash: hash,
				device: "mobile",
				source: null,
			}),
		);
	});
	it("never backfills ordinary logins, guest accounts or unconsented registrations", async () => {
		const save = vi.fn();
		const deps = { origin: "https://ezimageai.com", save };
		await persistRegistrationConversion({ id: "user" }, { path: "/sign-in/email", headers }, deps);
		await persistRegistrationConversion(
			{ id: "guest", isAnonymous: true },
			{ path: "/sign-up/email", headers },
			deps,
		);
		await persistRegistrationConversion(
			{ id: "user" },
			{ path: "/sign-up/email", headers: new Headers() },
			deps,
		);
		expect(save).not.toHaveBeenCalled();
	});
});

describe("PVUV delivery diagnostics", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
	});
	const receipt = (value: unknown) => new Response(JSON.stringify(value));
	const submit = async (replies: Array<() => Response | Error>) => {
		vi.stubEnv("NODE_ENV", "production");
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://ezimageai.com");
		vi.stubEnv("PVUV_INGEST_TOKEN", "fixture-token");
		const send = vi.fn<typeof fetch>();
		for (const reply of replies) {
			const value = reply();
			if (value instanceof Error) send.mockRejectedValueOnce(value);
			else send.mockResolvedValueOnce(value);
		}
		vi.stubGlobal("fetch", send);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const info = vi.spyOn(console, "info").mockImplementation(() => {});
		await reportPvuvEvent({
			name: "signup",
			userId: "fixture-user",
			key: "fixture-key",
			timestamp: Date.now(),
			visitorId: "fixture-visitor",
		});
		expect(send).toHaveBeenCalledTimes(replies.length);
		expect(new Set(send.mock.calls.map((call) => call[1]?.body)).size).toBe(1);
		return { warn, info };
	};

	it.each([
		["authorization", () => new Response(null, { status: 401 }), 1],
		["authorization", () => new Response(null, { status: 403 }), 1],
		["http_rejected", () => new Response(null, { status: 400 }), 1],
		["http_rejected", () => Response.redirect("https://example.test/follow", 302), 1],
		["temporary_http", () => new Response(null, { status: 503 }), 2],
		["temporary_http", () => new Response(null, { status: 408 }), 2],
		["timeout", () => new DOMException("fixture-timeout", "TimeoutError"), 2],
		["transport", () => new Error("fixture-network"), 2],
		["invalid_receipt", () => new Response("fixture-unparseable"), 2],
		["not_accepted", () => receipt({ accepted: 0, duplicate: 0, rejected: 1 }), 1],
	] as const)("reports only the bounded final reason %s", async (reason, reply, attempts) => {
		const { warn, info } = await submit(Array.from({ length: attempts }, () => reply));
		expect(warn.mock.calls).toEqual([
			["PVUV event delivery unconfirmed", { event: "signup", reason }],
		]);
		expect(info).not.toHaveBeenCalled();
	});

	it("distinguishes accepted but unlinked from a delivery warning", async () => {
		const { warn, info } = await submit([() => receipt({ accepted: 1, unlinked: 1 })]);
		expect(warn).not.toHaveBeenCalled();
		expect(info.mock.calls).toEqual([
			["PVUV event accepted without visitor linkage", { event: "signup" }],
		]);
	});

	it.each([
		[() => receipt({ accepted: 1, linked: 1 })],
		[() => receipt({ duplicate: 1, unlinked: 1 })],
		[() => new Response(null, { status: 503 }), () => receipt({ accepted: 1, linked: 1 })],
	])("does not log successful linked or duplicate deliveries", async (...replies) => {
		const { warn, info } = await submit(replies);
		expect(warn).not.toHaveBeenCalled();
		expect(info).not.toHaveBeenCalled();
	});
});
