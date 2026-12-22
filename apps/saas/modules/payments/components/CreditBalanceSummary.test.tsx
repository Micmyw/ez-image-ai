import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import en from "../../../../../packages/i18n/translations/en/saas.json";
import fr from "../../../../../packages/i18n/translations/fr/saas.json";
import { CreditBalanceSummary } from "./CreditBalanceSummary";

function summary(availableCredits?: string, locale = "en") {
	return renderToStaticMarkup(
		<NextIntlClientProvider locale={locale} messages={locale === "fr" ? fr : en} timeZone="UTC">
			<CreditBalanceSummary
				requiredCredits={5}
				availableCredits={availableCredits}
				rewardAction={<button>Check in</button>}
			/>
		</NextIntlClientProvider>,
	);
}

describe("editor credit shortfall", () => {
	it("shows the difference with the current balance, price and reward action", () => {
		const markup = summary("3");
		expect(markup).toContain("2 more credits needed");
		expect(markup).toContain("Available: 3 credits");
		expect(markup).toContain("5 credits");
		expect(markup).toContain("Check in");
		expect(summary("4")).toContain("1 more credit needed");
		expect(summary("0", "fr")).toContain("Il vous manque 5 crédits");
	});
	it.each(["5", "6", "unknown", "-1", "", undefined])(
		"does not invent a shortfall for %s",
		(available) => {
			expect(summary(available)).not.toContain('data-test="credit-shortfall"');
		},
	);
});
