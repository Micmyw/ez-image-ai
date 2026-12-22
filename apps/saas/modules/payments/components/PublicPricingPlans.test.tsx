import { CREDIT_PACK_KEYS } from "@repo/config/client";
import React from "react";
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../hooks/use-pricing-exposure", () => ({ usePricingExposure: () => undefined }));
vi.mock("@auth/lib/api", () => ({ useSessionQuery: () => ({ data: null, isPending: false }) }));
vi.mock("next/dynamic", async () => ({
	default: (await import("next/dist/shared/lib/app-dynamic")).default,
}));

const translations: Record<string, string> = {
	"payments.providerSelector.providers.paypal": "PayPal",
	"payments.providerSelector.providers.waffo": "Waffo",
	"pricing.annualSummary":
		"Billed {total} yearly · save {savings} ({percent}%) vs 12 monthly payments",
	"pricing.annualTotal": "Billed {total} yearly",
	"pricing.aspectRatios": "Portrait, square, and landscape ratios",
	"pricing.baseCredits": "Base credits: {credits}",
	"pricing.buyWith": "Buy with {provider}",
	"pricing.buyCredits": "Buy credits",
	"pricing.capabilitiesLabel": "Editing capabilities",
	"pricing.concurrentEdits": "{count} concurrent edits",
	"pricing.creditExpiry": "Credits refresh monthly and unused credits do not roll over.",
	"pricing.creditPacks": "Credit Packs",
	"pricing.creditPackReview": "Your selection",
	"pricing.creditPackTitle": "{credits} Credits",
	"pricing.creditPackValidity": "Valid for {months} months",
	"pricing.editHistory": "Private edit history",
	"pricing.getStarted": "Get started",
	"pricing.maximumInputSize": "Source images up to {megabytes} MB",
	"pricing.month": "month",
	"pricing.monthly": "Monthly",
	"pricing.monthlyCredits": "{credits} credits per month",
	"pricing.monthlyFixedImageAllowance": "Up to {count} images per month at {credits} credits each",
	"pricing.monthlyImageAllowance":
		"About {minimum}–{maximum} images per month at {minimumCredits}–{maximumCredits} credits each",
	"pricing.oneTime": "one-time",
	"pricing.privateAssets": "Private assets",
	"pricing.products.starter.description": "For occasional projects.",
	"pricing.products.starter.title": "Starter",
	"pricing.products.creator.description": "For individual creators.",
	"pricing.products.creator.title": "Pro",
	"pricing.products.free.description": "Try the included 1K model.",
	"pricing.products.free.title": "Free",
	"pricing.products.studio.description": "For high-volume workflows.",
	"pricing.products.studio.title": "Max",
	"pricing.products.ultimate.description": "For growing creative workflows.",
	"pricing.products.ultimate.title": "Ultimate",
	"pricing.allImageModels": "All available image models",
	"pricing.nanoModel": "Nano Banana 2 Lite 1K",
	"pricing.recommended": "Recommended",
	"pricing.subscriberBonus": "Subscribers get +{percent}% credits at the same price",
	"pricing.subscriberBonusAmount": "Subscriber bonus: {credits}",
	"pricing.subscriberReceives": "Subscribers receive {credits} credits",
	"pricing.yearly": "Yearly",
};

function interpolate(message: string, values?: Record<string, number | string>) {
	return Object.entries(values ?? {}).reduce(
		(output, [key, value]) => output.replace(`{${key}}`, String(value)),
		message,
	);
}

vi.mock("next-intl", () => ({
	useTranslations: (namespace?: string) => {
		const translate = (key: string, values?: Record<string, number | string>) =>
			interpolate(translations[namespace ? `${namespace}.${key}` : key] ?? key, values);
		translate.raw = (key: string) => {
			if (!key.endsWith(".features")) return undefined;
			return {
				editHistory: "Private edit history",
				privateAssets: "Private source images and edited assets",
			};
		};
		return translate;
	},
}));

vi.mock("next/link", () => ({
	default: ({
		children,
		href,
		prefetch,
		...props
	}: React.ComponentProps<"a"> & { prefetch?: boolean | null }) => (
		<a href={String(href)} data-prefetch={String(prefetch)} {...props}>
			{children}
		</a>
	),
}));

vi.mock("@repo/config/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@repo/config/client")>()),
	PUBLIC_CREDIT_PACKS: [
		{
			packKey: "credits-1500",
			baseCredits: 1500,
			subscriberCredits: 1800,
			subscriberBonusPercent: 20,
			price: { amount: 59, currency: "USD" },
			expiryMonths: 6,
		},
		{
			packKey: "credits-3000",
			baseCredits: 3000,
			subscriberCredits: 3600,
			subscriberBonusPercent: 20,
			price: { amount: 109, currency: "USD" },
			expiryMonths: 6,
		},
		{
			packKey: "credits-5000",
			baseCredits: 5000,
			subscriberCredits: 6000,
			subscriberBonusPercent: 20,
			price: { amount: 169, currency: "USD" },
			expiryMonths: 6,
		},
		{
			packKey: "credits-8000",
			baseCredits: 8000,
			subscriberCredits: 9600,
			subscriberBonusPercent: 20,
			price: { amount: 259, currency: "USD" },
			expiryMonths: 6,
		},
	],
	getPlanUsageEstimate: (planId: string) =>
		({
			free: {
				minimumImageEdits: 5,
				maximumImageEdits: 5,
				minimumCreditsPerImage: 5,
				maximumCreditsPerImage: 5,
			},
			starter: {
				minimumImageEdits: 14,
				maximumImageEdits: 50,
				minimumCreditsPerImage: 5,
				maximumCreditsPerImage: 17,
			},
			creator: {
				minimumImageEdits: 41,
				maximumImageEdits: 140,
				minimumCreditsPerImage: 5,
				maximumCreditsPerImage: 17,
			},
			ultimate: {
				minimumImageEdits: 105,
				maximumImageEdits: 360,
				minimumCreditsPerImage: 5,
				maximumCreditsPerImage: 17,
			},
			studio: {
				minimumImageEdits: 176,
				maximumImageEdits: 600,
				minimumCreditsPerImage: 5,
				maximumCreditsPerImage: 17,
			},
		})[planId],
}));

vi.mock("@shared/hooks/router", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@shared/lib/orpc-query-utils", () => ({
	orpc: {
		payments: {
			createCreditPackCheckout: { mutationOptions: () => ({}) },
			getCreditPackCheckoutState: { queryOptions: () => ({}) },
			getCreditPackProviderAvailability: { queryOptions: () => ({ availablePacks: true }) },
		},
	},
}));
vi.mock("@tanstack/react-query", () => ({
	useMutation: () => ({ isPending: false, mutateAsync: vi.fn() }),
	useQuery: ({ availablePacks }: { availablePacks?: boolean }) =>
		availablePacks
			? {
					data: {
						providers: CREDIT_PACK_KEYS.flatMap((packKey) =>
							["paypal", "waffo"].map((name) => ({ packKey, name })),
						),
					},
					isPending: false,
					isError: false,
				}
			: { data: undefined, isPending: true, isError: false, isSuccess: false, refetch: vi.fn() },
}));

import { PublicPricingPlans } from "./PublicPricingPlans";

describe("PublicPricingPlans", () => {
	it("preserves the selected plan and billing interval instead of routing every plan to billing", () => {
		const markup = renderToStaticMarkup(<PublicPricingPlans locale="en-US" />);
		for (const plan of ["creator", "ultimate", "studio"]) {
			expect(markup).toContain(`href="/pricing?plan=${plan}&amp;interval=year"`);
		}
		expect(markup).not.toContain('href="/settings/billing"');
		expect(markup.match(/data-prefetch="false"/g)).toHaveLength(3);
	});

	it("opens on truthful yearly pricing with only Pro, Ultimate, and Max", () => {
		const markup = renderToStaticMarkup(<PublicPricingPlans locale="en-US" />);
		const visibleText = markup.replaceAll(/<[^>]+>/g, " ");

		expect(markup.match(/data-test="public-pricing-plan"/g)).toHaveLength(3);
		expect(markup).toContain('data-plan-id="creator"');
		expect(markup).toContain('data-plan-id="ultimate"');
		expect(markup).toContain('data-plan-id="studio"');
		expect(markup).not.toContain('data-plan-id="free"');
		expect(markup).not.toContain('data-plan-id="starter"');
		expect(visibleText).toContain("Pro");
		expect(visibleText).toContain("Ultimate");
		expect(visibleText).toContain("Max");
		expect(visibleText).not.toMatch(/\bFree\b/);
		const yearlyButton = markup.match(
			/<button[^>]*data-test="public-pricing-interval-year"[^>]*>/,
		)?.[0];
		expect(yearlyButton).toContain('aria-pressed="true"');
		expect(visibleText).toContain("-50%");
		for (const [total, savings] of [
			[114, 114],
			[294, 294],
			[474, 474],
		]) {
			expect(visibleText).toContain(
				`Billed $${total} yearly · save $${savings} (50%) vs 12 monthly payments`,
			);
		}
		for (const credits of [700, 1800, 3000]) {
			expect(visibleText).toContain(`${credits} credits per month`);
		}
		for (const [planId, amount] of [
			["creator", "9.50"],
			["ultimate", "24.50"],
			["studio", "39.50"],
		]) {
			expect(markup).toContain(`data-test="public-pricing-${planId}-price">$${amount}</strong>`);
		}
		expect(markup).toMatch(/data-plan-id="ultimate"[^>]*data-recommended="true"/);
	});

	it("adds Starter to monthly without changing the other prices, credits or cadence", () => {
		const markup = renderToStaticMarkup(<PublicPricingPlans locale="en-US" initialView="month" />);
		const visibleText = markup.replaceAll(/<[^>]+>/g, " ");
		expect(markup.match(/data-test="public-pricing-plan"/g)).toHaveLength(4);
		expect(visibleText).toContain("Starter");
		expect(visibleText).toContain("-50%");
		for (const [planId, amount, credits] of [
			["starter", "9.90", 250],
			["creator", 19, 700],
			["ultimate", 49, 1800],
			["studio", 79, 3000],
		]) {
			expect(markup).toContain(`data-test="public-pricing-${planId}-price">$${amount}</strong>`);
			expect(visibleText).toContain(`${credits} credits per month`);
			expect(markup).toContain(`href="/pricing?plan=${planId}&amp;interval=month"`);
		}
		expect(markup).not.toContain("annual-summary");
	});

	it.each(["fr", "de", "es"])(
		"localizes the Starter price and keeps its monthly link in %s",
		(locale) => {
			const markup = renderToStaticMarkup(
				<PublicPricingPlans locale={locale} initialView="month" />,
			);
			expect(markup).toMatch(/data-test="public-pricing-starter-price">9,90[^<]*\$[^<]*<\/strong>/);
			expect(markup).toContain(
				`href="/pricing?plan=starter&amp;interval=month&amp;lang=${locale}"`,
			);
		},
	);

	it("shows stable product capabilities without provider or cost details", () => {
		const markup = renderToStaticMarkup(<PublicPricingPlans locale="en-US" />);
		const visibleText = markup.replaceAll(/<[^>]+>/g, " ");

		expect(visibleText).toContain("Editing capabilities");
		expect(visibleText).toContain("Nano Banana 2 Lite 1K");
		expect(visibleText).toContain("All available image models");
		expect(visibleText).toContain("Private assets");
		expect(visibleText).toContain("Private edit history");
		expect(visibleText).not.toContain("concurrent edits");
		expect(visibleText).toContain("Portrait, square, and landscape ratios");
		expect(visibleText).not.toMatch(
			/Standard Edit|Quality Edit|Kie|OpenRouter|providerModelId|providerCostMicros|gpt-image-2-image-to-image|seedream\/5-pro-image-to-image|\$0\.0/i,
		);
	});

	it("retains static credit-pack pricing for SSR without mounting checkout on the annual view", () => {
		const markup = renderToStaticMarkup(<PublicPricingPlans locale="en-US" />);
		expect(markup.match(/data-test="public-credit-pack"/g)).toHaveLength(4);
		for (const [base, total, price] of [
			["1,500", "1,800", "$59"],
			["3,000", "3,600", "$109"],
			["5,000", "6,000", "$169"],
			["8,000", "9,600", "$259"],
		]) {
			expect(markup).toContain(`Base credits: ${base}`);
			expect(markup).toContain(`Subscribers receive ${total} credits`);
			expect(markup).toContain(price);
		}
		expect(markup).not.toContain("credit-pack-payment-options");
		expect(markup).not.toContain('data-testid="credit-pack-recovery-');
		expect(markup).not.toContain("Buy credits");
		expect(markup).toContain('data-test="public-pricing-credit-packs-tab"');
	});

	it("restores the chosen credit pack first, with its live payment option checked for review", async () => {
		const stream = await renderToReadableStream(
			<PublicPricingPlans
				locale="en"
				initialPack={{ packKey: "credits-5000", provider: "waffo" }}
			/>,
		);
		await stream.allReady;
		const markup = await new Response(stream).text();
		expect(markup).toMatch(/data-test="public-pricing-credit-packs-tab"/);
		expect(markup.match(/data-pack-key="[^"]+"/g)?.[0]).toBe('data-pack-key="credits-5000"');
		expect(markup.match(/data-restored-pack="true"/g)).toHaveLength(1);
		expect(markup).toContain("Your selection");
		expect(markup.match(/<input[^>]*value="waffo"[^>]*>/)?.[0]).toContain("checked");
		expect(markup.match(/<input[^>]*value="paypal"[^>]*>/)?.[0]).not.toContain("checked");
		expect(markup.match(/data-test="public-credit-pack"/g)).toHaveLength(4);
	});

	it("renders all four one-time credit packs with the subscriber bonus and only PayPal or Waffo when selected", async () => {
		const stream = await renderToReadableStream(
			<PublicPricingPlans locale="en-US" initialView="credit-packs" />,
		);
		await stream.allReady;
		const markup = await new Response(stream).text();
		const visibleText = markup.replaceAll(/<[^>]+>/g, " ");

		expect(visibleText).toContain("Credit Packs");
		expect(markup.match(/data-test="public-credit-pack"/g)).toHaveLength(4);
		expect(visibleText).toContain("Subscribers get +20% credits at the same price");
		for (const [base, total, price] of [
			["1,500", "1,800", "$59"],
			["3,000", "3,600", "$109"],
			["5,000", "6,000", "$169"],
			["8,000", "9,600", "$259"],
		]) {
			expect(visibleText).toContain(`Base credits: ${base}`);
			expect(visibleText).toContain(`Subscribers receive ${total} credits`);
			expect(visibleText).toContain(price);
		}
		expect(visibleText.match(/Buy credits/g)).toHaveLength(4);
		expect(markup).not.toContain('data-testid="credit-pack-recovery-');
		expect(visibleText.match(/PayPal/g)).toHaveLength(1);
		expect(visibleText.match(/Waffo/g)).toHaveLength(1);
		expect(visibleText).toContain("Valid for 6 months");
		expect(visibleText).not.toMatch(/Stripe|credit or debit card/i);
	});
});
