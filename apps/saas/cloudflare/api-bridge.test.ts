import { expect, it, vi } from "vitest";

import { app, auth, installServerApi } from "./api-bridge";

it("loads only server modules and forwards each request, cookie, receiver and error without caching user data", async () => {
	expect(() => app.fetch(new Request("https://site.test"))).toThrow("WEBSITE_API_NOT_REGISTERED");
	const names = Object.keys(auth.api) as Array<keyof typeof auth.api>;
	const methods = Object.fromEntries(
		names.map((name) => [
			name,
			vi.fn(function (this: unknown, request: object) {
				expect(this).toBe(methods);
				return request;
			}),
		]),
	);
	const fetch = vi.fn(async (request: Request) => new Response(await request.text()));
	const loadAuth = vi.fn(
		async () => ({ auth: { api: methods } }) as unknown as typeof import("@repo/auth"),
	);
	const bridge = { fetch, loadAuth };
	installServerApi(bridge);
	installServerApi(bridge);
	expect(Object.isFrozen(bridge)).toBe(true);
	expect(() => installServerApi({ ...bridge })).toThrow("WEBSITE_API_ALREADY_REGISTERED");
	const request = new Request("https://site.test/api/mock", { method: "POST", body: "unchanged" });
	expect(await (await app.fetch(request)).text()).toBe("unchanged");
	expect(fetch).toHaveBeenCalledExactlyOnceWith(request);
	expect(loadAuth).not.toHaveBeenCalled();
	const requests = [
		{ headers: new Headers({ cookie: "session=a" }) },
		{ headers: new Headers({ cookie: "session=b" }) },
	];
	for (const name of names) {
		const results = await Promise.all(requests.map((value) => auth.api[name](value)));
		expect(results[0]).toBe(requests[0]);
		expect(results[1]).toBe(requests[1]);
		expect(methods[name]).toHaveBeenCalledTimes(2);
	}
	const error = new Error("auth unavailable");
	loadAuth.mockRejectedValueOnce(error);
	await expect(auth.api.getSession(requests[0])).rejects.toBe(error);
	expect(await auth.api.getSession(requests[1])).toBe(requests[1]);
});
