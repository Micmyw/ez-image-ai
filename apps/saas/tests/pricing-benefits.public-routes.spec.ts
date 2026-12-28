import { expect, test, type Locator, type Page } from "@playwright/test";
import { CREDIT_PACK_KEYS } from "@repo/config/client";

const plans = '[data-test="public-pricing-plans"]';
const picker = '[data-test="plan-preview-picker"]';
const visibleCards = "#public-subscription-pricing article:visible";
const directory = '[data-test="plan-model-dialog"]';

test.use({ contextOptions: { reducedMotion: "reduce" } });

test.beforeEach(async ({ page, baseURL }) => {
	await page.context().addCookies([
		{ name: "consent", value: "false", url: baseURL! },
		{ name: "consent_version", value: "2", url: baseURL! },
	]);
	await page.route("**/api/auth/get-session**", (route) => route.fulfill({ json: null }));
	await page.route("**/api/rpc/payments/**", (route) => {
		const pathname = new URL(route.request().url()).pathname;
		if (pathname.endsWith("getImagePassOffer"))
			return route.fulfill({ json: { json: { available: true } } });
		if (pathname.endsWith("getCreditPackProviderAvailability")) {
			return route.fulfill({
				json: {
					json: {
						providers: CREDIT_PACK_KEYS.flatMap((packKey) =>
							["paypal", "waffo"].map((name) => ({ packKey, name })),
						),
					},
				},
			});
		}
		throw new Error(`Unexpected payment request while browsing public plans: ${pathname}`);
	});
});

async function assertFits(root: Locator) {
	const overflow = await root.evaluate((node) =>
		[
			node,
			...node.querySelectorAll(
				"fieldset, article, button, dl, dt, dd, section, [data-test=plan-access] *",
			),
		]
			.filter((el) => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
			.map((el) => ({
				element: el.tagName,
				text: el.textContent?.slice(0, 40),
				extra: el.scrollWidth - el.clientWidth,
			})),
	);
	expect(overflow).toEqual([]);
}

// Model versions and the next paragraph can touch in textContent (e.g. “5.5Images”).
const outputEstimate =
	/\b\d+[ \u00a0\u202f]+(?:images?|clips?|edits?|videos?|imágenes|vídeos?|Bilder|retouches?)\b|720p|full balance/i;

async function checkModels(card: Locator) {
	await expect(card.locator('[data-model-kind="images"] li > span:last-child')).toHaveText([
		"GPT Image",
		"Nano Banana",
		"MiniMax",
		"Seedream",
	]);
	await expect(card.locator('[data-model-kind="videos"] li > span:last-child')).toHaveText([
		"Seedance",
		"HappyWan",
		"Kling",
		"Veo",
	]);
	await expect(card).not.toContainText(outputEstimate);
}

async function compareCards(page: Page, count: number) {
	const cards = page.locator(visibleCards);
	await expect(cards).toHaveCount(count);
	const positions = await cards.evaluateAll((els) =>
		els.map((card) =>
			[
				"h2",
				"strong",
				"a",
				"[data-test=plan-access]",
				"[data-test=plan-models]",
				":scope > ul",
			].map((selector) => Math.round(card.querySelector(selector)!.getBoundingClientRect().top)),
		),
	);
	for (const row of positions) expect(row).toEqual(positions[0]);
	await assertFits(page.locator(plans));
}

test("annual and monthly cards align and share the selected account's monthly credit balance", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 1000 });
	await page.goto("/pricing?interval=year");
	await page.evaluate(() => document.fonts.ready);
	const ultimate = page.locator("#public-subscription-pricing [data-plan-id=ultimate]");
	const packs = page.locator('[data-test="public-credit-pack"]');
	await expect(packs).toHaveCount(4);
	await expect(packs.locator("svg")).toHaveCount(0);
	await compareCards(page, 3);
	await checkModels(ultimate);
	await expect(ultimate).toContainText("1,800 credits per month");
	await expect(ultimate).toContainText("Annual plans save credits on select videos");
	await expect(ultimate.locator("a")).toHaveAttribute(
		"href",
		"/pricing?plan=ultimate&interval=year",
	);
	const trigger = ultimate.locator('[data-test="plan-model-details"]');
	await expect(trigger).toBeEnabled();
	await expect(trigger).toHaveAccessibleName("Details · Models in Ultimate");
	await trigger.focus();
	await page.keyboard.press("Enter");
	const dialog = page.locator(directory);
	await expect(dialog).toHaveAccessibleName("Models in Ultimate");
	await expect(dialog.getByRole("button", { name: "Images" })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(dialog.locator("dd")).toHaveCount(4);
	await expect(dialog).toContainText("GPT Image 2.6 Flare");
	await expect(dialog).toContainText("Nano Banana 3");
	await expect(dialog).not.toContainText(outputEstimate);
	const videos = dialog.getByRole("button", { name: "Videos" });
	const switchBefore = await videos.boundingBox();
	await videos.focus();
	await page.keyboard.press("Space");
	await expect(videos).toHaveAttribute("aria-pressed", "true");
	await expect.poll(() => videos.boundingBox()).toEqual(switchBefore);
	await expect(dialog).toContainText("Seedance 2.6");
	await expect(dialog).toContainText("HappyWan Prime");
	await expect(dialog).not.toContainText("Seedance 1.5 Pro");
	await expect(dialog).not.toContainText(outputEstimate);
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(trigger).toBeFocused();

	await page.locator('[data-test="public-pricing-interval-month"]').click();
	await compareCards(page, 4);
	await checkModels(ultimate);
	await expect(ultimate).not.toContainText("Annual plans save credits on select videos");
	await expect(ultimate.locator("a")).toHaveAttribute(
		"href",
		"/pricing?plan=ultimate&interval=month",
	);
	await trigger.click();
	await expect(dialog.getByRole("button", { name: "Images" })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await dialog.locator(":scope > button").click();
	await expect(dialog).toBeHidden();
	await page.locator('[data-test="public-pricing-credit-packs-tab"]').click();
	await expect(page.locator(picker)).toBeHidden();
	await expect(page.locator("#public-credit-pack-pricing")).toContainText(
		"No subscription required.",
	);
	await expect(packs).toHaveCount(4);
	await expect(packs.first().locator("svg").first()).toBeVisible();
	const waffo = page.getByRole("radio", { name: "Waffo" });
	await waffo.check();
	await page.locator('[data-test="public-pricing-interval-year"]').click();
	await page.locator('[data-test="public-pricing-credit-packs-tab"]').click();
	await expect(waffo).toBeChecked();
});

for (const locale of ["en", "de", "es", "fr"] as const) {
	test("plan previews stay readable and keep checkout links in " + locale, async ({ page }) => {
		const suffix = locale === "en" ? "" : "&lang=" + locale;
		await page.setViewportSize({ width: 320, height: 640 });
		await page.goto("/pricing?interval=year" + suffix);
		const group = page.locator(picker);
		const card = page.locator(visibleCards);
		await expect(group.getByRole("button")).toHaveCount(3);
		await group.getByRole("button", { name: /Ultimate/ }).click();
		await expect(card).toHaveAttribute("data-plan-id", "ultimate");
		await expect(card.locator("a")).toHaveAttribute(
			"href",
			"/pricing?plan=ultimate&interval=year" + suffix,
		);
		await checkModels(card);
		const priceBlock = card.locator('[data-test="public-pricing-ultimate-price"]').locator("..");
		const lineCount = await priceBlock.evaluate((el) => {
			const price = el.querySelector("strong")!.getBoundingClientRect();
			const interval = el.querySelector("span")!.getBoundingClientRect();
			return interval.top >= price.bottom ? 2 : 1;
		});
		expect(lineCount).toBe(1);
		await expect(page.locator(plans)).not.toContainText("pricing.");
		await assertFits(page.locator(plans));
		await card.locator('[data-test="plan-model-details"]').click();
		const dialog = page.locator(directory);
		await expect(dialog).toBeVisible();
		await expect(dialog.locator('[data-model-kind="images"] dd')).toHaveCount(4);
		await expect(dialog).not.toContainText(/media\.create|pricing\./);
		await assertFits(dialog);
		await dialog.getByRole("group").getByRole("button").last().click();
		await expect(dialog.locator('[data-model-kind="videos"]')).toBeVisible();
		await assertFits(dialog);
		await dialog.locator("dd").last().scrollIntoViewIfNeeded();
		await expect(dialog.locator("dd").last()).toBeInViewport();
		const close = dialog.locator(":scope > button");
		await expect(close).toBeInViewport();
		await close.click();
		await expect(dialog).toBeHidden();
		await page.locator('[data-test="public-pricing-interval-month"]').click();
		await expect(group.getByRole("button")).toHaveCount(4);
		await expect(card).toHaveAttribute("data-plan-id", "ultimate");
		await checkModels(card);
		for (const [name, id] of [
			["Starter", "starter"],
			["Pro", "creator"],
			["Max", "studio"],
		] as const) {
			await group.getByRole("button", { name: new RegExp("^" + name) }).click();
			await checkModels(card);
			await expect(card.locator("a")).toHaveAttribute(
				"href",
				"/pricing?plan=" + id + "&interval=month" + suffix,
			);
			await assertFits(page.locator(plans));
			await expect(page.getByRole("dialog")).toHaveCount(0);
		}
		await page.setViewportSize({ width: 820, height: 1000 });
		await expect(card).toHaveCount(1);
		await assertFits(page.locator(plans));
		await page.setViewportSize({ width: 1440, height: 980 });
		await compareCards(page, 4);
		await page.locator('[data-test="public-pricing-interval-year"]').click();
		await compareCards(page, 3);
	});
}

test("homepage and Create include the same model access and local model marks", async ({
	page,
	baseURL,
}) => {
	test.setTimeout(120_000);
	// Header links navigate straight to the pricing section. A bare home visit
	// intentionally opens the separate feature showcase for first-time guests.
	for (const path of ["/#pricing", "/create#pricing"]) {
		await page.goto(path, { waitUntil: "domcontentloaded" });
		const section = page.locator("#pricing");
		await section.scrollIntoViewIfNeeded();
		const pro = section.locator('[data-plan-id="creator"]');
		await checkModels(pro);
		const links = await section
			.locator("a, img")
			.evaluateAll((nodes) =>
				nodes.map((node) => node.getAttribute("href") ?? node.getAttribute("src")),
			);
		for (const url of links) expect(new URL(url!, baseURL).origin).toBe(new URL(baseURL!).origin);
		const trigger = pro.locator('[data-test="plan-model-details"]');
		await expect(trigger).toBeEnabled({ timeout: 20_000 });
		await trigger.click();
		await expect(page.locator(directory)).toHaveAccessibleName("Models in Pro");
		await page.keyboard.press("Escape");
		await expect(page.locator(directory)).toBeHidden();
	}
});
