import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const hash = `sha256:${"a".repeat(64)}`;
const event = {
	name: "purchase_clicked" as const,
	properties: { anonymousSessionHash: hash, productKind: "PLAN" as const },
};

beforeEach(() => {
	vi.resetModules();
	vi.stubGlobal(
		"window",
		Object.assign(new EventTarget(), {
			location: new URL(
				"https://ezimageai.com/create?utm_source=chatgpt.com&prompt=private#private",
			),
		}),
	);
	vi.stubGlobal(
		"document",
		Object.assign(new EventTarget(), {
			visibilityState: "visible",
			cookie: `consent=true; consent_version=2; ezpic_analytics_session=${hash}`,
			referrer: "https://chatgpt.com/c/private-conversation",
		}),
	);
	vi.stubGlobal(
		"fetch",
		vi.fn().mockImplementation(async () => Response.json({ accepted: true })),
	);
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});
describe("first-party event transport", () => {
	it.each([503, 429, 200])(
		"does not mark an unaccepted observation delivered (%s)",
		async (status) => {
			vi.mocked(fetch).mockResolvedValue(Response.json({ accepted: false }, { status }));
			const { sendFirstPartyGrowthEvent } = await import("@repo/utils/lib/conversion-transport");
			await expect(sendFirstPartyGrowthEvent(event)).rejects.toThrow(
				"ANALYTICS_OBSERVATION_NOT_ACCEPTED",
			);
		},
	);
	it("carries safe attribution independently of vendor configuration", async () => {
		const { sendFirstPartyGrowthEvent } = await import("@repo/utils/lib/conversion-transport");
		await sendFirstPartyGrowthEvent(event);
		expect(fetch).toHaveBeenCalledWith(
			"/api/analytics/events",
			expect.objectContaining({ keepalive: true, credentials: "same-origin" }),
		);
		const body = JSON.parse(vi.mocked(fetch).mock.calls[0]![1]!.body as string);
		expect(body).toMatchObject({
			path: "/create",
			observations: [{ id: expect.any(String), event }],
			firstTouch: { utmSource: "chatgpt.com", referrerOrigin: "https://chatgpt.com" },
		});
		expect(JSON.stringify(body)).not.toContain("private");
	});
	it("does not send after refusal or when the browser identifier changed", async () => {
		const { sendFirstPartyGrowthEvent } = await import("@repo/utils/lib/conversion-transport");
		document.cookie = "consent=false";
		await sendFirstPartyGrowthEvent(event);
		document.cookie = `consent=true; consent_version=2; ezpic_analytics_session=sha256:${"b".repeat(64)}`;
		await sendFirstPartyGrowthEvent(event);
		expect(fetch).not.toHaveBeenCalled();
	});
});

describe("image observation delivery", () => {
	const image = {
		name: "source_upload_started" as const,
		properties: { anonymousSessionHash: hash },
	};
	const bodies = () =>
		vi.mocked(fetch).mock.calls.map(([, options]) => JSON.parse(options?.body as string));
	it("shares a receipt up to the original deadline without waiting on a product action", async () => {
		vi.useFakeTimers();
		const { sendFirstPartyGrowthEvent: send } =
			await import("@repo/utils/lib/conversion-transport");
		const first = send(image);
		await vi.advanceTimersByTimeAsync(490);
		const second = send({ ...image, name: "guest_generation_admitted" });
		expect(fetch).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(10);
		await Promise.all([first, second]);
		expect(fetch).toHaveBeenCalledOnce();
		const [body] = bodies();
		expect(body.observations.map((item: { event: typeof image }) => item.event.name)).toEqual([
			"source_upload_started",
			"guest_generation_admitted",
		]);
		expect(body.observations[0].id).not.toBe(body.observations[1].id);
		expect(body.path).toBe("/create");
		expect(JSON.stringify(body)).not.toContain("private");
	});
	it("batches the guest RPC observation with the source stages under the existing deadline", async () => {
		vi.useFakeTimers();
		const { sendFirstPartyGrowthEvent: send } =
			await import("@repo/utils/lib/conversion-transport");
		const first = send(image);
		const second = send({
			name: "generation_journey_observed_v1",
			properties: {
				anonymousSessionHash: hash,
				journey: {
					version: 1,
					stage: "guest_generation_rpc_started",
					actionRef: "10000000-0000-4000-8000-00000000003d",
					publicModel: "image-gpt-image-2",
				},
			},
		});
		expect(fetch).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(500);
		await Promise.all([first, second]);
		expect(fetch).toHaveBeenCalledOnce();
		expect(bodies()[0].observations[1].event.properties.journey.stage).toBe(
			"guest_generation_rpc_started",
		);
	});
	it("groups the visible result with views but separates pages, purchases and different results", async () => {
		vi.useFakeTimers();
		const { sendFirstPartyGrowthEvent: send } =
			await import("@repo/utils/lib/conversion-transport");
		const first = send(image);
		window.location.pathname = "/";
		const second = send(image);
		await send(event);
		const visible = () =>
			send({
				name: "generation_journey_observed_v1",
				properties: {
					anonymousSessionHash: hash,
					journey: { version: 1, stage: "result_visible" },
				},
			});
		const result = visible();
		const view = send({ ...image, name: "guest_result_viewed" });
		const next = visible();
		await vi.runAllTimersAsync();
		await Promise.all([first, second, result, view, next]);
		expect(bodies().map(({ path, observations }) => [path, observations.length])).toEqual([
			["/create", 1],
			["/", 1],
			["/", 3],
			["/", 1],
		]);
	});
	it("keeps groups bounded and sends the remainder once on page exit", async () => {
		vi.useFakeTimers();
		const { MAX_IMAGE_OBSERVATIONS, sendFirstPartyGrowthEvent: send } =
			await import("@repo/utils/lib/conversion-transport");
		const all = Array.from({ length: MAX_IMAGE_OBSERVATIONS + 1 }, () => send(image));
		expect(fetch).toHaveBeenCalledOnce();
		Object.assign(document, { visibilityState: "hidden" });
		document.dispatchEvent(new Event("visibilitychange"));
		window.dispatchEvent(new Event("pagehide"));
		await vi.runAllTimersAsync();
		await Promise.all(all);
		expect(bodies().map((body) => body.observations.length)).toEqual([MAX_IMAGE_OBSERVATIONS, 1]);
	});
	it.each(["withdraw", "reaccept", "other-session", "privacy", "refusal"])(
		"does not mark a group delivered on %s",
		async (reason) => {
			vi.useFakeTimers();
			const { sendFirstPartyGrowthEvent: send } =
				await import("@repo/utils/lib/conversion-transport");
			const { invalidatePendingBrowserGrowthAnalytics } =
				await import("@repo/utils/lib/growth-analytics-browser");
			const rejected = [send(image), send(image)].map((receipt) =>
				expect(receipt).rejects.toThrow("ANALYTICS_OBSERVATION_NOT_ACCEPTED"),
			);
			if (reason === "withdraw") document.cookie = "consent=false";
			if (reason === "reaccept") invalidatePendingBrowserGrowthAnalytics();
			if (reason === "other-session")
				document.cookie = document.cookie.replace(hash, "sha256:" + "b".repeat(64));
			if (reason === "privacy") vi.stubGlobal("navigator", { globalPrivacyControl: true });
			if (reason === "refusal")
				vi.mocked(fetch).mockResolvedValueOnce(Response.json({ accepted: false }));
			window.dispatchEvent(new Event("pagehide"));
			await vi.runAllTimersAsync();
			await Promise.all(rejected);
			expect(fetch).toHaveBeenCalledTimes(reason === "refusal" ? 1 : 0);
		},
	);
});
