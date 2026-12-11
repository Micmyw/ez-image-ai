import { expect, test, type Page } from "@playwright/test";

import { getPublicProductCatalog } from "../../../packages/ai/media/catalog/public";
import {
	NANO_BANANA_3_CUP,
	NANO_BANANA_3_PATH as path,
} from "../modules/image-tools/lib/nano-banana-3";

const productKey = "image-nano-banana-3";
const revision = "a".repeat(64);
const locales = {
	en: {
		title: "Nano Banana 3 Image Generator",
		searchTitle: /Image Generator, Prompts & Pricing/,
		description: /product photography prompt/,
		lettering: /OAK SOAP.*OAT SOAP/,
		flatOutput: /one PNG or JPEG per edit/,
		firstExample: "Make a transparent PNG sticker",
		faq: /compare with Nano Banana 2/,
	},
	de: {
		title: "KI-Bilder mit Nano Banana 3 erstellen",
		searchTitle: /Prompts und Kosten/,
		description: /Hintergrund eines eigenen Fotos ändern/,
		lettering: /WALDHONIGG.*WALDHONIG/,
		flatOutput: /ein einzelnes Bild als PNG oder JPEG/,
		firstExample: "Den Bildhintergrund ändern",
		faq: /ein Abo/,
	},
	es: {
		title: "Crea imágenes y edita fotos con Nano Banana 3",
		searchTitle: /crear imágenes con IA y editar fotos/,
		description: /restaura una imagen antigua/,
		lettering: /CERAMICA.*CERÁMICA/,
		flatOutput: /una sola imagen en PNG o JPEG/,
		firstExample: "Restaura una foto antigua",
		faq: /Es gratis/,
	},
	fr: {
		title: "Créer et retoucher des images avec Nano Banana 3",
		searchTitle: /retouche photo et la création d’images/,
		description: /motif sur fond transparent/,
		lettering: /OPEN STUDIO.*PORTES OUVERTES/,
		flatOutput: /une seule image PNG ou JPEG/,
		firstExample: "Retoucher la couleur d’un objet",
		faq: /prix d’une retouche/,
	},
};

test.setTimeout(180_000);
test.use({ contextOptions: { reducedMotion: "reduce" } });

async function serveLocalCatalog(page: Page, enabled = true) {
	const catalog = getPublicProductCatalog({
		enabledProviders: new Set(["kie"]),
		generationEnabled: true,
		disabledProductKeys: new Set(enabled ? [] : [productKey]),
	});
	await page.route("**/api/media/guest-capability**", (route) =>
		route.fulfill({
			json: {
				version: "local-browser-fixture",
				enabled: true,
				reason: null,
				upload: {
					mimeTypes: ["image/jpeg", "image/png", "image/webp"],
					maximumBytes: 10 * 1024 * 1024,
				},
				catalogRevision: revision,
				queueEstimate: { kind: "capacity" },
			},
		}),
	);
	await page.route("**/api/rpc/media/getPublicCatalog**", (route) =>
		route.fulfill({
			json: { json: { ...catalog, revision } },
		}),
	);
}

test.beforeEach(async ({ page, baseURL }) => {
	expect(["localhost", "127.0.0.1", "[::1]"]).toContain(new URL(baseURL!).hostname);
	await page.route("**/api/**", (route) =>
		route.fulfill({
			status: route.request().method() === "GET" ? 200 : 403,
			json: null,
		}),
	);
});

test("serves the four localized pages, original image, prices and canonical links", async ({
	page,
	request,
	baseURL,
}, testInfo) => {
	await serveLocalCatalog(page);
	const sitemap = await (await request.get("/sitemap.xml")).text();
	for (const [lang, copy] of Object.entries(locales)) {
		const href = path + (lang === "en" ? "" : "?lang=" + lang);
		const response = await page.goto(href);
		expect(response?.status()).toBe(200);
		await expect(page.locator("h1")).toHaveText(copy.title);
		await expect(page).toHaveTitle(copy.searchTitle);
		await expect(page.locator('meta[name="description"]')).toHaveAttribute(
			"content",
			copy.description,
		);
		await expect(page.locator("article[data-prompt] h3").first()).toHaveText(copy.firstExample);
		await expect(
			page.locator('section[aria-labelledby="banana-faq"] summary').filter({ hasText: copy.faq }),
		).toHaveCount(1);
		await expect(page.locator("html")).toHaveAttribute("lang", lang);
		await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", baseURL + href);
		await expect(page.locator('link[hreflang="fr"]')).toHaveAttribute(
			"href",
			baseURL + path + "?lang=fr",
		);
		await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /^index, follow/);
		await expect(
			page.locator('[data-footer-group="models"] a').filter({ hasText: "Nano Banana 3" }),
		).toHaveAttribute("href", href);
		const menu = page.locator('[data-test="studio-models-menu"]:visible');
		await menu.click();
		const modelLink = page.locator(".studio-model-popover a").filter({ hasText: "Nano Banana 3" });
		await expect(modelLink).toHaveCount(1);
		await expect(modelLink).toHaveAttribute("href", href);
		await page.keyboard.press("Escape");
		expect(sitemap).toContain("<loc>" + baseURL + href + "</loc>");
		await expect(page.locator("main dl dt")).toHaveText(["1K", "2K", "4K", "8K"]);
		await expect(page.locator("main dl dd")).toHaveText([/^9\s/, /^13\s/, /^19\s/, /^38\s/]);
		const prices = page.locator('section[aria-labelledby="banana-credits"]');
		await expect(prices).toContainText(/Nano Banana 2[^.]*4K/);
		await expect(prices).toContainText(/8K[^.]*8[.,\s]?192 × 8[.,\s]?192/);
		const features = page.locator('section[aria-labelledby="banana-features"]');
		await expect(features.getByRole("heading", { level: 3 })).toHaveCount(4);
		await expect(features).toContainText(copy.lettering);
		const layers = features.getByRole("listitem").filter({ hasText: "Google Flow" });
		await expect(layers).toContainText("SVG");
		await expect(layers).toContainText(copy.flatOutput);
		await features.screenshot({
			path: testInfo.outputPath(`features-${lang}.png`),
			animations: "disabled",
			style: "nextjs-portal { display: none !important }",
		});
		const image = page.locator("figure img");
		await expect(image).toHaveAttribute("src", NANO_BANANA_3_CUP.image.src);
		await expect
			.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
			.toBe(768);
		await expect(page.locator("figure a").first()).toHaveAttribute(
			"href",
			NANO_BANANA_3_CUP.original,
		);
		expect(
			await page
				.locator("main a[href]")
				.evaluateAll((links) =>
					links
						.filter((link) => ["http:", "https:"].includes((link as HTMLAnchorElement).protocol))
						.every((link) => (link as HTMLAnchorElement).origin === location.origin),
				),
		).toBe(true);
		const desktop = page.viewportSize()!;
		await page.setViewportSize({ width: 320, height: 700 });
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
		await page.setViewportSize(desktop);
	}
	const original = await request.get(NANO_BANANA_3_CUP.original);
	expect(original.ok()).toBe(true);
	expect(original.headers()["content-type"]).toMatch(/image\/jpeg/);
	const privateView = await page.goto(path + "?lang=de&resume=workspace");
	expect(privateView?.headers()["x-robots-tag"]).toBe("noindex, nofollow");
});

test("switches languages in the model page menu and retains its localized address", async ({
	page,
	baseURL,
}) => {
	await serveLocalCatalog(page);
	await page.goto(path);
	await expect(page.locator('[data-test="landing-model-trigger"]')).toBeEnabled();
	const trigger = page.locator("button.studio-language:visible");
	for (const [lang, label] of [
		["de", "Deutsch"],
		["es", "Español"],
		["fr", "Français"],
		["en", "English"],
	] as const) {
		const option = page.getByRole("menuitemradio", { name: label, exact: true });
		if (!(await option.isVisible())) await trigger.click();
		await option.click({ timeout: 10_000 });
		const href = lang === "en" ? path : `${path}?lang=${lang}`;
		await expect(page).toHaveURL(baseURL + href);
		await expect(page.locator("h1")).toHaveText(locales[lang].title);
		await expect(page.locator("html")).toHaveAttribute("lang", lang);
		await expect(trigger).toHaveAttribute("title", label);
	}
});

test("selects Nano Banana 3, applies a preset and retains the edited 8K draft through sign-in", async ({
	page,
	baseURL,
}) => {
	await serveLocalCatalog(page);
	await page.goto(path + "?lang=fr");
	const editor = page.locator("#image-editor");
	await expect(editor.locator('[data-test="landing-model-trigger"]')).toContainText(
		"Nano Banana 3",
	);
	const sticker = page.locator('main article[data-prompt="sticker"]');
	await sticker.getByRole("button").click();
	await expect(page.locator("#landing-edit-prompt")).toHaveValue(
		await sticker.locator("p").innerText(),
	);
	await editor.locator('[data-test="landing-output-settings-trigger"]').click();
	const panel = page.locator('[data-test="landing-output-settings-panel"]');
	await expect(panel.getByRole("button", { name: "PNG", exact: true })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(panel.getByRole("button", { name: /transparent/i })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await panel.getByRole("button", { name: "8K", exact: true }).click();
	await expect(panel.locator('[data-test="landing-settings-credits"]')).toContainText("38");
	await page.keyboard.press("Escape");
	const prompt = "Une tasse en émail bleu, sans ombre.";
	await page.locator("#landing-edit-prompt").fill(prompt);
	await editor.locator('[data-test="landing-generate"]').click();
	await page.waitForURL(/\/login\?/, { waitUntil: "domcontentloaded", timeout: 30_000 });
	const destination = new URL(new URL(page.url()).searchParams.get("redirectTo")!, baseURL);
	expect(destination.pathname).toBe(path);
	expect(destination.searchParams.get("lang")).toBe("fr");
	expect(destination.searchParams.get("model")).toBe(productKey);
	const capsule = destination.searchParams.get("authDraft");
	expect(capsule).toBeTruthy();
	const values = await page.evaluate(async (id) => {
		const db = await new Promise<IDBDatabase>((resolve, reject) => {
			const opened = indexedDB.open("ezpic-auth-drafts");
			opened.onsuccess = () => resolve(opened.result);
			opened.onerror = () => reject(opened.error);
		});
		try {
			return await new Promise((resolve, reject) => {
				const stored = db.transaction("drafts").objectStore("drafts").get(id!);
				stored.onsuccess = () => resolve(stored.result?.values);
				stored.onerror = () => reject(stored.error);
			});
		} finally {
			db.close();
		}
	}, capsule);
	expect(values).toMatchObject({
		productKey,
		skuKey: "nano-banana-3-8k",
		prompt,
		background: "transparent",
		outputFormat: "png",
	});
});

test("keeps an unavailable model from silently submitting another model", async ({ page }) => {
	await serveLocalCatalog(page, false);
	await page.goto(path);
	await page.locator("#landing-edit-prompt").fill("Photograph a teacup.");
	await expect(
		page.locator("#image-editor").getByText(/requested model.*unavailable/i),
	).toBeVisible();
	await expect(page.locator('[data-test="landing-generate"]')).toBeDisabled();
});

test("fits the generator and image on desktop and narrow phones", async ({ page }, testInfo) => {
	await serveLocalCatalog(page);
	for (const [width, height] of [
		[1440, 1000],
		[390, 844],
		[320, 700],
	] as const) {
		await page.setViewportSize({ width, height });
		await page.goto(path);
		await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText(
			"Nano Banana 3",
		);
		await expect(page.locator("#landing-edit-prompt")).toBeVisible();
		await expect
			.poll(() =>
				page
					.locator("figure img")
					.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0),
			)
			.toBe(true);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
			width,
		);
		await expect(page.locator('[data-test="landing-model-trigger"]')).toBeEnabled();
		const modelLabel = page.locator('[data-test="landing-model-trigger"] .truncate');
		expect(await modelLabel.evaluate((label) => label.scrollWidth <= label.clientWidth)).toBe(true);
		await page.screenshot({
			path: testInfo.outputPath(`nano-banana-3-${width}.png`),
			fullPage: true,
			animations: "disabled",
			caret: "initial",
			style: "nextjs-portal { display: none !important }",
		});
	}
});
