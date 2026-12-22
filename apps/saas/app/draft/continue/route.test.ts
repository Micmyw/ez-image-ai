import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	claimRegistered: vi.fn(),
	effectReturn: vi.fn(),
	warn: vi.fn(),
}));

vi.mock("@repo/api/modules/media/procedures/claim-generation-draft", () => ({
	claimGenerationDraft: { callable: mocks.claimRegistered },
}));
vi.mock("@repo/logs", () => ({ logger: { warn: mocks.warn } }));
vi.mock("../../../modules/effects/lib/editor-return.server", () => ({
	resolvePublishedEffectReturnPath: mocks.effectReturn,
}));

import { GET } from "./route";

describe("draft continuation identity router", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://app.test");
		mocks.claimRegistered.mockReturnValue(async () => ({ id: "draft_1" }));
		mocks.effectReturn.mockReturnValue(null);
	});

	afterEach(() => vi.unstubAllEnvs());
	it.each(["/gta-6-wallpaper", "/gta-loading-screen-generator", "/reference-image-editor"])(
		"returns a registered claimed photo to its original editor %s",
		async (path) => {
			const response = await GET(
				new Request("https://app.test/draft/continue", {
					headers: { cookie: `media_effect_return=${encodeURIComponent(path)}` },
				}),
			);
			expect(response.headers.get("location")).toBe(`https://app.test${path}`);
			expect(response.headers.getSetCookie().join("\n")).toContain(`Path=${path}`);
			expect(mocks.claimRegistered).toHaveBeenCalledOnce();
		},
	);
	it.each([
		{ failed: false, target: "/create" },
		{ failed: true, target: "/create?draftError=unavailable" },
	])(
		"keeps $target on the canonical site when the internal request host differs",
		async ({ failed, target }) => {
			vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://public.ezpic.test");
			const selectedClaim = mocks.claimRegistered;
			if (failed)
				selectedClaim.mockReturnValue(async () => {
					throw new Error("DRAFT_UNAVAILABLE");
				});

			const response = await GET(new Request("http://localhost:3100/draft/continue"));

			expect(response.headers.get("location")).toBe(`https://public.ezpic.test${target}`);
			expect(selectedClaim).toHaveBeenCalledOnce();
			const cookies = response.headers.getSetCookie();
			expect(cookies).toEqual(
				expect.arrayContaining([expect.stringContaining("media_draft_claim=;")]),
			);
			if (!failed) {
				expect(cookies).toEqual(
					expect.arrayContaining([expect.stringContaining("media_claimed_draft=draft_1;")]),
				);
			}
		},
	);

	it("claims for a registered session and routes to the existing editor", async () => {
		const response = await GET(new Request("https://app.test/draft/continue"));

		expect(response.headers.get("location")).toBe("https://app.test/create");
		expect(mocks.claimRegistered).toHaveBeenCalledOnce();
		const recoveryCookie = response.headers
			.getSetCookie()
			.find((cookie) => cookie.startsWith("media_claimed_draft="));
		expect(recoveryCookie).toContain("Max-Age=86400");
		expect(recoveryCookie).toContain("HttpOnly");
	});
	it.each(["/blog/1980s-ai-photo", "/effects/1980s-ai-photo"])(
		"keeps a registered draft and its cookie on the validated article route from %s",
		async (pathname) => {
			const savedReturn = `${pathname}?preset=studio-portrait`;
			const canonical = "/blog/1980s-ai-photo?preset=studio-portrait";
			mocks.effectReturn.mockReturnValue(canonical);
			const response = await GET(
				new Request("https://app.test/draft/continue", {
					headers: { cookie: `media_effect_return=${encodeURIComponent(savedReturn)}` },
				}),
			);
			expect(mocks.effectReturn).toHaveBeenCalledWith(savedReturn);
			expect(response.headers.get("location")).toBe(`https://app.test${canonical}`);
			expect(response.headers.getSetCookie().join("\n")).toContain("Path=/blog/1980s-ai-photo");
			expect(response.headers.getSetCookie().join("\n")).not.toContain("Path=/effects/");
		},
	);

	it("keeps an unavailable draft on its validated article and selected preset", async () => {
		mocks.effectReturn.mockReturnValue("/blog/1980s-ai-photo?preset=studio-portrait");
		mocks.claimRegistered.mockReturnValue(async () => {
			throw new Error("DRAFT_UNAVAILABLE");
		});
		const response = await GET(new Request("https://app.test/draft/continue"));
		expect(response.headers.get("location")).toBe(
			"https://app.test/blog/1980s-ai-photo?preset=studio-portrait&draftError=unavailable",
		);
		expect(response.headers.getSetCookie().join("\n")).not.toContain("media_claimed_draft=");
	});

	it("falls back to the ordinary editor when an article return fails publication validation", async () => {
		const savedReturn = "/blog/unpublished-photo-idea?preset=studio-portrait";
		const response = await GET(
			new Request("https://app.test/draft/continue", {
				headers: { cookie: `media_effect_return=${encodeURIComponent(savedReturn)}` },
			}),
		);
		expect(mocks.effectReturn).toHaveBeenCalledWith(savedReturn);
		expect(response.headers.get("location")).toBe("https://app.test/create");
		expect(response.headers.getSetCookie().join("\n")).toContain("Path=/create");
	});

	it("preserves the account claim on a temporary failure", async () => {
		const claim = mocks.claimRegistered;
		claim.mockReturnValueOnce(async () => {
			throw Object.assign(new Error("private SQL"), { code: "P2028" });
		});
		const request = new Request("https://app.test/draft/continue", {
			headers: { cookie: "media_draft_claim=secret" },
		});
		const failed = await GET(request);
		expect(failed.headers.get("location")).toBe("https://app.test/draft/retry");
		expect(failed.headers.getSetCookie()).toEqual([]);
		expect(failed.headers.get("cache-control")).toBe("private, no-store");
		expect(mocks.warn).toHaveBeenCalledWith("media.draft.handoff.failed", {
			stage: "claim",
			recoverable: true,
			code: "P2028",
		});
		expect(JSON.stringify(mocks.warn.mock.calls)).not.toMatch(/secret|private SQL/);
		const recovered = await GET(request);
		expect(recovered.headers.get("location")).toBe("https://app.test/create");
		expect(recovered.headers.getSetCookie().join("\n")).toContain("media_draft_claim=;");
	});

	it("keeps the handoff recoverable when session storage is temporarily unavailable", async () => {
		mocks.claimRegistered.mockReturnValueOnce(async () => {
			throw new Error("connection interrupted");
		});
		const response = await GET(new Request("https://app.test/draft/continue"));
		expect(response.headers.get("location")).toBe("https://app.test/draft/retry");
		expect(response.headers.getSetCookie()).toEqual([]);
	});

	it("sends a missing session to login without exposing or consuming the claim", async () => {
		mocks.claimRegistered.mockReturnValueOnce(async () => {
			throw Object.assign(new Error("session required"), { code: "UNAUTHORIZED" });
		});
		const response = await GET(new Request("https://app.test/draft/continue"));
		expect(response.headers.get("location")).toBe(
			"https://app.test/login?redirectTo=%2Fdraft%2Fcontinue",
		);
		expect(response.headers.get("cache-control")).toContain("no-store");
		expect(response.headers.getSetCookie()).toEqual([]);
	});
});
