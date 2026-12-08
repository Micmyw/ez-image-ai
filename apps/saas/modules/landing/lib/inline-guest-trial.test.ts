import { describe, expect, it, vi } from "vitest";

import { prepareInlineGuestTrial } from "./inline-guest-trial";

const handoff = {
	action: "/draft/continue" as const,
	claimToken: "c".repeat(43),
	productKey: "image-minimax-h3" as const,
	skuKey: "minimax-h3-1k" as const,
	accessHint: "guest-trial" as const,
};

describe("inline guest preparation", () => {
	it.each([true, false])(
		"negotiates claim on submit with an existing session (%s)",
		async (supported) => {
			const fetcher = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(
					Response.json({ status: "SESSION_READY", ...(supported && { claimOnSubmit: true }) }),
				)
				.mockResolvedValueOnce(Response.json({ status: "READY" }));
			await expect(prepareInlineGuestTrial(handoff, fetcher, undefined, true)).resolves.toBe(
				supported,
			);
			expect((fetcher.mock.calls[0]![1]!.body as URLSearchParams).get("claimOnSubmit")).toBe("1");
			expect(fetcher.mock.calls.map(([, options]) => options?.method ?? "GET")).toEqual(
				supported ? ["POST"] : ["POST", "GET"],
			);
		},
	);
	it.each(["/gta-6-wallpaper", "/gta-loading-screen-generator"])(
		"retains the original tool %s through the existing HttpOnly handoff",
		async (path) => {
			const fetcher = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(Response.json({ status: "SESSION_READY" }))
				.mockResolvedValueOnce(Response.json({ status: "READY" }));
			await prepareInlineGuestTrial(handoff, fetcher, path);
			expect((fetcher.mock.calls[0]![1]!.body as URLSearchParams).get("returnTo")).toBe(path);
		},
	);
	it("keeps the same claim in the POST body, prepares the session and claims without navigation", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({ status: "BOOTSTRAP_REQUIRED" }))
			.mockResolvedValueOnce(Response.json({ user: { id: "guest" } }))
			.mockResolvedValueOnce(Response.json({ status: "READY" }));
		await prepareInlineGuestTrial(handoff, fetcher);
		expect(fetcher.mock.calls.map(([path]) => path)).toEqual([
			"/draft/continue",
			"/api/auth/sign-in/anonymous",
			"/draft/continue",
		]);
		const body = fetcher.mock.calls[0]![1]?.body;
		expect(body).toBeInstanceOf(URLSearchParams);
		expect((body as URLSearchParams).get("claimToken")).toBe(handoff.claimToken);
		expect(fetcher.mock.calls.every(([, options]) => options?.redirect === "error")).toBe(true);
	});

	it("reuses an existing anonymous session without creating another", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({ status: "SESSION_READY" }))
			.mockResolvedValueOnce(Response.json({ status: "READY" }));
		await prepareInlineGuestTrial(handoff, fetcher);
		expect(fetcher).toHaveBeenCalledTimes(2);
		expect(fetcher.mock.calls.every(([path]) => path === "/draft/continue")).toBe(true);
	});

	it("retries one recoverable claim with the same session and without reposting credentials", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({ status: "BOOTSTRAP_REQUIRED" }))
			.mockResolvedValueOnce(Response.json({ user: { id: "guest" } }))
			.mockResolvedValueOnce(Response.json({ code: "DRAFT_RETRY_REQUIRED" }, { status: 503 }))
			.mockResolvedValueOnce(Response.json({ status: "READY" }));
		await prepareInlineGuestTrial(handoff, fetcher);
		expect(fetcher.mock.calls.map(([path, options]) => [path, options?.method ?? "GET"])).toEqual([
			["/draft/continue", "POST"],
			["/api/auth/sign-in/anonymous", "POST"],
			["/draft/continue", "GET"],
			["/draft/continue", "GET"],
		]);
		expect(fetcher.mock.calls[3]?.[1]).toBe(fetcher.mock.calls[2]?.[1]);
		expect(fetcher.mock.calls[3]?.[1]?.body).toBeUndefined();
	});

	it("surfaces a second recoverable claim failure without another retry", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({ status: "SESSION_READY" }))
			.mockImplementation(async () =>
				Response.json({ code: "DRAFT_RETRY_REQUIRED" }, { status: 503 }),
			);
		await expect(prepareInlineGuestTrial(handoff, fetcher)).rejects.toThrow("DRAFT_RETRY_REQUIRED");
		expect(fetcher).toHaveBeenCalledTimes(3);
	});

	it("does not retry an unavailable or unclassified claim", async () => {
		for (const [status, code] of [
			[410, "DRAFT_UNAVAILABLE"],
			[503, "OTHER_ERROR"],
		] as const) {
			const fetcher = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(Response.json({ status: "SESSION_READY" }))
				.mockResolvedValueOnce(Response.json({ code }, { status }));
			await expect(prepareInlineGuestTrial(handoff, fetcher)).rejects.toThrow(code);
			expect(fetcher).toHaveBeenCalledTimes(2);
		}
	});

	it("stops on uncertain bootstrap failure without replay or generation", async () => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({ status: "BOOTSTRAP_REQUIRED" }))
			.mockRejectedValueOnce(new Error("network timeout"));
		await expect(prepareInlineGuestTrial(handoff, fetcher)).rejects.toThrow("network timeout");
		expect(fetcher).toHaveBeenCalledTimes(2);
	});

	it("leaves paid and changed-account requests to the account flow", async () => {
		const fetcher = vi.fn<typeof fetch>();
		await expect(
			prepareInlineGuestTrial({ ...handoff, accessHint: "paid-account" }, fetcher),
		).rejects.toThrow("ACCOUNT_HANDOFF_REQUIRED");
		expect(fetcher).not.toHaveBeenCalled();
		fetcher.mockResolvedValueOnce(
			Response.json({ code: "ACCOUNT_HANDOFF_REQUIRED" }, { status: 409 }),
		);
		await expect(prepareInlineGuestTrial(handoff, fetcher)).rejects.toThrow(
			"ACCOUNT_HANDOFF_REQUIRED",
		);
		expect(fetcher).toHaveBeenCalledTimes(1);
	});
});
