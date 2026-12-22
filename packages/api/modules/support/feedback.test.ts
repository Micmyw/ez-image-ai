import { call } from "@orpc/server";
import { auth } from "@repo/auth";
import { createFeedbackTicket, SupportError } from "@repo/database";
import { persistGenerationJourneyConfirmation } from "@repo/utils/lib/generation-journey-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { supportRouter } from "./router";

vi.mock("@repo/auth", () => ({ auth: { api: { getSession: vi.fn() } } }));
vi.mock("@repo/database", () => ({
	createFeedbackTicket: vi.fn(),
	SupportError: class SupportError extends Error {
		constructor(readonly code: string) {
			super(code);
		}
	},
}));
vi.mock("@repo/database/media-editor", () => ({ recordGrowthEvent: vi.fn() }));
vi.mock("@repo/utils/lib/generation-journey-server", () => ({
	persistGenerationJourneyConfirmation: vi.fn().mockResolvedValue(true),
}));
vi.mock("@repo/notifications/admin-bots", () => ({ notifyAdminTicketEvent: vi.fn() }));

const input = {
	requestKey: crypto.randomUUID(),
	kind: "bug" as const,
	topic: "upload" as const,
	description: " Upload stops ",
	accountEmail: "helper@example.test",
};
const send = (data: unknown = input, origin = "https://example.test") =>
	call(supportRouter.feedback, data as typeof input, {
		context: {
			headers: new Headers({ origin, "cf-connecting-ip": "192.0.2.45" }),
			responseHeaders: new Headers(),
		},
	});
describe("feedback intake", () => {
	beforeEach(() => {
		vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://example.test");
		vi.stubEnv("MEDIA_TRUSTED_PROXY_PROVIDER", "cloudflare");
		vi.stubEnv("BETTER_AUTH_SECRET", "test-feedback-secret-aaaaaaaaaaaaaaaaaaaa");
		vi.mocked(auth.api.getSession).mockResolvedValue(null);
		vi.mocked(createFeedbackTicket).mockResolvedValue({
			created: true,
			ticket: { id: "receipt-1", createdByUserId: null, messages: [{ body: "private" }] },
		} as never);
	});
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.clearAllMocks();
	});
	it("accepts visitors without granting read access, attaching their email to an account or returning message text", async () => {
		expect(await send()).toEqual({ ticketId: "receipt-1", hasInbox: false });
		expect(createFeedbackTicket).toHaveBeenCalledWith(
			expect.objectContaining({
				body: "Upload stops",
				email: input.accountEmail,
				subject: "[Feedback: upload] Bug report",
				userId: null,
				guestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
			}),
		);
		expect(persistGenerationJourneyConfirmation).toHaveBeenCalledWith(
			expect.objectContaining({
				stage: "feedback_received",
				entityKey: "receipt-1",
				feedbackTopic: "upload",
			}),
			expect.anything(),
		);
		expect(
			JSON.stringify(vi.mocked(persistGenerationJourneyConfirmation).mock.calls),
		).not.toContain("Upload stops");
	});
	it("keeps anonymous sessions separate from registered accounts", async () => {
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "trial", isAnonymous: true },
			session: {},
		} as never);
		await send({ kind: "idea", description: "New colors", requestKey: input.requestKey });
		expect(createFeedbackTicket).toHaveBeenCalledWith(
			expect.objectContaining({ userId: null, email: null }),
		);
	});
	it("derives the owner from the active session and does not count a replay twice", async () => {
		vi.mocked(auth.api.getSession).mockResolvedValue({
			user: { id: "owner", isAnonymous: false },
			session: {},
		} as never);
		vi.mocked(createFeedbackTicket).mockResolvedValueOnce({
			created: false,
			ticket: { id: "old", createdByUserId: "owner" },
		} as never);
		expect(await send()).toEqual({ ticketId: "old", hasInbox: true });
		expect(createFeedbackTicket).toHaveBeenCalledWith(
			expect.objectContaining({ userId: "owner", guestHash: null }),
		);
		expect(persistGenerationJourneyConfirmation).not.toHaveBeenCalled();
	});
	it("rejects cross-origin and untrusted feedback fields before the write", async () => {
		await expect(send(input, "https://elsewhere.test")).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		for (const props of [
			{ userId: "spoof" },
			{ organizationId: "foreign" },
			{ description: "  " },
			{ description: "a".repeat(1501) },
			{ accountEmail: "bad" },
			{ topic: "invalid" },
			{ requestKey: "guessable" },
		]) {
			await expect(send({ ...input, ...props })).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
		expect(createFeedbackTicket).not.toHaveBeenCalled();
	});
	it.each([
		["RATE_LIMITED", "TOO_MANY_REQUESTS"],
		["CONFLICT", "CONFLICT"],
	] as const)("maps %s without claiming a successful receipt", async (reason, code) => {
		vi.mocked(createFeedbackTicket).mockRejectedValueOnce(new SupportError(reason));
		await expect(send()).rejects.toMatchObject({ code });
		expect(persistGenerationJourneyConfirmation).not.toHaveBeenCalled();
	});
});
