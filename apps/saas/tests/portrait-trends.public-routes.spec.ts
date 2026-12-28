import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { animalPrompt } from "../modules/portrait-trends/lib/animal";
import {
	ANIMAL_PATH,
	ANIMALS,
	FRONT_ROW_PATH,
	HUNGRY_CAT_PATH,
} from "../modules/portrait-trends/lib/paths";
import { mockGuestChallenge } from "./fixtures/guest-challenge";
import { happyWanSandbox } from "./helpers/happywan-sandbox";
import { portraitObservations } from "./helpers/portrait-observations";
import { addSessionCookieHint } from "./helpers/session-cookie";

const image = path.resolve(__dirname, "../public/images/animal-twin/fox-photo.webp");
const signIn = (page: Page) =>
	page.locator("#video-editor").getByRole("button", { name: /Sign in to/ });
const videoAction = (page: Page) => page.locator('[data-test="front-row-action"]');
const videoFile = (page: Page) => page.getByLabel("Upload portrait", { exact: true });

test.setTimeout(150_000);
test.use({ serviceWorkers: "block", contextOptions: { reducedMotion: "reduce" } });
test.beforeEach(async ({ page, context, baseURL }) => {
	const origin = new URL(baseURL!).origin;
	expect(["localhost", "127.0.0.1", "[::1]"]).toContain(new URL(origin).hostname);
	await context.addCookies([
		{ name: "consent", value: "false", url: origin },
		{ name: "consent_version", value: "2", url: origin },
	]);
	await mockGuestChallenge(page);
	await page.route("**/api/analytics/policy", (route) =>
		route.fulfill({ json: { requiresOptIn: true, privacySignal: false } }),
	);
	await page.route("**/api/media/guest-capability", (route) =>
		route.fulfill({
			json: {
				version: "portrait-fixture",
				enabled: true,
				reason: route.request().headers()["x-ezpic-check-trial"] === "1" ? "TRIAL_AVAILABLE" : null,
				disabledProducts: [],
			},
		}),
	);
	await page.route("**/api/rpc/payments/getImagePassOffer**", (route) =>
		route.fulfill({ json: { json: { available: false } } }),
	);
});

async function capture(page: Page, name: string, fullPage = false) {
	if (process.env.PORTRAIT_TRENDS_CAPTURE !== "true") return;
	const dir = path.resolve(__dirname, "../../../output/playwright/portrait-trends");
	await mkdir(dir, { recursive: true });
	await page.evaluate(() => document.fonts.ready.then(() => undefined));
	await page.screenshot({
		path: path.join(dir, name + ".png"),
		animations: "disabled",
		fullPage,
		style: "nextjs-portal {display:none!important}",
	});
}

for (const [slug, route, title] of [
	["animal", ANIMAL_PATH, "What Animal Do I Look Like?"],
	["fashion", FRONT_ROW_PATH, "Fashion Show Front Row AI"],
] as const) {
	test(
		slug + " public tool shows the first action, artwork and canonical across breakpoints",
		async ({ page, baseURL }) => {
			const state = await happyWanSandbox(page);
			await page.setViewportSize({ width: 1440, height: 900 });
			const response = await page.goto(route);
			expect(response?.status()).toBe(200);
			expect(response?.headers()["x-robots-tag"]).toBeUndefined();
			const tool = page.locator("main[data-trend]");
			await expect(tool.locator("h1")).toHaveText(title);
			await expect(page.locator("h1")).toHaveCount(1);
			await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
				"href",
				new URL(route, baseURL).href,
			);
			await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
				"content",
				/^index,? follow/,
			);
			const cover = new URL(
				slug === "animal" ? "/images/animal-twin/share.webp" : "/images/front-row/share.webp",
				baseURL,
			);
			for (const selector of ['meta[property="og:image"]', 'meta[name="twitter:image"]'])
				await expect(page.locator(selector)).toHaveAttribute("content", cover.href);
			await expect(page.locator('meta[property="og:image:width"]')).toHaveAttribute(
				"content",
				"1200",
			);
			await expect(page.locator('meta[property="og:image:height"]')).toHaveAttribute(
				"content",
				"630",
			);
			const schema = JSON.parse(
				(await tool.locator('script[type="application/ld+json"]').textContent())!,
			);
			expect(schema["@type"]).toBe("BreadcrumbList");
			expect(schema.itemListElement.at(-1).item).toBe(new URL(route, baseURL).href);
			await expect(tool.getByRole("radio").first()).toBeEnabled({ timeout: 30000 });
			await expect
				.poll(() =>
					tool
						.locator("figure img")
						.evaluateAll((items) =>
							items.every((item) => (item as HTMLImageElement).naturalWidth > 0),
						),
				)
				.toBe(true);
			const action =
				slug === "animal" ? page.locator('[data-test="landing-generate"]') : signIn(page);
			const upload =
				slug === "animal"
					? tool.locator("button[data-reference-upload]")
					: tool.getByRole("button", { name: /Upload a portrait/ });
			const links = await tool
				.locator("a[href]")
				.evaluateAll((items) => items.map((item) => item.getAttribute("href")));
			expect(links).toContain(slug === "animal" ? FRONT_ROW_PATH : ANIMAL_PATH);
			expect(
				links.filter(
					(link) =>
						!link?.startsWith("mailto:") &&
						new URL(link!, baseURL).origin !== new URL(baseURL!).origin,
				),
			).toEqual([]);
			const metrics: Record<string, number> = {};
			await tool.locator("details").last().scrollIntoViewIfNeeded();
			await expect
				.poll(() =>
					tool
						.locator("img")
						.evaluateAll(
							(items) => items.filter((item) => !(item as HTMLImageElement).naturalWidth).length,
						),
				)
				.toBe(0);
			await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
			await capture(page, slug + "-page", true);
			for (const [width, height] of [
				[1440, 900],
				[1280, 720],
				[1024, 768],
				[820, 960],
				[768, 844],
				[390, 844],
				[360, 800],
				[320, 768],
			] as const) {
				await page.setViewportSize({ width, height });
				await expect(upload).toBeVisible();
				await expect(action).toBeVisible();
				await capture(page, slug + "-" + width);
				const box = (await action.boundingBox())!;
				metrics[width] = Math.round(box.y + box.height - height);
				expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
					width,
				);
				await expect(upload).toBeInViewport({ ratio: 0.8 });
			}
			expect(Object.entries(metrics).filter(([, over]) => over > 0)).toEqual([]);
			await tool.locator("summary").first().press("Enter");
			await expect(tool.locator("details").first()).toHaveAttribute("open", "");
			for (const [query, robots] of [
				["?lang=fr", "noindex, follow"],
				[slug === "animal" ? "?reuseJob=private" : "?videoJob=private", "noindex, nofollow"],
			]) {
				const privatePage = await page.goto(route + query);
				expect(privatePage?.status()).toBe(200);
				await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", robots!);
				await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
					"href",
					new URL(route, baseURL).href,
				);
				await expect(tool.locator('script[type="application/ld+json"]')).toHaveCount(0);
			}
			expect(state.errors).toEqual([]);
			expect(state.received).toHaveLength(0);
			expect(state.uploads).toBe(0);
		},
	);
}

test("the English home page, menus and footer lead to the featured tools", async ({ page }) => {
	const state = await happyWanSandbox(page);
	await page.addLocatorHandler(
		page.locator('[data-test="homepage-showcase"][open]'),
		async (dialog) => {
			await dialog.locator("button[data-showcase-close]").click();
		},
	);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto("/");
	for (const [group, footer, shelf, route] of [
		["image", "tools", "#image-tools", ANIMAL_PATH],
		["video", "video", '[aria-labelledby="video-template-heading"]', FRONT_ROW_PATH],
		["video", "video", '[aria-labelledby="video-template-heading"]', HUNGRY_CAT_PATH],
	] as const) {
		const selector = 'a[href="' + route + '"]';
		const card = page.locator(shelf).locator(selector);
		await expect(card).toHaveCount(1);
		await card.scrollIntoViewIfNeeded();
		await expect
			.poll(
				() =>
					card
						.locator("img")
						.first()
						.evaluate((node) => (node as HTMLImageElement).naturalWidth),
				{ timeout: 15000, message: "Homepage image for " + route },
			)
			.toBeGreaterThan(0);
		if (route === HUNGRY_CAT_PATH && process.env.CAT_CAPTURE === "true") {
			const dir = path.resolve(__dirname, "../../../output/playwright/hungry-cat");
			await mkdir(dir, { recursive: true });
			await card.screenshot({ path: path.join(dir, "home-card.png"), animations: "disabled" });
		}
		await expect(
			page.locator('[data-footer-group="' + footer + '"]').locator(selector),
		).toHaveCount(1);
		await page.locator('[data-test="studio-' + group + '-menu"]').click();
		const menu = page.locator(".studio-navigation-popover").locator(selector);
		await expect(menu).toBeVisible();
		if (group === "image") await expect(menu.locator("..")).toContainText("Photo effects");
		await page.keyboard.press("Escape");
	}
	const grid = page.locator('[aria-labelledby="video-template-heading"]');
	await expect(grid).toContainText("a front row seat at a fashion show");
	const front = grid.locator('a[href="' + FRONT_ROW_PATH + '"]');
	const cat = grid.locator('a[href="' + HUNGRY_CAT_PATH + '"]');
	const other = grid.locator('a[href*="/video-templates/"]').first();
	for (const width of [1440, 390, 320]) {
		await page.setViewportSize({ width, height: 844 });
		await front.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
		await expect(front).toBeInViewport({ ratio: 1 });
		const featuredBox = (await front.boundingBox())!;
		const catBox = (await cat.boundingBox())!;
		expect(catBox.width).toBeCloseTo(featuredBox.width, 0);
		expect(catBox.x + catBox.width).toBeLessThanOrEqual(width);
		const siblingBox = (await other.boundingBox())!;
		if (width < 1024) {
			expect(catBox.y + catBox.height).toBeLessThanOrEqual(featuredBox.y);
			expect(featuredBox.width).toBeGreaterThan(siblingBox.width * 2);
			expect(featuredBox.y + featuredBox.height).toBeLessThanOrEqual(siblingBox.y);
		} else {
			expect(featuredBox.width).toBeCloseTo(siblingBox.width, 0);
		}
		expect(featuredBox.x + featuredBox.width).toBeLessThanOrEqual(width);
		if (width !== 320) await capture(page, "home-video-" + width);
	}
	// Client transitions retain the home document's CSP. Require a new
	// document so the player can load without weakening the homepage.
	const documentResponse = page.waitForResponse(
		(response) =>
			response.request().resourceType() === "document" &&
			new URL(response.url()).pathname === HUNGRY_CAT_PATH,
	);
	await cat.click();
	expect((await documentResponse).headers()["content-security-policy"]).toContain(
		"https://www.instagram.com/reel/",
	);
	await expect(page.getByRole("region", { name: "Trend references" })).toBeVisible();
	await page.goto("/?lang=de");
	await expect(grid).toContainText("Gib deinen Fotos eine Rolle.");
	await expect(grid).toContainText("Rap-, Tanz- und Tiervorlagen.");
	await expect(front).toHaveCount(0);
	await expect(cat).toHaveCount(0);
	expect(state.uploads).toBe(0);
	expect(state.received).toHaveLength(0);
});

for (const [label, tool, route, width] of [
	["Animal twin", "animal-twin", ANIMAL_PATH, 1440],
	["Front row", "front-row", FRONT_ROW_PATH, 390],
] as const) {
	test("one visible recommendation, selection and entry for " + label, async ({ page }) => {
		const state = await happyWanSandbox(page);
		const received = await portraitObservations(page);
		await page.setViewportSize({ width, height: 900 });
		await page.goto("/");
		const popup = page.locator("#homepage-showcase[data-showcase-enhanced]");
		await expect(popup).toBeVisible();
		await expect.poll(() => received).toEqual(["/ portrait_showcase_viewed"]);
		const picker = popup.getByRole("button", { name: label, exact: true });
		await picker.click();
		await picker.click();
		await expect(popup.locator("[data-showcase-create]")).toHaveAttribute("href", route);
		await popup.locator("[data-showcase-create]").press("Enter");
		await expect(page).toHaveURL((url) => url.pathname === route && !url.search && !url.hash, {
			timeout: 45_000,
		});
		await expect(page.locator("main[data-trend] h1")).toBeVisible();
		expect(received).toEqual([
			"/ portrait_showcase_viewed",
			"/ " + tool + " homepage_idea_preview_selected showcase",
			"/ " + tool + " homepage_idea_selected showcase",
		]);
		const sibling = tool === "animal-twin" ? FRONT_ROW_PATH : ANIMAL_PATH;
		const other = tool === "animal-twin" ? "front-row" : "animal-twin";
		await page.locator(`main[data-trend] a[href="${sibling}"]`).first().click();
		await expect(page).toHaveURL((url) => url.pathname === sibling, { timeout: 45_000 });
		await expect
			.poll(() => received.slice(3))
			.toEqual([route + " " + other + " clicked related_tool"]);
		expect(state.uploads).toBe(0);
		expect(state.received).toHaveLength(0);
		expect(state.errors).toEqual([]);
	});
}

test("translated recommendations fit a narrow screen and identify English destinations", async ({
	page,
	context,
}) => {
	const state = await happyWanSandbox(page);
	await context.clearCookies();
	const events = await portraitObservations(page, false);
	await page.setViewportSize({ width: 320, height: 640 });
	for (const [locale, photo, video] of [
		["de", "Tier-Duo", "Erste Reihe"],
		["es", "Doble animal", "Primera fila"],
		["fr", "Duo animal", "Premier rang"],
	] as const) {
		await page.goto("/?lang=" + locale);
		const dialog = page.locator("#homepage-showcase[data-showcase-enhanced]");
		await expect(dialog).toBeVisible({ timeout: 15_000 });
		for (const [label, target] of [
			[photo, ANIMAL_PATH],
			[video, FRONT_ROW_PATH],
		] as const) {
			await dialog.getByRole("button", { name: label, exact: true }).click();
			const cta = dialog.locator("[data-showcase-create]");
			await expect(cta).toHaveAttribute("href", target);
			await expect(cta).toContainText("(EN)");
			expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
		}
		if (locale === "de") {
			const notice = dialog.locator("[data-consent-banner]");
			await notice.getByRole("button").first().click();
			await expect(notice).toBeHidden();
		}
		await dialog.locator("[data-showcase-close]").click();
		await expect(dialog).toBeHidden();
		await expect(page.locator('[data-quick-start="animal-twin"]')).toHaveAttribute(
			"href",
			ANIMAL_PATH,
		);
	}
	expect(events).toEqual([]);
	expect(state.errors).toEqual([]);
});

test("recommendation links keep their own placement and require a real click", async ({ page }) => {
	const state = await happyWanSandbox(page);
	// Loading a route for the first time can trigger a dev-server reload of the
	// opener between clicks. Compile each local destination before measuring it.
	for (const path of [ANIMAL_PATH, FRONT_ROW_PATH, HUNGRY_CAT_PATH]) {
		const response = await page.request.get(path);
		expect(response.status()).toBe(200);
		await response.dispose();
	}
	const received = await portraitObservations(page);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto("/#quick-start");
	await expect(page.locator("#landing-source-image[data-ready]")).toBeAttached();
	const animal = `a[href="${ANIMAL_PATH}"]`;
	const front = `a[href="${FRONT_ROW_PATH}"]`;
	const cat = `a[href="${HUNGRY_CAT_PATH}"]`;
	const photoCard = page.locator("#image-tools " + animal);
	await photoCard.hover();
	await page.locator('[data-test="studio-image-menu"]').click();
	const menu = page.locator(".studio-navigation-popover " + animal);
	await expect(menu).toBeVisible();
	expect(received).toHaveLength(0);
	async function newTab(link: ReturnType<Page["locator"]>, middle = false) {
		await expect(page.locator("#landing-source-image[data-ready]")).toBeAttached();
		const href = await link.getAttribute("href");
		// Browser-initiated background tabs can have a null opener.
		const opened = page.context().waitForEvent("page", { timeout: 30_000 });
		await link.click(middle ? { button: "middle" } : { modifiers: ["ControlOrMeta"] });
		const tab = await opened;
		await expect(tab).toHaveURL((url) => url.pathname === href, { timeout: 45_000 });
		await tab.close();
	}
	await newTab(menu);
	await newTab(photoCard);
	await newTab(page.locator('[aria-labelledby="video-template-heading"] ' + front));
	await newTab(page.locator('[data-footer-group="video"] ' + front), true);
	await newTab(page.locator('[aria-labelledby="video-template-heading"] ' + cat));
	await newTab(page.locator('[data-footer-group="video"] ' + cat), true);
	await newTab(page.locator('[data-quick-start="animal-twin"]'));
	await page.setViewportSize({ width: 390, height: 844 });
	await page.locator('[data-test="header-navigation-trigger"]').click();
	const drawer = page.locator(".studio-header-drawer");
	await drawer.locator('[data-navigation-group="video"] summary').click();
	await drawer.locator(front).click();
	await expect(page).toHaveURL((url) => url.pathname === FRONT_ROW_PATH, { timeout: 45_000 });
	await expect
		.poll(() => received)
		.toEqual([
			"/ animal-twin clicked desktop_menu",
			"/ animal-twin clicked image_tools",
			"/ front-row clicked video_templates",
			"/ front-row clicked footer",
			"/ hungry-cat clicked video_templates",
			"/ hungry-cat clicked footer",
			"/ animal-twin homepage_idea_selected quick-start",
			"/ front-row clicked mobile_menu",
		]);
	expect(state.errors).toEqual([]);
});

test("direct arrivals can decline or allow tracking and an invalid file is never a selection", async ({
	page,
	context,
}) => {
	await happyWanSandbox(page);
	await context.clearCookies();
	const received = await portraitObservations(page, false);
	await page.goto(FRONT_ROW_PATH);
	const banner = page.locator("[data-consent-banner]");
	await expect(banner).toBeVisible();
	const pick = async () => {
		const chooser = page.waitForEvent("filechooser");
		await page
			.locator("#video-editor")
			.getByRole("button", { name: /Upload a portrait/ })
			.click();
		await (await chooser).setFiles([]);
	};
	await pick();
	await banner.getByRole("button").first().click();
	await pick();
	await context.clearCookies();
	await page.goto(ANIMAL_PATH);
	await expect(banner).toBeVisible();
	await banner.getByRole("button").nth(1).click();
	await expect(banner).toBeHidden();
	expect(received).toEqual([]);
	const chooser = page.waitForEvent("filechooser");
	await page.locator('[data-test="landing-generate"]').click();
	await (
		await chooser
	).setFiles({ name: "private.txt", mimeType: "text/plain", buffer: Buffer.from("private") });
	await expect(page.locator("#landing-source-image")).toHaveAttribute("aria-invalid", "true");
	await expect.poll(() => received).toEqual([ANIMAL_PATH + " animal-twin upload_clicked"]);
});

for (const manual of [false, true])
	test(
		"one photo, one guest submission with " + (manual ? "a selected animal" : "a surprise animal"),
		async ({ page }) => {
			const state = await happyWanSandbox(page);
			const analytics = await portraitObservations(page, manual);
			const calls: string[] = [];
			const completed: unknown[] = [];
			const sent: unknown[] = [];
			await page.route("**/api/media/guest-drafts/upload", (route) => {
				calls.push("upload");
				return route.fulfill({
					json: {
						status: "SEALED",
						assetId: "portrait-source",
						expiresAt: new Date(Date.now() + 60000).toISOString(),
					},
				});
			});
			await page.route("**/api/media/guest-drafts/upload-completions", (route) => {
				calls.push("complete");
				completed.push(route.request().postDataJSON());
				return route.fulfill({ json: { status: "READY", handoff: "SESSION_READY" } });
			});
			const expires = new Date(Date.now() + 3600000).toISOString();
			const snapshot = {
				jobId: "local-animal-job",
				stage: "EDITING",
				projectedDispatchAt: new Date().toISOString(),
				estimateExpiresAt: expires,
				resultExpiresAt: expires,
				resultAssetId: null,
				watermarked: true,
				trialConsumed: false,
				linkReady: false,
			};
			await page.route("**/api/rpc/media/submitGuestGeneration", (route) => {
				calls.push("submit");
				sent.push(route.request().postDataJSON().json);
				return route.fulfill({ json: { json: snapshot } });
			});
			const result = "/images/animal-twin/leopard-portrait.webp";
			const ready = {
				...snapshot,
				stage: "READY",
				resultAssetId: "animal-output",
				previewUrl: result,
				trialConsumed: true,
				linkReady: true,
			};
			let reveal = false;
			await page.route("**/api/rpc/media/getGuestJob**", (route) =>
				route.fulfill({ json: { json: reveal ? ready : snapshot } }),
			);
			await page.setViewportSize(
				manual ? { width: 390, height: 844 } : { width: 1280, height: 800 },
			);
			await page.goto(ANIMAL_PATH);
			const tool = page.locator("#image-editor");
			await expect(tool.getByRole("radio", { name: "Surprise me" })).toBeChecked();
			await expect(tool.getByRole("textbox")).toHaveCount(0);
			await tool.getByRole("button", { name: "Next example" }).click();
			await expect(tool.getByText(/Deer · Style preview/)).toBeVisible();
			await tool.getByRole("button", { name: "Enlarge original photo" }).click();
			await expect(tool.getByRole("radio", { name: "Surprise me" })).toBeChecked();
			expect(calls).toEqual([]);
			const chooser = page.waitForEvent("filechooser");
			await tool.locator("button[data-reference-upload]").click();
			await (await chooser).setFiles(image);
			const photo = tool.getByRole("img", { name: /preview of fox-photo/i });
			await expect(photo).toHaveAttribute("src", /^blob:/);
			const preview = await photo.getAttribute("src");
			if (manual) {
				await tool.getByRole("radio", { name: "Cat", exact: true }).check();
				await page.getByRole("button", { name: "Use Snow leopard style" }).click();
				await expect(tool.getByRole("radio", { name: "Snow leopard" })).toBeChecked();
				await expect(page).toHaveURL(/look=leopard/);
			} else {
				await expect(page).toHaveURL((url) => !url.searchParams.has("look"));
			}
			await expect(photo).toHaveAttribute("src", preview!);
			await expect.poll(() => calls).toEqual(["upload"]);
			await capture(page, manual ? "animal-selected" : "animal-surprise");
			await tool.getByRole("button", { name: "Try one free edit" }).click();
			await expect(tool.getByRole("button", { name: "View status" })).toBeVisible({
				timeout: 30000,
			});
			expect(calls).toEqual(["upload", "complete", "submit"]);
			await expect
				.poll(() => analytics)
				.toEqual(
					manual
						? [
								ANIMAL_PATH + " animal-twin upload_clicked",
								ANIMAL_PATH + " animal-twin photo_selected",
								ANIMAL_PATH + " animal-twin generate_clicked",
							]
						: [],
				);
			const prompt = (sent[0] as { prompt: string }).prompt;
			expect(ANIMALS.map(animalPrompt)).toContain(prompt);
			if (manual) expect(prompt).toBe(animalPrompt("leopard"));
			const shared = {
				prompt,
				aspectRatio: "9:16",
				productKey: "image-gpt-image-2",
				skuKey: "gpt-image-2-1k",
			};
			expect(completed).toEqual([
				expect.objectContaining({
					...shared,
					returnTo: ANIMAL_PATH + (manual ? "?look=leopard" : ""),
				}),
			]);
			expect(sent).toEqual([
				expect.objectContaining({
					...shared,
					sourceAssetId: "portrait-source",
					idempotencyKey: expect.any(String),
				}),
			]);
			if (manual) {
				reveal = true;
				const downloads: unknown[] = [];
				await page.route("**/api/rpc/media/getGuestAssetAccessUrl**", (route) => {
					downloads.push(route.request().postDataJSON().json);
					return route.fulfill({
						json: {
							json: { url: "/__portrait_download", assetId: "animal-output", expiresIn: 60 },
						},
					});
				});
				await page.route("**/__portrait_download", (route) =>
					route.fulfill({
						path: path.resolve(__dirname, "../public" + result),
						contentType: "image/webp",
						headers: { "Content-Disposition": "attachment; filename=twin.webp" },
					}),
				);
				const guest = tool.locator("#guest-result-region");
				await expect(guest.locator("img").first()).toHaveAttribute("src", result, {
					timeout: 12000,
				});
				await expect(
					tool.getByRole("button", { name: "Sign in to try another animal" }),
				).toBeVisible();
				await guest.scrollIntoViewIfNeeded();
				await capture(page, "animal-result");
				const file = page.waitForEvent("download");
				await guest.getByRole("button", { name: /download image/i }).click();
				const download = await file;
				expect(download.suggestedFilename()).toBe("twin.webp");
				expect(await download.failure()).toBeNull();
				expect(
					(await readFile(await download.path())).equals(
						await readFile(path.resolve(__dirname, "../public" + result)),
					),
				).toBe(true);
				expect(downloads).toEqual([
					{ assetId: "animal-output", jobId: "local-animal-job", disposition: "attachment" },
				]);
				expect(calls).toEqual(["upload", "complete", "submit"]);
			}
			expect(state.errors).toEqual([]);
		},
	);

for (const source of ["header", "editor"] as const)
	test(`the animal choice and local photo survive sign-in from the ${source} without another upload`, async ({
		page,
		baseURL,
	}) => {
		const state = await happyWanSandbox(page);
		const events = await portraitObservations(page);
		await page.route("**/api/media/guest-capability", (route) =>
			route.fulfill({
				json: {
					version: "portrait-fixture",
					enabled: true,
					reason: "REGION_EXCLUDED",
					disabledProducts: [],
				},
			}),
		);
		await page.goto(ANIMAL_PATH + "?look=deer");
		const editor = page.locator("#image-editor");
		await expect(editor.getByRole("radio", { name: "Deer" })).toBeChecked();
		const chooser = page.waitForEvent("filechooser");
		await editor.locator("button[data-reference-upload]").click();
		await (await chooser).setFiles(image);
		await expect(editor.getByRole("img", { name: /preview of fox-photo/i })).toBeVisible();
		if (source === "header")
			await page.locator("a[href^='/login']").filter({ visible: true }).first().click();
		else await editor.locator('[data-test="landing-generate"]').click();
		await page.waitForURL((url) => url.pathname === "/login", { waitUntil: "domcontentloaded" });
		const returning = new URL(new URL(page.url()).searchParams.get("redirectTo")!, baseURL);
		expect(returning.pathname).toBe(ANIMAL_PATH);
		expect(returning.searchParams.get("look")).toBe("deer");
		expect(returning.searchParams.get("authDraft")).toBeTruthy();
		await page.goBack();
		await expect(editor.getByRole("img", { name: /fox-photo.webp/i })).toBeVisible();
		await expect(editor.getByRole("radio", { name: "Deer" })).toBeChecked();
		await expect
			.poll(() => events)
			.toEqual([
				ANIMAL_PATH + " animal-twin upload_clicked",
				ANIMAL_PATH + " animal-twin photo_selected",
				ANIMAL_PATH + " animal-twin sign_in_clicked",
			]);
		expect(state.errors).toEqual([]);
	});

test("a local portrait survives login, then one confirmed video retries with the same identity", async ({
	page,
	baseURL,
}) => {
	const state = await happyWanSandbox(page);
	const analytics = await portraitObservations(page);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(FRONT_ROW_PATH);
	const original = page.getByRole("radio", { name: "Keep my outfit" });
	const sound = page.getByRole("switch", { name: "Original room sound" });
	await expect(page.getByRole("radio", { name: "Show styling" })).toBeChecked();
	await expect(sound).not.toBeChecked();
	await page.getByRole("button", { name: "Enlarge original photo" }).click();
	await expect(page.locator("figure > div > img")).toHaveAttribute("src", /couture-photo.webp$/);
	await page.getByRole("button", { name: "Show storyboard frame" }).click();
	await expect(page.locator("figure > div > img")).toHaveAttribute("src", /couture-seat.webp$/);
	await original.check();
	await sound.click();
	await page.getByRole("button", { name: /2–5s.*Push in/ }).click();
	await page.getByRole("button", { name: "Play storyboard" }).click();
	await page.getByRole("button", { name: "Pause storyboard" }).click();
	await expect(page.getByRole("button", { name: /2–5s.*Push in/ })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	expect(analytics).toEqual([]);
	const choice = page.waitForEvent("filechooser");
	await page
		.locator("#video-editor")
		.getByRole("button", { name: /Upload a portrait/ })
		.click();
	await (await choice).setFiles(image);
	const photo = page.getByRole("img", { name: "Your selected portrait" });
	await expect(photo).toBeVisible();
	await capture(page, "fashion-selected");
	expect(state.uploads).toBe(0);
	await signIn(page).click();
	await page.waitForURL((url) => url.pathname === "/login", { waitUntil: "domcontentloaded" });
	const returning = new URL(new URL(page.url()).searchParams.get("redirectTo")!, baseURL);
	expect(returning.pathname).toBe(FRONT_ROW_PATH);
	expect(returning.search).toBe("?videoResume=1");
	state.signedIn = true;
	await addSessionCookieHint(page);
	await page.goto(returning.href);
	await expect(photo).toBeVisible({ timeout: 30000 });
	await expect(original).toBeChecked();
	await expect(sound).toBeChecked();
	await expect(page).toHaveURL((url) => !url.searchParams.has("videoResume"));
	expect(state.uploads).toBe(0);
	await page.getByRole("button", { name: "Use this photo" }).click();
	await expect(videoAction(page)).toHaveText("Generate video", { timeout: 15000 });
	await expect(videoAction(page)).toBeEnabled();
	expect(state.uploads).toBe(1);
	await videoAction(page).click();
	const review = page.locator("dialog[open]");
	await expect(review).toContainText("9:16");
	await expect(review).toContainText("720p");
	await capture(page, "fashion-confirm");
	expect(state.received).toHaveLength(0);
	await page.keyboard.press("Escape");
	await expect(review).toHaveCount(0);
	await videoAction(page).click();
	state.loseResponse = true;
	await review.getByRole("button", { name: /credits/i }).click();
	await expect.poll(() => state.received.length).toBe(1);
	expect(state.received[0]).toMatchObject({
		request: {
			productKey: "video-happywan",
			frontRow: "original-v1",
			aspectRatio: "9:16",
			mode: "image-to-video",
			duration: 8,
			resolution: "720p",
			sound: true,
			inputAssetId: "sealed-frame",
			prompt: expect.stringContaining("Keep the outfit"),
		},
		idempotencyKey: expect.any(String),
	});
	await expect(original).toBeDisabled();
	await page.reload();
	await expect(original).toBeDisabled();
	await expect(videoAction(page)).toBeEnabled();
	await videoAction(page).click();
	await expect(page).toHaveURL(/videoJob=happywan-accepted/);
	expect(state.received).toEqual([state.received[0], state.received[0]]);
	expect(analytics).toEqual([
		FRONT_ROW_PATH + " front-row upload_clicked",
		FRONT_ROW_PATH + " front-row photo_selected",
		FRONT_ROW_PATH + " front-row sign_in_clicked",
		FRONT_ROW_PATH + " quote",
		FRONT_ROW_PATH + " quote",
		FRONT_ROW_PATH + " confirm",
	]);
	expect(state.uploads).toBe(1);
	await expect(photo).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Add photo to generate" })).toBeVisible();
	await capture(page, "fashion-accepted");
	expect(state.errors).toEqual([]);
});

for (const cat of [false, true]) {
	test(
		(cat ? "Hungry cat " : "") +
			"the ready clip requires separate authorizations for playback and download",
		async ({ page }) => {
			const state = await happyWanSandbox(page, true, cat ? "hungry-cat" : "happywan");
			const jobId = cat ? "hungry-cat-accepted" : "front-row-accepted";
			const calls: unknown[] = [];
			const url = "/api/video-v1/jobs/" + jobId + "/content";
			const fixture = "/videos/happywan/red-canyon.mp4";
			const fixturePath = path.resolve(__dirname, "../public" + fixture);
			await page.route("**/api/rpc/videoV1/jobs/get**", (route) =>
				route.fulfill({
					json: {
						json: {
							jobId,
							stage: "READY",
							credits: cat ? "181" : "120",
							creditState: "SETTLED",
							canPlay: true,
							failureCode: null,
							updatedAt: new Date().toISOString(),
						},
					},
				}),
			);
			await page.route("**/api/rpc/videoV1/jobs/playback**", (route) => {
				const body = route.request().postDataJSON().json;
				calls.push(body);
				// Chromium handles anchors with download outside Playwright interception.
				// Use a local MP4 as the separate download response, never a real job.
				return route.fulfill({
					json: {
						json: {
							url: body.download ? fixture : url + "?ticket=inline",
							expiresAt: new Date(Date.now() + 60000).toISOString(),
						},
					},
				});
			});
			await page.route("**" + url + "?ticket=inline", (route) =>
				route.fulfill({
					path: fixturePath,
					contentType: "video/mp4",
				}),
			);
			await page.goto((cat ? HUNGRY_CAT_PATH : FRONT_ROW_PATH) + "?videoJob=" + jobId);
			const result = page.locator('[data-test="video-job"]');
			await expect(result.locator("video")).toHaveAttribute("src", url + "?ticket=inline", {
				timeout: 30000,
			});
			await expect
				.poll(() =>
					result.locator("video").evaluate((node) => (node as HTMLVideoElement).readyState),
				)
				.toBeGreaterThanOrEqual(1);
			const storyboard = page.getByRole("figure", {
				name: cat ? "Breakfast storyboard" : "Front row storyboard",
			});
			const back = page.getByRole("button", { name: "Back to my video" });
			await page.getByRole("button", { name: "View storyboard" }).click();
			await expect(storyboard).toBeVisible();
			await expect(result).toBeHidden();
			await back.click();
			await expect(result).toBeVisible();
			if (!cat) {
				await page.getByRole("button", { name: /Keep my outfit.*ivory jacket/ }).click();
				await expect(storyboard.locator("div > img").last()).toHaveAttribute(
					"src",
					/original-seat.webp$/,
				);
				await back.click();
				await expect(result).toBeVisible();
			}
			await expect(page).toHaveURL((url) => url.searchParams.get("videoJob") === jobId);
			const downloaded = page.waitForEvent("download");
			await result.getByRole("button", { name: /download/i }).click();
			const file = await downloaded;
			expect(file.suggestedFilename()).toBe("ezimage-video-" + jobId + ".mp4");
			expect(await file.failure()).toBeNull();
			expect((await readFile(await file.path())).equals(await readFile(fixturePath))).toBe(true);
			expect(calls).toEqual([{ jobId }, { jobId, download: true }]);
			expect(state.uploads).toBe(0);
			expect(state.received).toEqual([]);
			expect(state.errors).toEqual([]);
		},
	);
}

test("an expired sign-in photo is removed without uploading or generating", async ({
	page,
	baseURL,
}) => {
	const state = await happyWanSandbox(page);
	await page.goto(FRONT_ROW_PATH);
	await expect(videoFile(page)).toBeEnabled({ timeout: 30000 });
	await videoFile(page).setInputFiles(image);
	await expect(page.getByRole("img", { name: "Your selected portrait" })).toBeVisible();
	await signIn(page).click();
	await page.waitForURL((url) => url.pathname === "/login", { waitUntil: "domcontentloaded" });
	const returning = new URL(new URL(page.url()).searchParams.get("redirectTo")!, baseURL);
	await page.clock.setFixedTime(new Date(Date.now() + 16 * 60_000));
	state.signedIn = true;
	await addSessionCookieHint(page);
	await page.goto(returning.href);
	await expect(page).toHaveURL((url) => !url.searchParams.has("videoResume"));
	await expect(page.getByRole("img", { name: "Your selected portrait" })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Add photo to generate" })).toBeEnabled();
	expect(
		await page.evaluate(
			async () =>
				new Promise<number>((resolve, reject) => {
					const open = indexedDB.open("ezimage-front-row-sign-in", 1);
					open.onsuccess = () => {
						const request = open.result.transaction("photos").objectStore("photos").count();
						request.onsuccess = () => {
							open.result.close();
							resolve(request.result);
						};
						request.onerror = () => reject(request.error);
					};
					open.onerror = () => reject(open.error);
				}),
		),
	).toBe(0);
	expect(state.uploads).toBe(0);
	expect(state.received).toEqual([]);
	expect(state.errors).toEqual([]);
});

test("no silent fallback to text after a bad or removed portrait, or to a shorter clip on low balance", async ({
	page,
}) => {
	const state = await happyWanSandbox(page, true);
	state.balance = "1";
	await page.goto(FRONT_ROW_PATH);
	await expect(videoFile(page)).toBeEnabled({ timeout: 30000 });
	await videoFile(page).setInputFiles({
		name: "not-an-image.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("invalid"),
	});
	await expect(page.locator("#video-editor [role=alert]")).toBeVisible();
	expect(state.uploads).toBe(0);
	await videoFile(page).setInputFiles(image);
	await expect(page.locator('[data-test="front-row-shortfall"]')).toBeVisible();
	await expect(page.locator('[data-test="front-row-shortfall"] button')).toHaveCount(1);
	await page.getByRole("button", { name: "Remove photo" }).click();
	await expect(videoAction(page)).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Add photo to generate" })).toBeEnabled();
	expect(state.received).toEqual([]);
	expect(state.errors).toEqual([]);
});
