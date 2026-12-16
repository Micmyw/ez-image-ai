import { generationDiagnosticsSchema } from "@repo/utils/lib/generation-diagnostics";
import { createGrowthAnalyticsDispatcher } from "@repo/utils/lib/growth-analytics";
import { registerBrowserGrowthAnalytics } from "@repo/utils/lib/growth-analytics-browser";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { observeGenerationNsfwRejection } from "./generation-nsfw-observation";

const send = vi.fn();

const actionRef = "10000000-0000-4000-8000-000000000001";
const publicModel = "image-gpt-image-2";
const promptError = (message: string, moderationReason?: string) =>
	Object.assign(new Error(message), { data: { moderationReason, prompt: "private" } });
const referenceError = (message: string, moderationReason?: string) =>
	Object.assign(new Error(message), { moderationReason, assetId: "private" });

describe("image rejections before job admission", () => {
	beforeEach(() => {
		registerBrowserGrowthAnalytics({
			trackBrowserGrowthEvent: createGrowthAnalyticsDispatcher({ hasConsent: () => true, send })
				.track,
			generationDiagnosticsSchema,
		});
		vi.stubGlobal("document", { cookie: "consent=true; consent_version=2" });
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		send.mockClear();
	});

	it.each([
		promptError("CONTENT_NOT_ALLOWED", "sexualContent"),
		referenceError("GUEST_UPLOAD_CONTENT_REJECTED", "sexualContent"),
	])("keeps only the action reference, model and category for %s", (error) => {
		observeGenerationNsfwRejection(actionRef, publicModel, error);
		expect(send).toHaveBeenCalledExactlyOnceWith(
			{
				name: "generation_journey_observed_v1",
				properties: {
					journey: {
						version: 1,
						stage: "generation_failed_observed",
						reason: "nsfw_rejected",
						actionRef,
						publicModel,
					},
				},
			},
			{ dedupeKey: `journey:v1:generation_failed_observed:${actionRef}` },
		);
	});

	it("ignores technical errors, reviews and rejections without an explicit NSFW reason", () => {
		for (const error of [
			promptError("CONTENT_NOT_ALLOWED"),
			promptError("CONTENT_NOT_ALLOWED", "restrictedContent"),
			promptError("CONTENT_NOT_ALLOWED", "violence"),
			promptError("CONTENT_REVIEW_REQUIRED", "sexualContent"),
			promptError("SAFETY_CHECK_UNAVAILABLE", "sexualContent"),
			referenceError("GUEST_UPLOAD_CONTENT_REJECTED"),
			referenceError("GUEST_UPLOAD_REVIEW_REQUIRED", "sexualContent"),
			referenceError("GUEST_UPLOAD_COMPLETION_TIMEOUT", "sexualContent"),
		])
			observeGenerationNsfwRejection(actionRef, publicModel, error);
		expect(send).not.toHaveBeenCalled();
	});

	it("skips unlinked clicks and respects consent withdrawal", () => {
		const error = promptError("CONTENT_NOT_ALLOWED", "sexualContent");
		observeGenerationNsfwRejection(undefined, publicModel, error);
		observeGenerationNsfwRejection("invalid", publicModel, error);
		vi.stubGlobal("document", { cookie: "consent=false" });
		observeGenerationNsfwRejection(actionRef, publicModel, error);
		expect(send).not.toHaveBeenCalled();
	});
});
