import { expect, test } from "@playwright/test";

for (const [locale, phrase] of [
	["en", "you have enough credits for the selected option"],
	[
		"de",
		"Hast du noch gültige Credits aus einem Kauf, kannst du Premium-Bildmodelle und höhere Auflösungen auch ohne Abo nutzen. Dein verfügbares Gesamtguthaben muss für die gewählte Option ausreichen.",
	],
	["es", "sin suscripción, si tienes saldo suficiente para la opción elegida"],
	["fr", "sans abonnement, si ton solde couvre l’option choisie"],
] as const) {
	test(`purchased-credit access is visible on desktop and mobile (${locale})`, async ({ page }) => {
		test.setTimeout(60_000);
		for (const [path, faq] of [
			["/", "#faq"],
			["/pricing", '[aria-labelledby="pricing-faq-title"]'],
			["/image-to-image", '[aria-labelledby="image-to-image-faq"]'],
		] as const) {
			await page.setViewportSize({ width: 1440, height: 900 });
			await page.goto(`${path}?lang=${locale}`, { waitUntil: "domcontentloaded" });
			const answer = page.locator(faq).locator("details").filter({ hasText: phrase });
			await expect(answer).toHaveCount(1);
			await answer.locator("summary").click();
			await expect(answer.getByText(phrase, { exact: false })).toBeVisible();

			await page.setViewportSize({ width: 390, height: 844 });
			await answer.locator("summary").click();
			await expect(answer).not.toHaveAttribute("open");
			await answer.locator("summary").click();
			await expect(answer.getByText(phrase, { exact: false })).toBeVisible();
		}
	});
}
