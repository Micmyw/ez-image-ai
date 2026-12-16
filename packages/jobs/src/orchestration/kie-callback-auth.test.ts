import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import { imageResultFixture } from "../realtime/image-result.fixture";
import { kieCompletionCallbackUrl, verifyKieCompletionCallback } from "./kie-callback-auth";

const environment = {
	NEXT_PUBLIC_SAAS_URL: "https://example.test",
	WORKFLOWS_DISPATCH_SECRET: "x".repeat(32),
};
describe("Kie completion capabilities", () => {
	it("authenticates the output owner, format and expiry without reading the database", () => {
		const { context } = imageResultFixture();
		const url = new URL(kieCompletionCallbackUrl(context.attemptId, environment, context)!);
		expect(verifyKieCompletionCallback(url, environment.WORKFLOWS_DISPATCH_SECRET)).toEqual({
			attemptId: context.attemptId,
			context,
		});
		url.searchParams.set(
			"context",
			Buffer.from(JSON.stringify({ ...context, ownerId: "attacker" })).toString("base64url"),
		);
		expect(verifyKieCompletionCallback(url, environment.WORKFLOWS_DISPATCH_SECRET)).toBeNull();
	});
	it("rejects retired signatures and removal of the review context", () => {
		const { context } = imageResultFixture();
		const { WORKFLOWS_DISPATCH_SECRET: secret } = environment;
		const url = new URL(kieCompletionCallbackUrl(context.attemptId, environment, context)!);
		url.searchParams.delete("context");
		expect(verifyKieCompletionCallback(url, secret)).toBeNull();
		url.searchParams.set(
			"token",
			createHmac("sha256", secret)
				.update(`kie-completion:v1:${context.attemptId}`)
				.digest("base64url"),
		);
		expect(verifyKieCompletionCallback(url, secret)).toBeNull();
	});
	it("keeps a signed attempt wake after the review context expires", () => {
		const { context } = imageResultFixture();
		const url = new URL(
			kieCompletionCallbackUrl(context.attemptId, environment, {
				...context,
				expiresAt: Date.now() - 1,
			})!,
		);
		expect(verifyKieCompletionCallback(url, environment.WORKFLOWS_DISPATCH_SECRET)).toEqual({
			attemptId: context.attemptId,
		});
	});
	it("binds notifications to one attempt without exposing the shared secret", () => {
		const url = new URL(kieCompletionCallbackUrl("attempt-1", environment)!);
		expect(url.pathname).toBe("/api/webhooks/ai/kie");
		expect(url.href).not.toContain(environment.WORKFLOWS_DISPATCH_SECRET);
		expect(verifyKieCompletionCallback(url, environment.WORKFLOWS_DISPATCH_SECRET)).toEqual({
			attemptId: "attempt-1",
		});
		url.searchParams.set("attempt", "attempt-2");
		expect(verifyKieCompletionCallback(url, environment.WORKFLOWS_DISPATCH_SECRET)).toBeNull();
	});
	it("fails closed without a valid signature or secure public callback origin", () => {
		const url = new URL(kieCompletionCallbackUrl("attempt-1", environment)!);
		expect(verifyKieCompletionCallback(url, "y".repeat(32))).toBeNull();
		expect(verifyKieCompletionCallback(url, undefined)).toBeNull();
		url.searchParams.set("token", "invalid");
		expect(verifyKieCompletionCallback(url, environment.WORKFLOWS_DISPATCH_SECRET)).toBeNull();
		expect(kieCompletionCallbackUrl("attempt-1", {})).toBeUndefined();
		expect(
			kieCompletionCallbackUrl("attempt-1", {
				...environment,
				NEXT_PUBLIC_SAAS_URL: "http://localhost:3000",
			}),
		).toBeUndefined();
	});
});
