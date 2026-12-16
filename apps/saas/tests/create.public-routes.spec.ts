import path from "node:path";

import { expect, test } from "@playwright/test";

import english from "../../../packages/i18n/translations/en/marketing.json";
import french from "../../../packages/i18n/translations/fr/marketing.json";

test.beforeEach(async ({ page }) => {
	test.setTimeout(150_000);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.route("**/api/analytics/policy", (route) =>
		route.fulfill({ json: { requiresOptIn: true, privacySignal: true } }),
	);
	await page.route("**/api/analytics/traffic", (route) =>
		route.fulfill({ json: { accepted: true } }),
	);
});

test("the generator sends an editable example to the text-only sign-in draft", async ({
	page,
	baseURL,
}, testInfo) => {
	await page.setViewportSize({ width: 1440, height: 960 });
	await page.route("**/login?**", (route) =>
		route.fulfill({ contentType: "text/html", body: "<h1>Sign in</h1>" }),
	);
	await page.goto("/create");
	await expect(page).toHaveTitle("AI Image Generator — Create Images From Text | EzImageAI");
	await expect(page.locator('meta[name="description"]')).toHaveAttribute(
		"content",
		english.home.create.metaDescription,
	);
	await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
		"href",
		new URL("/create", baseURL).href,
	);
	await expect(page.locator("h1")).toHaveText("AI Image Generator & Editor");
	await expect(page.getByText(english.home.create.subtitle)).toBeVisible();
	await expect(page.locator('[data-test="content-policy-reminder"]')).toBeVisible();
	await expect(page.locator("#homepage-showcase")).toHaveCount(0);
	const gallery = page.locator("#examples");
	await expect(gallery.getByRole("button")).toHaveCount(3);
	const model = page.locator('[data-test="landing-model-trigger"]');
	await expect(model).toBeEnabled();
	await model.click();
	await page.getByRole("button", { name: "Seedream", exact: true }).click();
	await page.locator('[data-test="landing-model-image-seedream-5-5"]').click();
	await expect(model).toContainText("Seedream 5.5");
	const selectedModelUrl = new URL("/create?model=image-seedream-5-5", baseURL).href;
	await expect(page).toHaveURL(selectedModelUrl);
	await gallery.scrollIntoViewIfNeeded();
	for (const image of await gallery.locator("img").all()) {
		await expect
			.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
			.toBeGreaterThan(0);
	}
	await gallery.screenshot({
		path: testInfo.outputPath("create-prompts.png"),
		style: "nextjs-portal{display:none}",
	});
	const input = page.locator("#landing-edit-prompt");
	await input.fill("Old idea");
	await gallery.getByRole("button", { name: /Underwater city/ }).click();
	await expect(input).toHaveValue(english.home.create.examples.city.prompt);
	await expect(input).toBeFocused();
	await expect(model).toContainText("Seedream 5.5");
	await expect(page).toHaveURL(selectedModelUrl);
	await page.screenshot({
		path: testInfo.outputPath("create-workspace.png"),
		animations: "disabled",
		style: "nextjs-portal{display:none}",
	});
	const revised = english.home.create.examples.city.prompt.replace("yellow", "red");
	await input.fill(revised);
	await page.locator('[data-test="landing-generate"]').click();
	await page.waitForURL(/\/login\?redirectTo=/);
	const draft = await page.evaluate(() =>
		JSON.parse(sessionStorage.getItem("ezpic.editor-upgrade.v1") ?? "null"),
	);
	expect(draft).toMatchObject({
		draft: { input: { kind: "text-to-image", prompt: revised } },
		sourceReady: false,
	});
});

test("a narrow translated generator keeps the reference photo when choosing another prompt", async ({
	page,
	baseURL,
}, testInfo) => {
	await page.setViewportSize({ width: 320, height: 720 });
	await page.route("**/api/media/guest-capability", (route) =>
		route.fulfill({
			json: { version: "create-test", enabled: true, reason: null, disabledProducts: [] },
		}),
	);
	await page.route("**/api/media/guest-drafts/upload", (route) =>
		route.fulfill({
			json: {
				status: "SEALED",
				assetId: "create-reference",
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			},
		}),
	);
	await page.route("**/api/media/guest-drafts/upload-completions", (route) =>
		route.fulfill({ json: { status: "READY", handoff: "LOGIN_REQUIRED" } }),
	);
	await page.goto("/create?lang=fr");
	await expect(page).toHaveTitle(`${french.home.create.metaTitle} | EzImageAI`);
	await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
		"href",
		new URL("/create?lang=fr", baseURL).href,
	);
	await expect(page.getByText(french.home.create.subtitle)).toBeVisible();
	await expect(page.locator('[data-test="landing-model-trigger"]')).toBeEnabled();
	await page
		.locator("#landing-source-image")
		.setInputFiles(path.resolve(__dirname, "../public/images/christmas/pet.webp"));
	const preview = page.locator('[data-test="landing-source-panel"] img[src^="blob:"]');
	await expect(preview).toBeVisible();
	const original = await preview.getAttribute("src");
	const gallery = page.locator("#examples");
	await gallery.evaluate((section) =>
		section.scrollIntoView({ block: "start", behavior: "instant" }),
	);
	await gallery
		.locator("img")
		.first()
		.evaluate((img: HTMLImageElement) => img.decode());
	const headerBottom = await page
		.locator(".studio-topbar")
		.evaluate((el) => el.getBoundingClientRect().bottom);
	expect(
		await gallery.getByRole("heading").evaluate((el) => el.getBoundingClientRect().top),
	).toBeGreaterThanOrEqual(headerBottom);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
	await page.screenshot({
		path: testInfo.outputPath("create-prompts-mobile.png"),
		style: "nextjs-portal{display:none}",
	});
	await gallery.getByRole("button").last().click();
	await expect(page.locator("#landing-edit-prompt")).toHaveValue(
		french.home.create.examples.product.prompt,
	);
	await expect(preview).toHaveAttribute("src", original!);
	await expect(page.locator('#how-it-works a[href="/examples?lang=fr"]')).toHaveCount(1);
});
