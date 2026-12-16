import { call } from "@orpc/server";
import { configuredImageProductKeys } from "@repo/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	getSession: vi.fn(),
	claimRegistered: vi.fn(),
	warn: vi.fn(),
}));

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: mocks.getSession } } }));
vi.mock("@repo/database/client", () => ({ db: {} }));
vi.mock("@repo/logs", () => ({ logger: { warn: mocks.warn } }));
vi.mock("@repo/database/media-editor", () => ({
	claimGenerationDraftTransaction: mocks.claimRegistered,
}));

import { claimGenerationDraft } from "./claim-generation-draft";

const claimToken = "c".repeat(43);

const context = {
	context: {
		headers: new Headers({ cookie: `media_draft_claim=${claimToken}` }),
		responseHeaders: new Headers(),
	},
};

describe("draft claim product availability", () => {
	afterEach(() => vi.unstubAllEnvs());
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("MEDIA_GENERATION_ENABLED", "true");
		vi.stubEnv("MEDIA_ENABLED_PROVIDERS", "kie");
		const executableProductKeys = configuredImageProductKeys();
		expect(executableProductKeys).toContain("image-gpt-image-2");
		mocks.claimRegistered.mockImplementation(async (input) => {
			if (input.allowedProductKeys.join(",") !== executableProductKeys.join(",")) {
				throw new Error("DRAFT_PRODUCT_POLICY_MISSING");
			}
			return { id: "draft_registered", productKey: "image-gpt-image-2", input: {} };
		});
	});

	it("retains the same claim after a failed transaction and consumes it only on successful retry", async () => {
		mocks.getSession.mockResolvedValue({
			session: { id: "session" },
			user: { id: "owner", isAnonymous: false },
		});
		const transaction = mocks.claimRegistered;
		const procedure = claimGenerationDraft;
		transaction.mockRejectedValueOnce(
			Object.assign(new Error("private database detail"), { code: "P2028" }),
		);
		const responseHeaders = new Headers();
		const options = { context: { headers: context.context.headers, responseHeaders } };
		await expect(call(procedure, undefined, options)).rejects.toThrow();
		expect(responseHeaders.getSetCookie()).toEqual([]);
		expect(mocks.warn).toHaveBeenCalledWith(
			"media.draft.claim.failed",
			expect.objectContaining({ stage: "ownership", recoverable: true, code: "P2028" }),
		);
		expect(JSON.stringify(mocks.warn.mock.calls)).not.toMatch(/private database detail|cccccccccc/);
		await call(procedure, undefined, options);
		expect(responseHeaders.getSetCookie().join("\n")).toContain("media_draft_claim=;");
		expect(transaction.mock.calls[0]?.[0]).toEqual(transaction.mock.calls[1]?.[0]);
	});

	it("retains the claim when the catalog is temporarily unavailable", async () => {
		mocks.getSession.mockResolvedValue({
			session: { id: "session" },
			user: { id: "owner", isAnonymous: false },
		});
		vi.stubEnv("MEDIA_ENABLED_PROVIDERS", "fal");
		const responseHeaders = new Headers();
		await expect(
			call(claimGenerationDraft, undefined, {
				context: { headers: context.context.headers, responseHeaders },
			}),
		).rejects.toThrow("DRAFT_SERVICE_UNAVAILABLE");
		expect(responseHeaders.getSetCookie()).toEqual([]);
		expect(mocks.claimRegistered).not.toHaveBeenCalled();
	});

	it("clears a truly unavailable draft credential without treating it as a technical retry", async () => {
		mocks.getSession.mockResolvedValue({
			session: { id: "session" },
			user: { id: "owner", isAnonymous: false },
		});
		mocks.claimRegistered.mockRejectedValueOnce(new Error("DRAFT_UNAVAILABLE"));
		const responseHeaders = new Headers();
		await expect(
			call(claimGenerationDraft, undefined, {
				context: { headers: context.context.headers, responseHeaders },
			}),
		).rejects.toThrow("DRAFT_UNAVAILABLE");
		expect(responseHeaders.getSetCookie().join("\n")).toContain("Max-Age=0");
	});

	it("allows a registered account to claim every currently executable image product", async () => {
		mocks.getSession.mockResolvedValue({
			session: { id: "session_registered" },
			user: { id: "user_registered", isAnonymous: false },
		});

		await expect(call(claimGenerationDraft, undefined, context)).resolves.toMatchObject({
			id: "draft_registered",
			productKey: "image-gpt-image-2",
		});
	});

	it("refuses an anonymous session before reading an account claim", async () => {
		mocks.getSession.mockResolvedValue({
			session: { id: "guest" },
			user: { id: "guest", isAnonymous: true },
		});
		await expect(call(claimGenerationDraft, undefined, context)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		expect(mocks.claimRegistered).not.toHaveBeenCalled();
	});
	it("returns preparation for a registered claim while expiring the sensitive claim cookie", async () => {
		mocks.getSession.mockResolvedValue({
			session: { id: "session_registered" },
			user: { id: "user_registered", isAnonymous: false },
		});
		mocks.claimRegistered.mockResolvedValue({
			id: "draft_pending",
			productKey: "image-gpt-image-2",
			input: { kind: "image-to-image", prompt: "Keep my instruction" },
			preparation: { promotionId: "copy-1", status: "COPYING" },
		});
		const responseHeaders = new Headers();
		const result = await call(claimGenerationDraft, undefined, {
			context: { headers: context.context.headers, responseHeaders },
		});
		expect(result).toMatchObject({
			id: "draft_pending",
			input: { kind: "image-to-image", prompt: "Keep my instruction" },
			preparation: { promotionId: "copy-1", status: "COPYING" },
		});
		expect(result.input).not.toHaveProperty("sourceAssetId");
		expect(responseHeaders.get("set-cookie")).toContain("media_draft_claim=;");
		expect(responseHeaders.get("set-cookie")).toContain("Max-Age=0");
	});
	it("limits registered claim preparation to its public fields and reason codes", async () => {
		mocks.getSession.mockResolvedValue({
			session: { id: "registered" },
			user: { id: "account", isAnonymous: false },
		});
		mocks.claimRegistered.mockResolvedValue({
			id: "draft",
			productKey: "image-gpt-image-2",
			input: {},
			preparation: {
				promotionId: "copy",
				status: "FAILED",
				reasonCode: "PRIVATE_STORAGE_DETAIL",
				leaseToken: "private-token",
				objectKey: "private-key",
			},
		});
		const result = await call(claimGenerationDraft, undefined, context);
		expect(result.preparation).toEqual({
			promotionId: "copy",
			status: "FAILED",
			reasonCode: "ACCOUNT_INPUT_COPY_UNAVAILABLE",
		});
	});
});
