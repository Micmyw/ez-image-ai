import { createORPCClient } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { RouterClient } from "@orpc/server";
import { runWithRequestDefer } from "@repo/utils/request-lifecycle";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	findQuote: vi.fn(),
	createQuote: vi.fn(),
	createJob: vi.fn(),
	wake: vi.fn(),
}));
vi.mock("@repo/auth", () => ({
	auth: {
		handler: vi.fn(),
		api: {
			getSession: vi.fn(async () => ({
				user: { id: "owner" },
				session: { id: "session" },
			})),
		},
	},
}));
vi.mock("@repo/database/client", () => ({
	getRequestSqlDatabase: () => ({}),
	getSnapshotReader: () => ({}),
	db: {},
}));
vi.mock("@repo/database/media-editor", async (original) => ({
	...(await original<typeof import("@repo/database/media-editor")>()),
	findGenerationSubmissionQuote: fixture.findQuote,
	createGenerationJobTransaction: fixture.createJob,
}));
vi.mock("@repo/jobs", () => ({
	createProviderWebhookVerifierRegistry: () => ({ get: vi.fn(() => null) }),
}));
vi.mock("@repo/storage", () => ({
	checkStorageMetadataAccess: vi.fn(),
	putTemporaryReferenceObject: vi.fn(),
}));
vi.mock("@repo/payments", () => ({ paymentProviderNames: [], webhookHandler: vi.fn() }));
vi.mock("@repo/jobs/orchestration/client", () => ({ dispatchJob: fixture.wake, wakeJob: vi.fn() }));
vi.mock("@repo/logs", async (original) => ({
	...(await original<typeof import("@repo/logs")>()),
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() },
}));
vi.mock("./create-quote", async (original) => ({
	...(await original<typeof import("./create-quote")>()),
	createQuoteForUser: fixture.createQuote,
}));
vi.mock("../lib/generation-authorization", async (original) => ({
	...(await original<typeof import("../lib/generation-authorization")>()),
	assertGenerationAllowed: vi.fn(),
}));
vi.mock("../lib/plan-entitlement", () => ({
	loadUserPlanEntitlement: async () => ({ id: "creator" }),
}));
vi.mock("../lib/rate-limit", () => ({ enforceMediaRateLimit: vi.fn() }));
vi.mock("./create-generation", async (original) => ({
	...(await original<typeof import("./create-generation")>()),
	createGenerationForUser: fixture.createJob,
}));
vi.mock("../../../orpc/router", async () => ({
	router: {
		media: {
			submitGeneration: (await import("./submit-generation")).submitGeneration,
			createQuote: (await import("./create-quote")).createQuote,
		},
	},
}));

import { PromptConfirmationRequired } from "@repo/database/media-quotes";
import { logger } from "@repo/logs";

import { app } from "../../../index";
import { generationSubmissionIdentity } from "../lib/generation-submission-identity";
import type { submitGeneration } from "./submit-generation";

const input = {
	productKey: "image-nano-banana-2-lite" as const,
	expectedCredits: "5",
	idempotencyKey: "http-submission",
	input: {
		kind: "text-to-image" as const,
		prompt: "PRIVATE",
		skuKey: "nano-banana-2-lite-1k" as const,
		aspectRatio: "auto" as const,
	},
};
function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function timingRecords() {
	return vi
		.mocked(logger.info)
		.mock.calls.filter(([message]) => message === "media.flow.timing")
		.map(([, fields]) => fields);
}

beforeEach(() => {
	vi.clearAllMocks();
	fixture.findQuote.mockResolvedValue({ quote: null, recentRejection: null });
	fixture.createQuote.mockImplementation(async (ownerId, _input, _deps, submission) => ({
		id: submission.quoteId,
		productKey: input.productKey,
		credits: 5n,
		pricingSnapshot: {},
		expiresAt: new Date("2099-01-01"),
		admission: { preparedQuote: { ownerId, quoteId: submission.quoteId }, routeGraphOptions: {} },
	}));
	fixture.createJob.mockResolvedValue({
		job: {
			id: "job-http",
			createdAt: new Date("2026-12-12T01:00:00Z"),
			status: "RESERVED",
			version: 1,
			creditsReserved: 5n,
		},
		replayed: false,
		continuationEventIds: ["committed-http-event"],
	});
	fixture.wake.mockResolvedValue(undefined);
});

describe("managed generation HTTP admission", () => {
	it("returns only the expiration for a prepared draft without executing it", async () => {
		const { quoteId, fingerprint } = generationSubmissionIdentity("owner", input);
		fixture.findQuote.mockResolvedValueOnce({
			quote: {
				id: quoteId,
				ownerId: "owner",
				inputSnapshot: { submissionFingerprint: fingerprint },
				expiresAt: new Date("2099-01-01"),
				job: null,
			},
			recentRejection: null,
		});
		const { expectedCredits, idempotencyKey, ...draft } = input;
		const response = await app.request("/api/media/quotes", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ ...draft, preparation: { expectedCredits, idempotencyKey } }),
		});
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toContain("no-store");
		expect(await response.json()).toEqual({ expiresAt: "2099-01-01T00:00:00.000Z" });
		expect(fixture.createJob).not.toHaveBeenCalled();
		expect(fixture.wake).not.toHaveBeenCalled();
		expect(timingRecords()).toMatchObject([
			{
				stage: "request.http",
				stages: [{ stage: "request.identity" }, { stage: "admission.lookup" }],
			},
		]);
	});
	it("does not turn a disabled model into a duplicate prompt or begin a review", async () => {
		fixture.findQuote.mockRejectedValueOnce(new Error("MODEL_DISABLED"));
		const response = await app.request("/api/media/generations/submit", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(input),
		});
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ data: { code: "MODEL_DISABLED" } });
		expect(fixture.createQuote).not.toHaveBeenCalled();
		expect(fixture.createJob).not.toHaveBeenCalled();
		expect(fixture.wake).not.toHaveBeenCalled();
	});
	it.each(["prior-image", null])(
		"holds a duplicate or unreadable history (%s) before spending",
		async (jobId) => {
			fixture.findQuote.mockRejectedValueOnce(
				jobId ? new PromptConfirmationRequired(jobId) : new Error("read failed"),
			);
			const submit = (body: object) =>
				app.request("/api/media/generations/submit", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				});
			const held = await submit(input);
			expect(held.headers.get("cache-control")).toContain("no-store");
			expect(await held.json()).toEqual({ confirmation: { jobId } });
			expect(fixture.findQuote).toHaveBeenCalledExactlyOnceWith(
				"owner",
				expect.any(String),
				expect.anything(),
				input.productKey,
				expect.objectContaining({
					action: "media:generation",
					prompt: "PRIVATE",
					checkDuplicate: true,
				}),
			);
			expect(fixture.createQuote).not.toHaveBeenCalled();
			expect(fixture.createJob).not.toHaveBeenCalled();
			expect(fixture.wake).not.toHaveBeenCalled();
			const accepted = await submit({ ...input, confirmDuplicate: true });
			expect(await accepted.json()).toMatchObject({ job: { id: "job-http" } });
			expect(fixture.findQuote).toHaveBeenLastCalledWith(
				"owner",
				fixture.findQuote.mock.calls[0]![1],
				expect.anything(),
				input.productKey,
				expect.objectContaining({
					action: "media:generation",
					prompt: "PRIVATE",
					checkDuplicate: false,
				}),
			);
			expect(fixture.createJob).toHaveBeenCalledOnce();
			expect(fixture.wake).toHaveBeenCalledOnce();
		},
	);
	it.each(["rpc", "openapi"])(
		"returns %s admission before wake and records separate HTTP/background boundaries",
		async (transport) => {
			const wake = deferred();
			fixture.wake.mockReturnValue(wake.promise);
			const pending: Promise<unknown>[] = [];
			const result = await runWithRequestDefer(
				(task) => pending.push(task),
				async () => {
					if (transport === "rpc") {
						const client = createORPCClient<
							RouterClient<{ media: { submitGeneration: typeof submitGeneration } }>
						>(
							new RPCLink({
								url: "https://loopback.invalid/api/rpc",
								headers: { "x-request-id": "managed-media-http-test" },
								fetch: async (request) => app.fetch(request),
							}),
						);
						return client.media.submitGeneration(input);
					}
					const response = await app.request("/api/media/generations/submit", {
						method: "POST",
						headers: {
							"content-type": "application/json",
							"x-request-id": "managed-media-http-test",
						},
						body: JSON.stringify(input),
					});
					expect(response.status).toBe(200);
					return response.json();
				},
			);
			expect(result).toMatchObject({
				job: { id: "job-http", createdAt: "2026-12-12T01:00:00.000Z", creditsReserved: "5" },
			});
			// The accepted response retains both dispatch and journey-confirmation work.
			expect(pending).toHaveLength(2);
			expect(fixture.wake).toHaveBeenCalledWith(
				"media-deliver-events",
				{ eventIds: ["committed-http-event"] },
				{
					idempotencyKey: "generation-start:job-http:1",
					timeoutMs: 3000,
				},
			);
			expect(timingRecords()).toMatchObject([
				{
					stage: "request.http",
					requestId: "managed-media-http-test",
					stages: expect.arrayContaining(
						["request.identity", "admission.lookup", "admission.commit_to_wake.start"].map(
							(stage) => expect.objectContaining({ stage }),
						),
					),
				},
			]);
			const stages = () => timingRecords().map((record) => record?.stage);
			expect(stages()).not.toContain("background.dispatch");
			wake.resolve();
			await Promise.all(pending);
			expect(stages()).toContain("background.dispatch");
			expect(stages()).toContain("admission.commit_to_wake.complete");
			expect(stages()).not.toContain("admission.dispatch");
			expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain("PRIVATE");
		},
	);

	it("waits for dispatch through the Node HTTP path", async () => {
		const wake = deferred();
		const started = deferred();
		fixture.wake.mockImplementation(() => {
			started.resolve();
			return wake.promise;
		});
		let returned = false;
		const response = Promise.resolve(
			app.request("/api/media/generations/submit", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(input),
			}),
		).then((response) => {
			returned = true;
			return response;
		});
		await started.promise;
		expect(returned).toBe(false);
		wake.resolve();
		expect((await response).status).toBe(200);
		expect(timingRecords()).toMatchObject([
			{
				stage: "request.http",
				stages: expect.arrayContaining([expect.objectContaining({ stage: "admission.dispatch" })]),
			},
		]);
	});
});
