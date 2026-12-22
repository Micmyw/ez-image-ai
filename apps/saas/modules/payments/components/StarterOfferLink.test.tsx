import { NextIntlClientProvider } from "next-intl";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import messages from "../../../../../packages/i18n/translations/en/shared.json";
import { StarterOfferLink } from "./StarterOfferLink";

const eligibility = vi.hoisted(() => ({ owner: "example", eligible: true }));
vi.mock("../hooks/use-starter-eligibility", () => ({ useStarterEligibility: () => eligibility }));
vi.mock("../hooks/use-starter-exposure", () => ({ useStarterExposure: () => undefined }));
vi.mock("../hooks/use-payment-action", () => ({ usePaymentAction: () => ({ action: null }) }));

function render(requiredCredits: number) {
	return renderToStaticMarkup(
		<NextIntlClientProvider locale="en" messages={messages} timeZone="UTC">
			<StarterOfferLink requiredCredits={requiredCredits} onSelect={() => true} disabled={false} />
		</NextIntlClientProvider>,
	);
}

describe("editor Starter estimates", () => {
	it.each([
		[5, "50 edits"],
		[20, "12 edits"],
		[250, "1 edit at"],
	])("quotes only full edits at %i credits each", (cost, estimate) => {
		const card = render(cost);
		expect(card).toContain(estimate);
		expect(card).toContain("$9.90/month");
		expect(card).toContain('type="button"');
	});
	it.each([0, -1, 400, NaN, 1.25])("does not recommend a plan if the cost is %i", (cost) => {
		expect(render(cost)).toBe("");
	});
	it("suppresses the offer for ineligible owners", () => {
		eligibility.eligible = false;
		try {
			expect(render(5)).toBe("");
		} finally {
			eligibility.eligible = true;
		}
	});
});
