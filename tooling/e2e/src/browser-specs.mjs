export const guestBrowserSpecs = [
	"tests/guest-trial.spec.ts",
	"tests/guest-conversion.spec.ts",
	"tests/landing.spec.ts",
	"tests/originality.spec.ts",
];

export const accountAndPublicBrowserSpecs = [
	"tests/media-generation.spec.ts",
	"tests/avatar-upload.spec.ts",
	"tests/model-upgrade.spec.ts",
	"tests/subscription-upgrade.spec.ts",
	"tests/checkout-review.spec.ts",
	"tests/image-pass-return.spec.ts",
	"tests/payment-checkout-returns.spec.ts",
	"tests/billing-auth.spec.ts",
	"tests/credit-faq.public-routes.spec.ts",
	"tests/figurine.public-routes.spec.ts",
	"tests/nano-banana-3.public-routes.spec.ts",
	"tests/attribution.public-seo.spec.ts",
	"tests/portrait-packs.public-routes.spec.ts",
	"tests/seo.spec.ts",
];

// This fixture requires the CI-owned database or a separately selected attribution database.
export const attributionBrowserSpec = "tests/payment-attribution.spec.ts";
