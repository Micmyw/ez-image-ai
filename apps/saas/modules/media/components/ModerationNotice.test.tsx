import { NextIntlClientProvider } from "next-intl";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import german from "../../../../../packages/i18n/translations/de/saas.json";
import english from "../../../../../packages/i18n/translations/en/saas.json";
import { ModerationNotice } from "./ModerationNotice";

const job = {
	id: "job-support-reference",
	status: "FAILED",
	failureReason: "CONTENT_NOT_ALLOWED",
	creditsCharged: "17",
};

function render(overrides: Record<string, unknown>, locale = "en") {
	return renderToStaticMarkup(
		<NextIntlClientProvider
			locale={locale}
			timeZone="UTC"
			messages={locale === "de" ? german : english}
		>
			<ModerationNotice job={{ ...job, ...overrides }} />
		</NextIntlClientProvider>,
	);
}

describe("customer moderation feedback", () => {
	it("explains a confirmed rejection while its credits are still reserved", () => {
		const markup = render({
			failureCode: "PROVIDER_POLICY_REJECTED_BILLING_PENDING",
			creditsCharged: "0",
		});
		expect(markup).toContain("The generation provider rejected");
		expect(markup).toContain("Your credits are still reserved.");
		expect(markup).toContain("We haven’t confirmed whether they’ll be charged or released.");
		expect(markup).toContain("Don’t submit the same request again while we check.");
		expect(markup).toContain('href="/contact#report-content"');
		expect(markup).not.toMatch(/sexually explicit|NSFW|choose a different reference image/i);
		expect(markup).not.toMatch(
			/No credits were charged|quoted credits were charged|credits were released/i,
		);
	});

	it.each(["en", "de"])("describes the actual reserved funding in %s", (locale) => {
		const copy = locale === "de" ? german.media.safety.billing : english.media.safety.billing;
		const pending = {
			failureCode: "PROVIDER_POLICY_REJECTED_BILLING_PENDING",
			creditsCharged: "0",
		};
		expect(render(pending, locale)).toContain(copy.pending);
		expect(render({ ...pending, fundingSource: "IMAGE_PASS" }, locale)).toContain(copy.pendingPass);
	});

	it.each(["en", "de"])(
		"explains a charged provider rejection without claiming an output or used waiver in %s",
		(locale) => {
			const markup = render(
				{
					failureCode: "PROVIDER_POLICY_REJECTED_CHARGED",
					moderationBilling: "CHARGED",
				},
				locale,
			);
			expect(markup).toContain(
				locale === "en" ? "The generation provider rejected" : "Der Generierungsanbieter hat",
			);
			expect(markup).toContain("17");
			expect(markup).toContain(
				locale === "en"
					? "The provider did not give a more specific reason."
					: "Der Anbieter hat keinen genaueren Grund angegeben.",
			);
			expect(markup).not.toMatch(/restricted by our policy|laut unserer Richtlinie/i);
			expect(markup).not.toContain("The image was generated");
			expect(markup).not.toContain("waiver had already been used");
			expect(markup).not.toContain("Don’t submit the same request again while we check.");
			expect(markup).not.toContain("{credits}");
		},
	);
	it("separates the outcome, charge, next step and appeal without exposing detector data", () => {
		const markup = render({ moderationBilling: "CHARGED", moderationReason: "sexualContent" });
		expect(markup).toContain("This result cannot be shown");
		expect(markup).toContain("sexually explicit content");
		expect(markup).toContain("17 credits were charged");
		expect(markup).toContain("Edit the instruction or choose a different reference image");
		expect(markup).toContain('href="/terms"');
		expect(markup).toContain('href="/contact#report-content"');
		expect(markup).toContain("job-support-reference");
		expect(markup).not.toMatch(/waffo|seeapi|NSFW|CONTENT_NOT_ALLOWED|No credits were charged/i);
	});
	it("identifies a confirmed adult-content reference and directs the user to replace it", () => {
		const markup = render({
			creditsCharged: "0",
			failureCode: "NO_USABLE_OUTPUT",
			moderationReason: "sexualContent",
			moderationStage: "input",
		});
		expect(markup).toContain("Please choose another image");
		expect(markup).toContain("sexually explicit content or suggestive material");
		expect(markup).toContain("Choose a different reference image");
		expect(markup).toContain("No credits were charged");
		expect(markup).not.toMatch(/The image was generated|NO_USABLE_OUTPUT|SeeAPI/i);
	});
	it("explains the preserved historical waiver without offering it to new jobs", () => {
		const markup = render({ creditsCharged: "0", moderationBilling: "WAIVED" });
		expect(markup).toContain("No credits were charged");
		expect(markup).toContain("one-time waiver in this generation");
		expect(markup).toContain("saved pricing policy was used");
	});
	it("never turns an unavailable review into a violation or prompts another paid attempt", () => {
		const markup = render({
			creditsCharged: "0",
			failureReason: "SAFETY_CHECK_UNAVAILABLE",
			moderationReason: "sexualContent",
		});
		expect(markup).toContain("complete the safety check");
		expect(markup).toContain("not a confirmed content violation");
		expect(markup).toContain("automated safety check");
		expect(markup).toContain("No credits were charged");
		expect(markup).not.toContain("waiver");
		expect(markup).toContain("Try again later");
		expect(markup).not.toContain("sexually explicit content");
		expect(markup).not.toContain("charged for this generation");
	});
	it("uses a generic explanation for unknown labels and ledger-only billing for legacy jobs", () => {
		const markup = render({ moderationReason: "raw-private-label", creditsCharged: "0" });
		expect(markup).toContain("more specific reason is not available");
		expect(markup).not.toMatch(/raw-private-label|waiver was used/);
	});
	it("renders translated reasons and interpolated charges in German", () => {
		const markup = render(
			{ moderationBilling: "CHARGED", moderationReason: "sexualContent" },
			"de",
		);
		expect(markup).toContain("17 Credits");
		expect(markup).not.toContain("This result cannot be shown");
		expect(markup).not.toContain("{credits}");
		const unavailable = render(
			{ creditsCharged: "0", failureReason: "SAFETY_CHECK_UNAVAILABLE" },
			"de",
		);
		expect(unavailable).toContain("automatische Sicherheitsprüfung");
		expect(unavailable).toContain("Bitte versuche es später erneut");
	});
});
