/** Explicit navigation and choices only. Checkout uses its own product events. */
export const PRICING_EVENTS = {
	navigation: "pricing_navigation_clicked",
	credits: "pricing_credits_clicked",
	section: "pricing_section_viewed",
	month: "pricing_monthly_selected",
	year: "pricing_yearly_selected",
	"credit-packs": "pricing_credit_packs_selected",
	plan: "pricing_plan_selected",
	"image-pass": "image_pass_offer_clicked",
} as const;

export const PRICING_EVENT_NAMES = Object.values(PRICING_EVENTS);
