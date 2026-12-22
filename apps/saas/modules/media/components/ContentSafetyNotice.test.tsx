import { NextIntlClientProvider } from "next-intl";
import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import german from "../../../../../packages/i18n/translations/de/saas.json";
import english from "../../../../../packages/i18n/translations/en/saas.json";
import { ContentSafetyNotice } from "./ContentSafetyNotice";

const choices = vi.hoisted(() => ({
	arm: "outfit",
	consent: true,
	click: vi.fn(),
	buttons: new Map<string, () => void>(),
}));
vi.mock("@shared/hooks/use-growth-experiment", () => ({
	useGrowthExperiment: () => ({
		variant: choices.arm,
		trackClick: choices.click,
		exposureRef: () => {},
	}),
}));
vi.mock("@shared/hooks/cookie-consent", () => ({
	useCookieConsent: () => ({ userHasConsented: choices.consent, policyReady: true }),
}));
vi.mock("@repo/ui/components/button", () => ({
	Button: ({
		children,
		type,
		onClick,
	}: {
		children: string;
		type: "button";
		onClick: () => void;
	}) => {
		choices.buttons.set(children, onClick);
		return <button type={type}>{children}</button>;
	},
}));
vi.mock("../../portrait-packs/components/LazyPortraitPackInvitation", () => ({
	LazyPortraitPackInvitation: ({ autoOpen }: { autoOpen: boolean }) => (
		<span>{autoOpen ? "automatic pack" : "optional pack"}</span>
	),
}));
beforeEach(() => {
	choices.arm = "outfit";
	choices.consent = true;
	choices.buttons.clear();
	choices.click.mockClear();
});

describe("prompt safety feedback", () => {
	function notice(overrides: Partial<ComponentProps<typeof ContentSafetyNotice>> = {}) {
		const onNewPrompt = vi.fn();
		const onRevise = vi.fn();
		const html = renderToStaticMarkup(
			<NextIntlClientProvider locale="en" timeZone="UTC" messages={english}>
				<ContentSafetyNotice
					stage="prompt"
					outcome="blocked"
					reason="sexualContent"
					billing="beforeGeneration"
					onNewPrompt={onNewPrompt}
					onRevise={onRevise}
					offerPortraitPack
					{...overrides}
				/>
			</NextIntlClientProvider>,
		);
		return { html, onNewPrompt, onRevise };
	}
	it("puts the input replacement action before the full explanation without changing the prompt", () => {
		const { html, onNewPrompt, onRevise } = notice({ stage: "input", reason: "restrictedContent" });
		const label = english.media.safety.replaceImage;
		expect(html.split(label)).toHaveLength(2);
		expect(html.indexOf(label)).toBeLessThan(html.indexOf("<dl"));
		choices.buttons.get(label)!();
		expect(onRevise).toHaveBeenCalledOnce();
		expect(onNewPrompt).not.toHaveBeenCalled();
	});
	it.each(["blocked", "review", "unsupportedLanguage"] as const)(
		"puts the charge and edit action first for %s and keeps the draft on edit",
		(outcome) => {
			const { html, onRevise, onNewPrompt } = notice({ outcome });
			const label = english.media.safety.editInstruction;
			const charge = english.media.safety.billing.beforeGeneration;
			expect(html.split(charge)).toHaveLength(2);
			expect(html.indexOf(charge)).toBeLessThan(html.indexOf(label));
			expect(html.indexOf(label)).toBeLessThan(html.indexOf("<dl"));
			choices.buttons.get(label)!();
			expect(onRevise).toHaveBeenCalledOnce();
			expect(onNewPrompt).not.toHaveBeenCalled();
		},
	);
	it("offers a replacement for an unavailable input without treating it as a violation", () => {
		const { html, onRevise, onNewPrompt } = notice({ stage: "input", outcome: "unavailable" });
		expect(html).toContain(english.media.safety.reviewUncertain);
		expect(html).not.toContain(english.media.safety.reasons.sexualContent);
		choices.buttons.get(english.media.safety.replaceImage)!();
		expect(onRevise).toHaveBeenCalledOnce();
		expect(onNewPrompt).not.toHaveBeenCalled();
	});
	it("offers no replacement or revision while provider billing is unresolved", () => {
		const { html } = notice({ providerRejection: true, billing: "pending" });
		expect(html).toContain(english.media.safety.billing.pending);
		expect(html).not.toContain(english.media.safety.billing.beforeGeneration);
		expect(choices.buttons.size).toBe(0);
	});
	it("offers an editable independent outfit prompt only on explicit selection", () => {
		const { html, onNewPrompt, onRevise } = notice();
		expect(html).toContain("optional pack");
		expect(html).not.toContain("automatic pack");
		expect(onNewPrompt).not.toHaveBeenCalled();
		choices.buttons.get("Try an outfit portrait")!();
		expect(onNewPrompt).toHaveBeenCalledWith(english.media.safety.outfitPrompt);
		expect(onRevise).toHaveBeenCalledOnce();
		expect(choices.click).toHaveBeenCalledOnce();
	});
	it.each(["minorSafety", "sexualExploitation", "identityMisuse", "violence", "restrictedContent"])(
		"offers a fresh blank instruction for %s",
		(reason) => {
			const { html, onNewPrompt } = notice({ reason });
			expect(html).not.toMatch(/outfit portrait|optional pack|automatic pack/i);
			expect(onNewPrompt).not.toHaveBeenCalled();
			choices.buttons.get("Start a new prompt")!();
			expect(onNewPrompt).toHaveBeenCalledWith("");
			expect(choices.click).not.toHaveBeenCalled();
		},
	);
	it("keeps the unmeasured choice usable and the experiment out of control, image refusals and technical errors", () => {
		choices.arm = "edit";
		expect(notice().html).not.toContain("Try an outfit portrait");
		choices.arm = "outfit";
		choices.consent = false;
		const unmeasured = notice();
		choices.buttons.get("Try an outfit portrait")!();
		expect(unmeasured.onNewPrompt).toHaveBeenCalledWith(english.media.safety.outfitPrompt);
		expect(choices.click).not.toHaveBeenCalled();
		choices.consent = true;
		expect(notice({ stage: "input" }).html).toContain("Choose another image");
		expect(notice({ stage: "input" }).html).not.toContain("Try an outfit portrait");
		expect(notice({ outcome: "unavailable" }).html).not.toMatch(/outfit portrait|optional pack/i);
	});
	it("explains pass-funded review without presenting zero credits as the purchase", () => {
		const html = renderToStaticMarkup(
			<NextIntlClientProvider locale="en" timeZone="UTC" messages={english}>
				<ContentSafetyNotice
					stage="prompt"
					outcome="review"
					billing="beforeGeneration"
					fundingSource="IMAGE_PASS"
				/>
			</NextIntlClientProvider>,
		);
		expect(html).toContain("Image pass policy");
		expect(html).toContain("Credits are not used");
		expect(html).not.toContain("0 credits");
	});
	it.each(["review", "unsupportedLanguage"] as const)(
		"explains %s without calling it an outage or a confirmed violation",
		(outcome) => {
			const html = renderToStaticMarkup(
				<NextIntlClientProvider locale="en" timeZone="UTC" messages={english}>
					<ContentSafetyNotice
						stage="prompt"
						outcome={outcome}
						billing="beforeGeneration"
						onRevise={() => {}}
					/>
				</NextIntlClientProvider>,
			);
			expect(html).toContain(
				outcome === "review"
					? "could not be approved"
					: "current safety check does not support this prompt language",
			);
			expect(html).toContain("Generation has not started");
			expect(html).toContain("No generation credits were charged");
			expect(html).toContain("Edit instruction");
			if (outcome === "review") expect(html).toContain("will not continue automatically");
			expect(html).not.toMatch(/Try again later|sexually explicit content|Waffo|Sightengine/);
		},
	);
	it("offers a fresh photo project only for a confirmed adult rejection", () => {
		const promptNotice = notice({ onStartPortrait: vi.fn() }).html;
		expect(promptNotice).toContain("Try an outfit portrait");
		expect(promptNotice).toContain(english.studio.photoStyles.portrait);
		expect(notice({ stage: "input", onStartPortrait: vi.fn() }).html).toContain(
			"Choose a new photo for a magazine portrait",
		);
		expect(
			notice({ stage: "input", outcome: "unavailable", onStartPortrait: vi.fn() }).html,
		).not.toContain("magazine portrait");
		expect(
			notice({ stage: "input", reason: "minorSafety", onStartPortrait: vi.fn() }).html,
		).not.toContain("magazine portrait");
	});
	it("translates the distinct review outcome", () => {
		const html = renderToStaticMarkup(
			<NextIntlClientProvider locale="de" timeZone="UTC" messages={german}>
				<ContentSafetyNotice stage="prompt" outcome="review" billing="beforeGeneration" />
			</NextIntlClientProvider>,
		);
		expect(html).toContain("konnte nicht freigegeben werden");
		expect(html).toContain("wird nicht automatisch fortgesetzt");
	});
});
