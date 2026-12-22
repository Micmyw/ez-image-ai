import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { SmartCoercionPlugin } from "@orpc/json-schema";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { call, type RouterClient } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { ZodToJsonSchemaConverter } from "@orpc/zod/zod4";
import { getImagePassOfferSnapshot, IMAGE_PASS_LEGACY_OFFER } from "@repo/config/image-pass";
import {
	IMAGE_PASS_PAYPAL_SKU,
	IMAGE_PASS_AMOUNT_MICROS,
	LEGACY_IMAGE_PASS_PAYPAL_SKU,
} from "@repo/config/image-pass.server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => ({
	findPlan: vi.fn(),
	checkoutAvailable: vi.fn(),
	reader: { $queryRaw: vi.fn() },
	getSession: vi.fn(),
}));
vi.mock("@repo/auth", () => ({ auth: { api: { getSession: transport.getSession } } }));
vi.mock("@repo/database/media-payment-environment", () => ({
	readImagePassOfferPlan: transport.findPlan,
	assertLiveBillingDataIsolation: vi.fn(),
}));
vi.mock("@repo/database/client", () => ({ db: {}, getSnapshotReader: () => transport.reader }));
vi.mock("@repo/payments/checkout-availability", () => ({
	isPaymentProviderCheckoutAvailable: transport.checkoutAvailable,
}));
import { getImagePassOffer } from "./get-image-pass-offer";

const plan = {
	provider: "paypal",
	providerPriceId: IMAGE_PASS_PAYPAL_SKU,
	productKind: "IMAGE_PASS",
	name: "image-pass-5",
	active: true,
	priceMicros: IMAGE_PASS_AMOUNT_MICROS,
	currency: "USD",
	creditsPerPeriod: 0n,
	metadata: { imagePassOfferSnapshot: getImagePassOfferSnapshot() },
};
describe("public image-pass offer Fetch transports", () => {
	const router = { payments: { getImagePassOffer } };
	// Match the production OpenAPI coercion configuration without loading unrelated routes.
	const openApi = new OpenAPIHandler(router, {
		plugins: [new SmartCoercionPlugin({ schemaConverters: [new ZodToJsonSchemaConverter()] })],
	});
	const rpc = new RPCHandler(router);
	async function handle(request: Request, kind: "openapi" | "rpc"): Promise<Response> {
		const responseHeaders = new Headers();
		const result = await (kind === "rpc" ? rpc : openApi).handle(request, {
			prefix: kind === "rpc" ? "/api/rpc" : "/api",
			context: { headers: request.headers, responseHeaders },
		});
		if (!result.matched) throw new Error("Offer route did not match");
		// The API's outer Fetch boundary merges procedure-owned response headers.
		const headers = new Headers(result.response.headers);
		for (const [name, value] of responseHeaders) headers.append(name, value);
		return new Response(result.response.body, { status: result.response.status, headers });
	}
	const get = (query = "") =>
		handle(new Request(`https://saas.test/api/payments/image-pass-offer${query}`), "openapi");
	const client = (fetch = (request: Request) => handle(request, "rpc")) =>
		createORPCClient<RouterClient<typeof router>>(
			new RPCLink({ url: "https://saas.test/api/rpc", fetch }),
		);

	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("BILLING_ENABLED", "true");
		vi.stubEnv("PAYPAL_ENVIRONMENT", "live");
		vi.stubEnv("WAFFO_ENVIRONMENT", undefined);
		transport.findPlan.mockResolvedValue({
			...plan,
			metadata: { ...plan.metadata, providerEnvironment: "live" },
		});
		transport.checkoutAvailable.mockResolvedValue(true);
		vi.stubGlobal("fetch", () => {
			throw new Error("External network is forbidden in offer transport tests");
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	it("returns no-store availability for an empty public OpenAPI GET", async () => {
		const response = await get();
		expect({ status: response.status, body: await response.json() }).toEqual({
			status: 200,
			body: { available: true },
		});
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(transport.getSession).not.toHaveBeenCalled();
		expect(transport.findPlan).toHaveBeenCalledExactlyOnceWith(transport.reader, true);
	});

	it.each([
		"absent",
		"billing-disabled",
		"provider-unavailable",
		"database-error",
		"isolation-error",
	])("keeps an empty OpenAPI GET fail-closed for %s", async (failure) => {
		if (failure === "absent") transport.findPlan.mockResolvedValue(null);
		if (failure === "billing-disabled") vi.stubEnv("BILLING_ENABLED", "false");
		if (failure === "provider-unavailable") transport.checkoutAvailable.mockResolvedValue(false);
		if (failure === "database-error")
			transport.findPlan.mockRejectedValue(new Error("private database detail"));
		if (failure === "isolation-error") vi.stubEnv("WAFFO_ENVIRONMENT", "test");
		const response = await get();
		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ available: false });
		if (["billing-disabled", "provider-unavailable", "isolation-error"].includes(failure))
			expect(transport.findPlan).not.toHaveBeenCalled();
		expect(response.headers.get("Cache-Control")).toBe("no-store");
	});

	it("preserves undefined RPC input through RPCLink and RPCHandler Fetch encoding", async () => {
		let response: Response | undefined;
		const rpcClient = client(async (request) => {
			response = await handle(request, "rpc");
			return response;
		});
		await expect(rpcClient.payments.getImagePassOffer(undefined)).resolves.toEqual({
			available: true,
		});
		expect(response?.status).toBe(200);
		expect(response?.headers.get("Cache-Control")).toBe("no-store");
		expect(transport.getSession).not.toHaveBeenCalled();
	});

	it.each(["?provider=waffo", "?price=0"])(
		"rejects unexpected OpenAPI query input %s before loading billing data",
		async (query) => {
			const response = await get(query);
			expect(response.status).toBe(400);
			await expect(response.json()).resolves.toMatchObject({ code: "BAD_REQUEST" });
			expect(transport.findPlan).not.toHaveBeenCalled();
		},
	);

	it.each([null, [], { provider: "waffo" }])(
		"rejects nonempty or nonobject RPC input %j before loading billing data",
		async (input) => {
			await expect(client().payments.getImagePassOffer(input as never)).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
			expect(transport.findPlan).not.toHaveBeenCalled();
		},
	);

	it.each([
		{ ...plan, currency: "EUR" },
		{ ...plan, priceMicros: 2_000_000n },
		{ ...plan, providerPriceId: "other-offer" },
		{
			...plan,
			providerPriceId: LEGACY_IMAGE_PASS_PAYPAL_SKU,
			priceMicros: 1_000_000n,
			metadata: { imagePassOfferSnapshot: IMAGE_PASS_LEGACY_OFFER },
		},
	])("hides mismatched plans even in a live environment: %o", async (candidate) => {
		transport.findPlan.mockResolvedValue({
			...candidate,
			metadata: { ...candidate.metadata, providerEnvironment: "live" },
		});
		await expect(client().payments.getImagePassOffer(undefined)).resolves.toEqual({
			available: false,
		});
	});

	it("never advertises a sandbox row as live and refreshes after an environment change", async () => {
		transport.findPlan.mockResolvedValue({
			...plan,
			metadata: { ...plan.metadata, providerEnvironment: "sandbox" },
		});
		await expect(client().payments.getImagePassOffer(undefined)).resolves.toEqual({
			available: false,
		});
		vi.stubEnv("PAYPAL_ENVIRONMENT", "sandbox");
		await expect(client().payments.getImagePassOffer(undefined)).resolves.toEqual({
			available: true,
		});
		expect(transport.findPlan.mock.calls).toEqual([
			[transport.reader, true],
			[transport.reader, false],
		]);
	});
	it("is public and returns no-store availability without loading an owner", async () => {
		vi.stubEnv("BILLING_ENABLED", "false");
		const responseHeaders = new Headers();
		await expect(
			call(getImagePassOffer, undefined, { context: { headers: new Headers(), responseHeaders } }),
		).resolves.toEqual({ available: false });
		expect(responseHeaders.get("Cache-Control")).toBe("no-store");
	});
});
afterEach(() => vi.unstubAllEnvs());
