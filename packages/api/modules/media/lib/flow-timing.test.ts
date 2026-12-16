import { describe, expect, it, vi } from "vitest";

const log = vi.hoisted(() => vi.fn());
vi.mock("@repo/logs", () => ({ logger: { info: log } }));
import { createFlowTiming, TEXT_POLICY_RESULT_STAGE } from "./flow-timing";
import { generationEligibilityRejection } from "./generation-eligibility-reason";
import { TextModerationError } from "./public-moderation-reason";

describe("flow timing", () => {
	it("retains a failed observed span without serializing its error", () => {
		createFlowTiming().mark("callback.db.transaction-finish", 20, undefined, "error");
		expect(log).toHaveBeenLastCalledWith(
			"media.flow.timing",
			expect.objectContaining({
				stage: "callback.db.transaction-finish",
				stageMs: 20,
				outcome: "error",
			}),
		);
	});
	it("measures success and failure without logging values or error payloads", async () => {
		let now = 10;
		const timing = createFlowTiming({ requestId: "request-1" }, () => now);
		await expect(
			timing.measure("status.query", async () => {
				now += 25;
				return { prompt: "secret prompt", url: "https://private.test/token" };
			}),
		).resolves.toHaveProperty("prompt");
		timing.bind({ jobId: "job-1", assetId: "asset-1" });
		await expect(
			timing.measure("status.sign", async () => {
				now += 5;
				throw new Error("private token");
			}),
		).rejects.toThrow("private token");
		expect(log).toHaveBeenCalledWith(
			"media.flow.timing",
			expect.objectContaining({
				requestId: "request-1",
				stage: "status.query",
				stageMs: 25,
				outcome: "ok",
			}),
		);
		expect(log).toHaveBeenLastCalledWith(
			"media.flow.timing",
			expect.objectContaining({
				jobId: "job-1",
				assetId: "asset-1",
				stageMs: 5,
				elapsedMs: 30,
				outcome: "error",
				connectionWaitMs: null,
				sqlExecutionMs: null,
			}),
		);
		expect(JSON.stringify(log.mock.calls)).not.toMatch(/secret|private|https/);
	});
	it("accepts only correlation identifiers even if a caller supplies extra data", () => {
		const timing = createFlowTiming({ requestId: "r", prompt: "secret" } as never);
		timing.bind({ jobId: "j", token: "secret" } as never);
		timing.mark("status.authorization", 0, { assetId: "a", url: "private" } as never);
		expect(JSON.stringify(log.mock.lastCall)).not.toMatch(/secret|private|prompt|token/);
	});
	it("groups concurrent previews without losing their asset IDs or logging arguments", async () => {
		log.mockClear();
		let now = 1;
		const timing = createFlowTiming({ requestId: "req", groupUntil: "request.http" }, () => now);
		await timing.measure("request.http", async () => {
			now = 4;
			timing.bind({ jobId: "j" });
			for (const id of ["one", "two"])
				timing.mark("status.preview", 1, { assetId: id, token: "private" } as never);
			expect(log).not.toHaveBeenCalled();
		});
		expect(log).toHaveBeenCalledExactlyOnceWith(
			"media.flow.timing",
			expect.objectContaining({
				stage: "request.http",
				jobId: "j",
				stageMs: 3,
				stages: ["one", "two"].map((assetId) => ({
					assetId,
					stage: "status.preview",
					stageMs: 1,
					elapsedMs: 3,
					outcome: "ok",
				})),
			}),
		);
		expect(JSON.stringify(log.mock.calls)).not.toContain("private");
	});
	it("logs late dispatch once without changing the response record", async () => {
		log.mockClear();
		const timing = createFlowTiming({ requestId: "req", groupUntil: "request.http" });
		await timing.measure("request.http", async () => {
			timing.mark("request.identity", 1);
			timing.bind({ jobId: "job" });
			timing.mark("admission.committed", 2);
		});
		timing.mark("background.dispatch", 3);
		expect(log).toHaveBeenCalledTimes(2);
		expect(log.mock.calls[0]?.[1]).toMatchObject({
			stage: "request.http",
			jobId: "job",
			stages: [{ stage: "request.identity" }, { stage: "admission.committed" }],
		});
		expect(log.mock.calls[1]?.[1]).toMatchObject({
			stage: "background.dispatch",
			jobId: "job",
			requestId: "req",
		});
		expect(log.mock.calls[1]?.[1]).not.toHaveProperty("stages");
	});
	it("does not turn an untyped quote failure into a policy refusal", async () => {
		const error = new Error("CONTENT_NOT_ALLOWED: private provider text");
		await expect(
			createFlowTiming({ requestId: "request-untagged" }).measure(
				"admission.text-policy-result",
				async () => {
					throw error;
				},
			),
		).rejects.toBe(error);
		expect(log).toHaveBeenLastCalledWith(
			"media.flow.timing",
			expect.objectContaining({ outcome: "error", textPolicyReason: "unknown" }),
		);
		expect(JSON.stringify(log.mock.lastCall)).not.toContain("private provider text");
	});
	it("keeps only public reasons when the request groups a refusal and eligibility diagnostics", async () => {
		log.mockClear();
		const timing = createFlowTiming({ requestId: "grouped", groupUntil: "request.http" });
		const rejection = TextModerationError.fromRecordedRejection({
			decision: "REJECT",
			ruleVersion: "test-rule",
			reasonCode: "SEEAPI_TEXT_CONTENT_NOT_ALLOWED",
			evidence: { seeapiText: { flagged: true, categories: { violence: { flagged: true } } } },
		});
		expect(rejection).toBeInstanceOf(TextModerationError);
		await timing.measure("request.http", async () => {
			await expect(
				timing.measure("admission.lookup", async () => {
					throw rejection;
				}),
			).rejects.toBe(rejection);
			await expect(
				timing.measure("admission.eligibility", async () => {
					throw generationEligibilityRejection("MODEL_DISABLED");
				}),
			).rejects.toThrow("MODEL_DISABLED");
		});
		expect(log).toHaveBeenCalledOnce();
		const payload = log.mock.calls[0]?.[1];
		expect(payload).toMatchObject({
			requestId: "grouped",
			stages: [
				{
					stage: TEXT_POLICY_RESULT_STAGE,
					stageMs: 0,
					outcome: "error",
					textPolicyReason: "CONTENT_NOT_ALLOWED",
				},
				{ stage: "admission.lookup", outcome: "error" },
				{ stage: "admission.eligibility", outcome: "error", eligibilityReason: "MODEL_DISABLED" },
			],
		});
		expect(JSON.stringify(payload)).not.toMatch(/evidence|violence|SEEAPI_TEXT|flagged/);
	});
	it("keeps a successful operation successful even if the logging sink fails", async () => {
		log.mockImplementationOnce(() => {
			throw new Error("sink unavailable");
		});
		await expect(
			createFlowTiming().measure("admission.committed", async () => "committed"),
		).resolves.toBe("committed");
	});
});
