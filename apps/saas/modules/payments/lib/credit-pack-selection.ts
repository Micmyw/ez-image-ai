import { PUBLIC_CREDIT_PACKS } from "@repo/config/client";
import { isLocale } from "@repo/i18n";

import type { PublicSearchParams } from "../../public-content/lib/indexing";
import type { CreditPackCheckoutProvider } from "../components/checkout-attempt";

export type CreditPackSelection = {
	packKey: (typeof PUBLIC_CREDIT_PACKS)[number]["packKey"];
	provider: CreditPackCheckoutProvider;
};

function validateSelection(packKey: unknown, provider: unknown): CreditPackSelection | undefined {
	const pack = PUBLIC_CREDIT_PACKS.find((option) => option.packKey === packKey);
	if (!pack || (provider !== "paypal" && provider !== "waffo")) return;
	return { packKey: pack.packKey, provider };
}

// A display hint only. Checkout still requires a fresh provider check and an explicit click.
export function parseCreditPackSelection(params?: PublicSearchParams) {
	if (params?.resume !== "credit-packs" || params.plan !== undefined) return;
	return validateSelection(params.pack, params.provider);
}

export function creditPackSignupHref({ packKey, provider }: CreditPackSelection, locale: string) {
	const query = new URLSearchParams({ resume: "credit-packs", pack: packKey, provider });
	if (isLocale(locale) && locale !== "en") query.set("lang", locale);
	return "/signup?redirectTo=" + encodeURIComponent(`/pricing?${query}`);
}

// Keep Back scoped to the original browser history entry, independent of signed-in checkout recovery.
export function rememberCreditPackSelection({ packKey, provider }: CreditPackSelection) {
	try {
		const { history } = window;
		history.replaceState({ ...history.state, ezpicCreditPack: { packKey, provider } }, "");
	} catch {
		// Signup still carries the selection, even when history is unavailable.
	}
}

export function takeCreditPackSelection() {
	try {
		const { history } = window;
		const { ezpicCreditPack, ...state } = history.state ?? {};
		if (!ezpicCreditPack) return;
		history.replaceState(state, "");
		return validateSelection(ezpicCreditPack.packKey, ezpicCreditPack.provider);
	} catch {
		return undefined;
	}
}
