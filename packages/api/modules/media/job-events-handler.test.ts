import { describe, expect, it, vi } from "vitest";

import { subscribeMediaJobEvents } from "./job-events-handler";

const now = Date.now();
const request = (origin = "https://app.example") =>
	new Request("https://app.example/api/media/jobs/job-a/events?protocol=2&ownerId=attacker", {
		headers: { origin, upgrade: "websocket", cookie: "secret" },
	});
const fixture = () => {
	const upgrade = { status: 101, webSocket: {} } as unknown as Response;
	const send = vi.fn(async (_request: Request) => upgrade);
	return {
		upgrade,
		send,
		dependencies: {
			now: () => now,
			binding: { idFromName: (id: string) => id, get: () => ({ fetch: send }) },
			getSession: vi.fn(async () => ({
				user: { id: "owner", isAnonymous: false },
				session: { expiresAt: new Date(now + 300_000) },
			})),
			ownsJob: vi.fn(async () => true),
			guestExpiry: vi.fn(async (): Promise<number | null> => now + 5_000),
		},
	};
};

describe("owner-scoped job event subscription", () => {
	it("returns the same upgrade response and forwards only server-derived identity", async () => {
		const f = fixture();
		expect(await subscribeMediaJobEvents(request(), f.dependencies)).toBe(f.upgrade);
		expect(f.dependencies.ownsJob).toHaveBeenCalledExactlyOnceWith("owner", "job-a");
		const forwarded = f.send.mock.calls[0]![0] as Request;
		expect(new URL(forwarded.url).searchParams.get("expiresAt")).toBe(String(now + 60_000));
		expect(new URL(forwarded.url).searchParams.has("ownerId")).toBe(false);
		expect([...forwarded.headers]).toEqual([["upgrade", "websocket"]]);
	});
	it("rejects a cross-origin socket before loading the session or job", async () => {
		const f = fixture();
		expect(
			(await subscribeMediaJobEvents(request("https://other.example"), f.dependencies)).status,
		).toBe(403);
		expect(f.dependencies.getSession).not.toHaveBeenCalled();
		expect(f.dependencies.ownsJob).not.toHaveBeenCalled();
	});
	it.each(["", "?protocol=1", "?protocol=2&protocol=1"])(
		"rejects missing or ambiguous notification protocol %s before account reads",
		async (query) => {
			const f = fixture();
			const url = new URL(request().url);
			url.search = query;
			expect(
				(await subscribeMediaJobEvents(new Request(url, request()), f.dependencies)).status,
			).toBe(400);
			expect(f.dependencies.getSession).not.toHaveBeenCalled();
			expect(f.send).not.toHaveBeenCalled();
		},
	);
	it("forwards only the supported protocol capability alongside authenticated identity", async () => {
		const f = fixture();
		const input = request();
		const url = new URL(input.url);
		url.searchParams.set("protocol", "2");
		url.searchParams.set("expiresAt", String(now + 999_999));
		url.searchParams.set("cursor", `mju_${"a".repeat(64)}`);
		await subscribeMediaJobEvents(new Request(url, input), f.dependencies);
		const forwarded = new URL(f.send.mock.calls[0]![0].url);
		expect([...forwarded.searchParams]).toEqual([
			["jobId", "job-a"],
			["expiresAt", String(now + 60_000)],
			["protocol", "2"],
		]);
		expect(f.dependencies.getSession).toHaveBeenCalledTimes(1);
		expect(f.dependencies.ownsJob).toHaveBeenCalledTimes(1);
	});
	it("rejects anonymous users without reading a job", async () => {
		const f = fixture();
		f.dependencies.getSession.mockResolvedValue({
			user: { id: "guest", isAnonymous: true },
			session: { expiresAt: new Date(now + 300_000) },
		});
		expect((await subscribeMediaJobEvents(request(), f.dependencies)).status).toBe(401);
		expect(f.dependencies.ownsJob).not.toHaveBeenCalled();
		expect(f.dependencies.guestExpiry).not.toHaveBeenCalled();
	});
	it("requires an anonymous session and a current trial for a guest subscription", async () => {
		const f = fixture();
		const guestRequest = () => new Request(request().url + "&audience=guest", request());
		const subscribe = () => subscribeMediaJobEvents(guestRequest(), f.dependencies);
		expect((await subscribe()).status).toBe(401);
		expect(f.dependencies.guestExpiry).not.toHaveBeenCalled();
		f.dependencies.getSession.mockResolvedValue({
			user: { id: "guest", isAnonymous: true },
			session: { expiresAt: new Date(now + 300_000) },
		});
		for (const denied of [null, now, now - 1, NaN]) {
			f.dependencies.guestExpiry.mockResolvedValueOnce(denied);
			expect((await subscribe()).status).toBe(404);
		}
		expect(f.send).not.toHaveBeenCalled();
		expect(await subscribe()).toBe(f.upgrade);
		expect(f.dependencies.guestExpiry).toHaveBeenCalledWith("guest", "job-a");
		expect(f.dependencies.ownsJob).not.toHaveBeenCalled();
		const forwarded = f.send.mock.calls[0]![0] as Request;
		expect([...new URL(forwarded.url).searchParams]).toEqual([
			["jobId", "job-a"],
			["expiresAt", String(now + 5_000)],
			["protocol", "2"],
		]);
		expect([...forwarded.headers]).toEqual([["upgrade", "websocket"]]);
	});
	it.each(["other", "guest&audience=guest"])(
		"rejects ambiguous audience %s before auth",
		async (audience) => {
			const f = fixture();
			const socket = new Request(request().url + "&audience=" + audience, request());
			expect((await subscribeMediaJobEvents(socket, f.dependencies)).status).toBe(400);
			expect(f.dependencies.getSession).not.toHaveBeenCalled();
		},
	);
	it("does not disclose an existing job to a different owner", async () => {
		const f = fixture();
		f.dependencies.ownsJob.mockResolvedValue(false);
		expect((await subscribeMediaJobEvents(request(), f.dependencies)).status).toBe(404);
		expect(f.send).not.toHaveBeenCalled();
	});
	it("expires the subscription no later than its authenticated session", async () => {
		const f = fixture();
		f.dependencies.getSession.mockResolvedValue({
			user: { id: "owner", isAnonymous: false },
			session: { expiresAt: new Date(now + 500) },
		});
		await subscribeMediaJobEvents(request(), f.dependencies);
		expect(new URL((f.send.mock.calls[0]![0] as Request).url).searchParams.get("expiresAt")).toBe(
			String(now + 500),
		);
	});
});
