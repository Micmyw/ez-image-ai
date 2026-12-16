import { readFileSync } from "node:fs";

import { createTranslator } from "next-intl";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ useGuestTrial: vi.fn() }));

vi.mock("next-intl", async (importOriginal) => ({
	...(await importOriginal<typeof import("next-intl")>()),
	useTranslations: (namespace: string) => (key: string, values?: Record<string, unknown>) => {
		if (namespace === "media.safety") {
			const t = createTranslator({ locale: "en", messages: english, namespace });
			return t(key as Parameters<typeof t>[0], values as Parameters<typeof t>[1]);
		}
		const date = typeof values?.date === "string" ? values.date : "";
		const count = typeof values?.count === "number" ? values.count : 0;
		const maximum = typeof values?.maximum === "number" ? values.maximum : 0;
		return (
			{
				sourceReady: "Private source ready",
				sourceHandoff: "Transferred privately for this edit",
				promptLabel: "Edit instruction",
				characterCount: `${count} / ${maximum}`,
				standard: "Nano Banana 2 Lite · 1K",
				oneOutput: "One output",
				freeQueue: "Free queue",
				temporary: "Watermarked · available for up to 24 hours",
				temporaryCompact: "Watermarked · temporary",
				resultPlaceholder: "Your watermarked result will appear here.",
				"states.waiting": "Waiting in the free queue",
				"states.preparingSession": "Preparing your private guest session",
				"states.delayed": "This is taking longer than expected",
				"states.ready": "Your watermarked preview is ready",
				"states.failed": "This edit could not be completed",
				viewStatus: "View status",
				viewResult: "View result",
				download: "Download watermarked preview",
				signIn: "Sign in",
				createAccount: "Create account",
				loginBonus: "One-time 8-credit bonus per account, no monthly refill",
				qualityCta: "More image models · paid plan",
				retryPreview: "Retry private preview",
				retryChallenge: "Retry verification",
				resultExpires: `Available until ${date}`,
				trialConsumed: "This trial was consumed.",
				"errors.trialExhausted": english.media.guest.errors.trialExhausted,
				history: "History",
				editAgain: "Edit Again",
				cancel: "Cancel",
			}[key] ?? key
		);
	},
}));
vi.mock("../../hooks/use-guest-trial", () => ({ useGuestTrial: mocks.useGuestTrial }));
vi.mock("@repo/ui/components/button", () => ({
	Button: ({
		children,
		loading: _loading,
		render,
		...props
	}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
		loading?: boolean;
		render?: (props: Record<string, unknown>) => React.ReactNode;
	}) => (render ? render({ ...props, children }) : <button {...props}>{children}</button>),
}));
vi.mock("@repo/ui/components/alert", () => ({
	Alert: ({ children, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
		<div role="alert" {...props}>
			{children}
		</div>
	),
	AlertDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
}));

import english from "../../../../../../packages/i18n/translations/en/saas.json";
import { GuestTrialWorkspace } from "./GuestTrialWorkspace";

describe("GuestTrialWorkspace", () => {
	beforeEach(() => {
		mocks.useGuestTrial.mockReturnValue({
			view: {
				state: "waiting",
				jobId: "guest-job-1",
				resultExpiresAt: "2026-08-29T00:00:00.000Z",
			},
			statusLabel: "Waiting in the free queue",
			isSubmitting: false,
			resultUrl: null,
			actions: {
				submit: vi.fn(),
				viewStatus: vi.fn(),
				viewResult: vi.fn(),
				download: vi.fn(),
				beginLink: vi.fn(),
			},
		});
	});

	it("reserves one stable result card and offers explicit status navigation", () => {
		const markup = renderToStaticMarkup(<GuestTrialWorkspace />);
		const visibleText = markup.replaceAll(/<[^>]+>/g, " ");

		expect(markup).toContain('aria-live="polite"');
		expect(markup).toContain('aria-busy="true"');
		expect(markup).toContain("aspect-");
		expect(markup).toContain("View status");
		expect(markup).not.toContain("lg:grid-cols-");
		expect(visibleText.match(/Waiting in the free queue/g)).toHaveLength(1);
		expect(visibleText).toContain("Your watermarked result will appear here.");
		expect(markup).not.toMatch(/\d+%|queue position|history|edit again|cancel/i);
	});

	it("offers the one-time login gift when guest lifetime allowance is exhausted", () => {
		mocks.useGuestTrial.mockReturnValue({
			...mocks.useGuestTrial(),
			trialAllowance: { remaining: 0, limit: 1 },
			errorKey: "eligibility",
		});
		const markup = renderToStaticMarkup(<GuestTrialWorkspace />);
		expect(markup).toContain("One-time 8-credit bonus per account");
		expect(markup).toContain("Sign in");
		expect(markup).toContain("Create account");
		expect(renderToStaticMarkup(<GuestTrialWorkspace registered />)).not.toContain(
			"One-time 8-credit bonus",
		);
	});

	it("explains a spent guest trial and offers account actions instead of retrying", () => {
		mocks.useGuestTrial.mockReturnValue({
			...mocks.useGuestTrial(),
			view: { state: "idle" },
			errorKey: "trialExhausted",
			trialExhausted: true,
			submitErrorNonce: 1,
			canSubmit: false,
			trialAllowance: null,
		});
		const markup = renderToStaticMarkup(<GuestTrialWorkspace />);
		expect(markup).toContain("No free guest trials remain.");
		expect(markup).toContain('role="alert"');
		expect(markup).toContain("Sign in");
		expect(markup).toContain("Create account");
		expect(markup).not.toContain("Start my image edit");
	});

	it("does not advertise account credits as a way around a moderation rejection", () => {
		mocks.useGuestTrial.mockReturnValue({
			...mocks.useGuestTrial(),
			trialAllowance: { remaining: 0, limit: 1 },
			errorKey: "submit",
			moderationError: { outcome: "blocked", reason: "restrictedContent" },
		});
		expect(renderToStaticMarkup(<GuestTrialWorkspace />)).not.toContain("One-time 8-credit bonus");
	});
	it.each([
		{
			outcome: "blocked",
			reason: "restrictedContent",
			providerRejection: true,
			title: english.media.safety.titles.providerBlocked,
			detail: english.media.safety.summary.providerBlocked,
		},
		{
			outcome: "blocked",
			reason: "sexualContent",
			title: english.media.safety.titles.output,
			detail: "The generated result was flagged for adult content (NSFW).",
		},
		{
			outcome: "blocked",
			reason: "restrictedContent",
			title: english.media.safety.titles.output,
			detail: english.media.safety.reasons.restrictedContent,
		},
		{
			outcome: "unavailable",
			reason: null,
			title: english.media.safety.titles.unavailable,
			detail: english.media.safety.reviewUncertain,
		},
	])(
		"uses one specific output-safety status for $outcome/$reason",
		({ outcome, reason, title, detail, providerRejection }) => {
			const current = mocks.useGuestTrial();
			mocks.useGuestTrial.mockReturnValue({
				...current,
				trialAllowance: { remaining: 0, limit: 1 },
				view: {
					state: providerRejection ? "rejected" : "failed",
					jobId: "guest-reference",
					trialConsumed: true,
					safety: { outcome, reason, providerRejection },
				},
			});
			for (const embedded of [false, true]) {
				const markup = renderToStaticMarkup(<GuestTrialWorkspace embedded={embedded} />);
				const status = markup.match(
					/<section[^>]*id="guest-status-region"[^>]*>[\s\S]*?<\/section>/,
				)?.[0];
				expect(status).toBeDefined();
				expect(status).toContain('role="alert"');
				expect(status).not.toContain("aria-live=");
				expect(status).toContain('aria-busy="false"');
				expect(status).toMatch(/tabindex="-1"/i);
				expect(status?.replaceAll("&#x27;", "'")).toContain(title);
				expect(status).toContain(detail);
				expect(status).toContain(english.media.safety.billing.sponsored);
				expect(status).toContain("guest-reference");
				expect(status).toContain("This trial was consumed.");
				expect(markup.match(/data-test="content-safety-notice"/g)).toHaveLength(1);
				expect(markup).not.toContain("This edit could not be completed");
				expect(markup).not.toContain("One-time 8-credit bonus");
				expect(markup).not.toContain("Download watermarked preview");
				expect(markup).not.toContain("Your watermarked result will appear here.");
				if (reason !== "sexualContent") {
					expect(markup).not.toContain(
						"The generated result was flagged for adult content (NSFW).",
					);
				}
			}
		},
	);

	it("keeps paid models explanatory and sends the focusable action through fenced account transition", () => {
		const beginLink = vi.fn();
		mocks.useGuestTrial.mockReturnValue({
			view: { state: "preparingSession" },
			draft: {
				sourceAssetId: "source-1",
				prompt: "Keep the subject",
				productKey: "image-nano-banana-2-lite",
				skuKey: "nano-banana-2-lite-1k",
			},
			prompt: "Keep the subject",
			setPrompt: vi.fn(),
			setModel: vi.fn(),
			canSubmit: true,
			isSubmitting: false,
			resultUrl: null,
			actions: {
				submit: vi.fn(),
				viewStatus: vi.fn(),
				viewResult: vi.fn(),
				download: vi.fn(),
				beginLink,
			},
		});

		const markup = renderToStaticMarkup(<GuestTrialWorkspace />);
		const visibleText = markup.replaceAll(/<[^>]+>/g, " ");

		const qualityButton = markup.match(
			/<button[^>]*type="button"[^>]*aria-label="More image models · paid plan"[^>]*>(.*?)<\/button>/s,
		)?.[1];
		expect(qualityButton).toBeDefined();
		expect(qualityButton?.match(/<svg/g)).toHaveLength(2);
		expect(markup).not.toMatch(/href="[^"]*(?:pricing|billing)/i);
		expect(markup).not.toMatch(/type="radio"[^>]*Quality/i);
		expect(markup).toMatch(
			/data-test="guest-product-selection"[^>]*aria-current="true"[^>]*>.*?<svg/s,
		);
		expect(visibleText).toContain("More image models · paid plan");
		for (const locale of ["en", "de", "es", "fr"]) {
			const messages = JSON.parse(
				readFileSync(
					new URL(
						`../../../../../../packages/i18n/translations/${locale}/saas.json`,
						import.meta.url,
					),
					"utf8",
				),
			) as { media: { guest: Record<string, unknown> } };
			for (const key of ["qualityCta", "retryPreview", "retryChallenge"]) {
				expect(messages.media.guest[key], `${locale}: media.guest.${key}`).toBeDefined();
			}
		}
	});

	it("keeps result retention claims off the private source handoff and localizes the count", () => {
		mocks.useGuestTrial.mockReturnValue({
			view: { state: "preparingSession" },
			draft: { sourceAssetId: "private-source-id", prompt: "Keep the subject" },
			prompt: "Keep the subject",
			setPrompt: vi.fn(),
			setModel: vi.fn(),
			canSubmit: true,
			isSubmitting: false,
			resultUrl: null,
			actions: {
				submit: vi.fn(),
				viewStatus: vi.fn(),
				viewResult: vi.fn(),
				download: vi.fn(),
				beginLink: vi.fn(),
			},
		});

		const markup = renderToStaticMarkup(<GuestTrialWorkspace />);
		const visibleText = markup.replaceAll(/<[^>]+>/g, " ");

		expect(visibleText).toContain("Transferred privately for this edit");
		expect(visibleText.match(/Watermarked · available for up to 24 hours/g)).toHaveLength(1);
		expect(visibleText).toContain("16 / 10000");
		expect(markup).not.toContain("private-source-id");
	});
	it("offers verification and submission after a preset retry without a free-text field", () => {
		mocks.useGuestTrial.mockReturnValue({
			view: { state: "preparingSession" },
			draft: { sourceAssetId: "owned-photo", productKey: "image-gpt-image-2" },
			prompt: "Preset instruction",
			setModel: vi.fn(),
			canSubmit: true,
			submitErrorNonce: 1,
			errorKey: "submit",
			actions: { submit: vi.fn(), beginLink: vi.fn() },
		});
		const markup = renderToStaticMarkup(
			<GuestTrialWorkspace
				embedded
				autoSubmit
				preset={{ prompt: "Preset instruction", aspectRatio: "1:1" }}
			/>,
		);
		expect(markup).toContain('type="submit"');
		expect(markup).toContain("Private source ready");
		expect(markup).not.toMatch(/<textarea|guest-edit-prompt|Preset instruction/);
	});

	it("shows the private watermarked result, exact expiry, download, and fenced account actions", () => {
		mocks.useGuestTrial.mockReturnValue({
			view: {
				state: "ready",
				resultAssetId: "guest-output-1",
				resultExpiresAt: "2026-08-29T00:00:00.000Z",
			},
			statusLabel: "Your watermarked preview is ready",
			isSubmitting: false,
			resultUrl: "https://private.test/signed-result",
			actions: {
				submit: vi.fn(),
				viewStatus: vi.fn(),
				viewResult: vi.fn(),
				download: vi.fn(),
				beginLink: vi.fn(),
			},
		});

		const markup = renderToStaticMarkup(<GuestTrialWorkspace />);
		const visibleText = markup.replaceAll(/<[^>]+>/g, " ");

		expect(markup).toContain('src="https://private.test/signed-result"');
		expect(visibleText).toContain("Available until");
		expect(visibleText).toContain("Download watermarked preview");
		expect(visibleText).toContain("Sign in");
		expect(visibleText).toContain("Create account");
		expect(visibleText).not.toContain("View result");
		expect(markup).toContain("<details");
		expect(markup).not.toContain("<details open");
		expect(visibleText).not.toMatch(/history|edit again|cancel|clean original/i);
	});

	it("uses an alert for failed submission and explains whether the trial was consumed", () => {
		mocks.useGuestTrial.mockReturnValue({
			view: { state: "failed", trialConsumed: true, resultExpiresAt: "2026-08-29T00:00:00.000Z" },
			statusLabel: "This edit could not be completed",
			isSubmitting: false,
			resultUrl: null,
			actions: {
				submit: vi.fn(),
				viewStatus: vi.fn(),
				viewResult: vi.fn(),
				download: vi.fn(),
				beginLink: vi.fn(),
			},
		});

		const markup = renderToStaticMarkup(<GuestTrialWorkspace />);
		expect(markup).toContain('role="alert"');
		expect(markup).toContain("This edit could not be completed");
		expect(markup).not.toContain('data-test="content-safety-notice"');
		expect(markup).toContain("This trial was consumed.");
	});

	it("shows an explicit retry after transient private preview access failure", () => {
		mocks.useGuestTrial.mockReturnValue({
			view: {
				state: "ready",
				jobId: "guest-job-1",
				resultAssetId: "guest-output-1",
				resultExpiresAt: "2026-08-29T00:00:00.000Z",
			},
			errorKey: "access",
			isSubmitting: false,
			resultUrl: null,
			actions: {
				submit: vi.fn(),
				viewStatus: vi.fn(),
				viewResult: vi.fn(),
				retryAccess: vi.fn(),
				download: vi.fn(),
				beginLink: vi.fn(),
			},
		});

		const markup = renderToStaticMarkup(<GuestTrialWorkspace />);
		expect(markup).toContain("Retry private preview");
	});
});
