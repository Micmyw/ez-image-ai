import path from "node:path";
import { gzipSync } from "node:zlib";

import { expect, type Locator, type Page, test } from "@playwright/test";
import {
	GUEST_CAPABILITY_CATALOG_PRESENTATION,
	GUEST_CAPABILITY_PRESENTATION_HEADER,
	GUEST_TRIAL_ALLOWANCE_HEADER,
} from "@repo/config/guest-trial";

import { expectNoAdvertising, watchAdFreeBrowsing } from "./helpers/ad-free-browsing";

const ONE_PIXEL_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

// These tests exercise the editor. Dismiss the independently tested preview through
// its real control when it opens, including after a full-page navigation.
async function dismissHomepagePreview(page: Page) {
	const preview = page.locator('[data-test="homepage-showcase"]');
	await page.addLocatorHandler(preview, async () => {
		await preview.locator("button[data-showcase-close]").click();
	});
}

test.beforeEach(async ({ page }, testInfo) => {
	if (
		!testInfo.title.startsWith("homepage previews") &&
		!testInfo.title.startsWith("the landing tool stays usable")
	)
		await dismissHomepagePreview(page);
});

test("homepage previews open automatically, reopen on demand and return after refresh", async ({
	page,
}) => {
	await page.goto("/");
	const preview = page.locator('[data-test="homepage-showcase"]');
	await expect(preview).toBeVisible();
	await preview.getByRole("button", { name: "Close previews", exact: true }).click();
	await expect(preview).toBeHidden();
	await page.locator("button.homepage-showcase-trigger").click();
	await expect(preview).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(preview).toBeHidden();
	await expect(page.locator("button.homepage-showcase-trigger")).toBeFocused();
	await page.reload();
	await expect(preview).toBeVisible();
});

for (const width of [1440, 390, 320]) {
	test(`homepage quick starts keep photos and apply ideas at ${width}px`, async ({
		baseURL,
		page,
	}, testInfo) => {
		test.setTimeout(60_000);
		await page.route("**/api/analytics/traffic", (route) => route.fulfill({ status: 204 }));
		await page.setViewportSize({ width, height: 1000 });
		await page
			.context()
			.addCookies([{ name: "consent", value: "false", url: new URL("/", baseURL).href }]);
		await page.goto("/#quick-start");
		await page.addStyleTag({ content: "nextjs-portal { visibility: hidden; }" });
		const ideas = page.locator("#quick-start");
		await ideas.scrollIntoViewIfNeeded();
		await expect(ideas.locator("[data-quick-start]")).toHaveCount(3);
		await expect(ideas.locator('[data-quick-start="sheru-bhai"]')).toHaveCount(0);
		await expect(ideas.locator("video")).toHaveCount(0);
		await expect
			.poll(() =>
				ideas
					.locator(".quick-start-card img")
					.evaluateAll((images) =>
						images.every(
							(image) =>
								image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0,
						),
					),
			)
			.toBe(true);
		expect(await ideas.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
			true,
		);
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
		).toBe(true);
		await page.screenshot({
			path: testInfo.outputPath(`home-${width}.png`),
		});
		await ideas.screenshot({
			path: testInfo.outputPath(`quick-starts-${width}.png`),
		});
		await page.locator("#landing-source-image").setInputFiles(pngFile("my-old-photo.png"));
		await ideas.getByRole("link", { name: /restore my photo/i }).click();
		const prompt = page.getByRole("textbox", { name: "Edit instruction", exact: true });
		await expect(prompt).toHaveValue(/^Restore this old photograph/);
		await expect(prompt).toBeFocused();
		await expect(page.getByRole("img", { name: /preview of my-old-photo/i })).toBeVisible();
		await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText("GPT Image 2");
		await expect(ideas.locator('[data-quick-start="gta-6-wallpaper"]')).toHaveAttribute(
			"href",
			"/gta-6-wallpaper#scene=sports-car&format=phone&mode=photo",
		);
		await expect(ideas.locator('[data-quick-start="birthday-card"]')).toHaveCount(0);
		await expect(page.getByRole("img", { name: /preview of my-old-photo/i })).toBeVisible();
		await expect(page).toHaveURL((url) => url.pathname === "/" && !url.search);
		await expect(ideas.locator('[data-quick-start="kung-fu-cat"]')).toHaveCount(0);
		await expect(
			page
				.locator('section[aria-labelledby="video-template-heading"] a')
				.filter({ hasText: "Kung Fu Cat" }),
		).toHaveAttribute("href", "/video-templates/kung-fu-cat");
		await expect(ideas.locator('[data-quick-start="christmas"]')).toHaveAttribute(
			"href",
			"/christmas-wallpaper",
		);
	});
}

test("homepage quick starts open translated presets directly in Create", async ({ page }) => {
	await page.route("**/api/analytics/traffic", (route) => route.fulfill({ status: 204 }));
	await page.setViewportSize({ width: 390, height: 1000 });
	await page.goto("/create?example=birthday-card&lang=de");
	const prompt = page.locator('[data-test="landing-prompt-panel"] textarea');
	await expect(prompt).toHaveValue(/^Gestalte eine fröhliche Geburtstagsfotokarte/);
	await expect(page.locator("#quick-start")).toHaveCount(0);
	await page.goto("/?lang=de");
	await page.addStyleTag({ content: "nextjs-portal { visibility: hidden; }" });
	await expect(page.locator("#quick-start")).toContainText("Weitere Fotoideen");
	await expect(page.locator('[data-quick-start="restore-photo"]')).toHaveAttribute(
		"href",
		"/create?lang=de&example=restore-photo",
	);
	await page.locator("#quick-start").scrollIntoViewIfNeeded();
	expect(
		await page
			.locator("#quick-start h3")
			.evaluateAll((titles) => titles.every((title) => title.scrollWidth <= title.clientWidth)),
	).toBe(true);
	await page.locator("#quick-start").screenshot({
		path: path.resolve("../../output/playwright/homepage-quick-starts", "cards-de-390.png"),
	});
});

test("homepage quick starts return from video mode without losing the image upload", async ({
	page,
}) => {
	test.setTimeout(60_000);
	await page.route("**/api/analytics/traffic", (route) => route.fulfill({ status: 204 }));
	await page.goto("/");
	await page.locator("#landing-source-image").setInputFiles(pngFile("keep-my-photo.png"));
	await page.locator('[data-generator-panel="image"] [data-generator-mode="video"]').click();
	await expect(page.locator('[data-generator-panel="video"]')).toBeVisible();
	await expect(page).toHaveURL(/mode=video/);
	const card = page.locator('[data-quick-start="restore-photo"]');
	await card.focus();
	await page.keyboard.press("Enter");
	await expect(page.locator('[data-generator-panel="image"]')).toBeVisible();
	await expect(page.getByRole("textbox", { name: "Edit instruction", exact: true })).toHaveValue(
		/^Restore this old photograph/,
	);
	await expect(page.getByRole("textbox", { name: "Edit instruction", exact: true })).toBeFocused();
	await expect(page.getByRole("img", { name: /preview of keep-my-photo/i })).toBeVisible();
	await expect(page).toHaveURL(/\/$/);
});

const capability = {
	version: "landing-e2e-v2",
	enabled: true,
	reason: null,
	upload: {
		mimeTypes: ["image/jpeg", "image/png", "image/webp"],
		maximumBytes: 10 * 1024 * 1024,
	},
	products: [
		{
			key: "image-nano-banana-2-lite",
			label: "Nano Banana 2 Lite",
			description: "Fast private 1K image editing",
			credits: "5",
			accessHint: "guest-trial",
			aspectRatios: ["auto", "1:1", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16", "21:9"],
			skuMatrix: {
				defaultSkuKey: "nano-banana-2-lite-1k",
				dimensions: [
					{ key: "resolution", label: "Resolution", options: [{ key: "1k", label: "1K" }] },
				],
				cells: [
					{
						skuKey: "nano-banana-2-lite-1k",
						label: "1K",
						parameterValues: { resolution: "1k" },
						credits: 5,
						aspectRatios: ["auto", "1:1", "4:3", "3:4", "3:2", "2:3", "16:9", "9:16", "21:9"],
						controls: [],
					},
				],
			},
		},
		{
			key: "image-gpt-image-2",
			label: "GPT Image 2",
			description: "Detailed private image editing with 1K, 2K, and 4K options",
			credits: "5",
			accessHint: "guest-trial",
			aspectRatios: [
				"auto",
				"1:1",
				"3:2",
				"2:3",
				"4:3",
				"3:4",
				"5:4",
				"4:5",
				"16:9",
				"9:16",
				"2:1",
				"1:2",
				"3:1",
				"1:3",
				"21:9",
				"9:21",
			],
			skuMatrix: {
				defaultSkuKey: "gpt-image-2-1k",
				dimensions: [
					{
						key: "resolution",
						label: "Resolution",
						options: [
							{ key: "1k", label: "1K" },
							{ key: "2k", label: "2K" },
							{ key: "4k", label: "4K" },
						],
					},
				],
				cells: [
					{
						skuKey: "gpt-image-2-1k",
						label: "1K",
						parameterValues: { resolution: "1k" },
						credits: 5,
						aspectRatios: [
							"auto",
							"1:1",
							"3:2",
							"2:3",
							"4:3",
							"3:4",
							"5:4",
							"4:5",
							"16:9",
							"9:16",
							"2:1",
							"1:2",
							"3:1",
							"1:3",
							"21:9",
							"9:21",
						],
						controls: [
							{
								key: "background",
								label: "Background",
								defaultValue: "opaque",
								options: [
									{ key: "auto", label: "Automatic" },
									{ key: "opaque", label: "Opaque" },
									{ key: "transparent", label: "Transparent" },
								],
							},
						],
					},
					{
						skuKey: "gpt-image-2-2k",
						label: "2K",
						parameterValues: { resolution: "2k" },
						credits: 11,
						aspectRatios: ["1:1", "3:2", "2:3", "4:3", "3:4", "16:9", "9:16", "2:1", "1:2", "21:9"],
						controls: [],
					},
					{
						skuKey: "gpt-image-2-4k",
						label: "4K",
						parameterValues: { resolution: "4k" },
						credits: 17,
						aspectRatios: [
							"3:2",
							"2:3",
							"4:3",
							"3:4",
							"4:5",
							"5:4",
							"16:9",
							"9:16",
							"2:1",
							"1:2",
							"21:9",
						],
						controls: [],
					},
				],
			},
		},
		{
			key: "image-seedream-5-pro",
			label: "Seedream 5 Pro",
			description: "Private image editing with Basic and High options",
			credits: "8",
			accessHint: "paid-account",
			aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "2:3", "3:2", "21:9"],
			skuMatrix: {
				defaultSkuKey: "seedream-5-pro-basic-1k",
				dimensions: [
					{
						key: "resolution",
						label: "Resolution",
						options: [
							{ key: "1k", label: "1K" },
							{ key: "2k", label: "2K" },
						],
					},
					{
						key: "quality",
						label: "Quality",
						options: [
							{ key: "basic", label: "Basic" },
							{ key: "high", label: "High" },
						],
					},
				],
				cells: [
					{
						skuKey: "seedream-5-pro-basic-1k",
						label: "1K · Basic",
						parameterValues: { resolution: "1k", quality: "basic" },
						credits: 8,
						aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "2:3", "3:2", "21:9"],
						controls: [
							{
								key: "outputFormat",
								label: "Output format",
								defaultValue: "png",
								options: [
									{ key: "png", label: "PNG" },
									{ key: "jpeg", label: "JPEG" },
								],
							},
						],
					},
					{
						skuKey: "seedream-5-pro-high-2k",
						label: "2K · High",
						parameterValues: { resolution: "2k", quality: "high" },
						credits: 15,
						aspectRatios: ["1:1", "4:3", "3:4", "16:9", "9:16", "2:3", "3:2", "21:9"],
						controls: [
							{
								key: "outputFormat",
								label: "Output format",
								defaultValue: "png",
								options: [
									{ key: "png", label: "PNG" },
									{ key: "jpeg", label: "JPEG" },
								],
							},
						],
					},
				],
			},
		},
	],
	queueEstimate: { kind: "capacity" },
} as const;

test.beforeEach(async ({ page }) => {
	await page.route("**/api/rpc/media/getPublicCatalog**", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({
				json: {
					catalogVersion: "2026-09-14.1",
					pricingVersion: "2026-09-13.2",
					products: capability.products.map((product) => ({
						...product,
						inputKinds: ["text-to-image", "image-to-image"],
					})),
				},
			}),
		}),
	);
	await page.route("**/api/media/guest-capability", async (route) => {
		await route.fulfill({
			contentType: "application/json",
			body: JSON.stringify(capability),
		});
	});
});

for (const width of [1440, 390]) {
	test(`tool navigation opens dedicated model pages with fresh input at ${width}px`, async ({
		page,
	}) => {
		// This journey compiles several routes on a fresh local Next.js dev server.
		test.setTimeout(90_000);
		await page.setViewportSize({ width, height: 1000 });
		await page.route("**/api/rpc/media/getPublicCatalog**", (route) =>
			route.fulfill({
				contentType: "application/json",
				body: JSON.stringify({
					json: {
						catalogVersion: "2026-09-07.2",
						pricingVersion: "2026-09-13.1",
						products: capability.products.map((product) => ({
							...product,
							inputKinds: ["text-to-image", "image-to-image"],
						})),
					},
				}),
			}),
		);
		await page.goto("/");
		await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText("GPT Image 2");
		await expect(page.locator(".studio-sidebar")).toHaveCount(0);
		const menu =
			width <= 1200
				? page.locator('[data-test="header-navigation-drawer"]')
				: page.locator(".studio-navigation-popover");
		if (width <= 1200) {
			await page.locator('[data-test="header-navigation-trigger"]').click();
			await menu.locator("summary").filter({ hasText: "AI Models" }).click();
		} else {
			await page.locator('[data-test="studio-models-menu"]').click();
		}
		await menu.locator('a[href="/models/gpt-image-2"]').click();
		await expect(page).toHaveURL(/\/models\/gpt-image-2$/, { timeout: 30_000 });
		await page.goto("/create?model=image-gpt-image-2");
		await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText("GPT Image 2");
		await expect(page.locator('a[href^="/settings"]')).toHaveCount(0);
		await expect(page.locator('a[href="/history"]')).toHaveCount(0);
		await page
			.locator("#landing-edit-prompt")
			.fill("Keep this prompt and source while changing models.");
		await page.locator("#landing-source-image").setInputFiles({
			name: "navigation-source.png",
			mimeType: "image/png",
			buffer: Buffer.from(ONE_PIXEL_PNG, "base64"),
		});
		const sourcePreview = page.getByRole("img", { name: /preview of navigation-source\.png/i });
		await expect(sourcePreview).toBeVisible();
		const workspaceNavigation =
			width <= 1200
				? page.locator('[data-test="header-navigation-drawer"]')
				: page.locator(".studio-sidebar");
		if (width <= 1200) {
			await page.locator('[data-test="header-navigation-trigger"]').click();
			await workspaceNavigation.locator("summary").filter({ hasText: "AI Models" }).click();
		}
		await expect(workspaceNavigation).toBeVisible();
		await workspaceNavigation.locator('a[href="/models/nano-banana-2-lite"]').click();
		await expect(page).toHaveURL(/\/models\/nano-banana-2-lite$/, { timeout: 30_000 });
		await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText(
			"Nano Banana 2 Lite",
		);
		await expect(page.locator("#landing-edit-prompt")).toHaveValue("");
		await expect(sourcePreview).toHaveCount(0);
		if (width <= 1200) await expect(workspaceNavigation).toBeHidden();
		await page.reload();
		await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText(
			"Nano Banana 2 Lite",
		);
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
		).toBe(true);
		await page.goto("/create?model=unknown-model");
		await expect(
			page.getByText("The requested model is unavailable. Choose an available model to continue."),
		).toBeVisible();
		const settings = await page.request.get("/settings/general", { maxRedirects: 0 });
		expect(settings.status()).toBe(307);
		expect(settings.headers().location).toContain("/login");
	});
}

for (const width of [1440, 390]) {
	test(`canonical workspace links clear input after an in-editor model change at ${width}px`, async ({
		page,
	}) => {
		await page.setViewportSize({ width, height: 1000 });
		await page.goto("/models/nano-banana-2-lite");
		await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText(
			"Nano Banana 2 Lite",
		);
		await page.locator("#landing-edit-prompt").fill("STALE_SENTINEL");
		await page.locator("#landing-source-image").setInputFiles({
			name: "same-route-source.png",
			mimeType: "image/png",
			buffer: Buffer.from(ONE_PIXEL_PNG, "base64"),
		});
		const sourcePreview = page.getByRole("img", { name: /preview of same-route-source\.png/i });
		await expect(sourcePreview).toBeVisible();
		await selectModel(page, "GPT Image", "image-gpt-image-2");
		await expect(page).toHaveURL(/\/models\/nano-banana-2-lite\?model=image-gpt-image-2$/);
		await expect(page.locator("#landing-edit-prompt")).toHaveValue("STALE_SENTINEL");
		await expect(sourcePreview).toBeVisible();
		await page.evaluate(() => {
			(window as typeof window & { __workspaceMarker?: string }).__workspaceMarker = "preserved";
		});

		const navigation =
			width <= 1200
				? page.locator('[data-test="header-navigation-drawer"]')
				: page.locator(".studio-navigation-popover");
		if (width <= 1200) {
			await page.locator('[data-test="header-navigation-trigger"]').click();
			await navigation.locator("summary").filter({ hasText: "AI Models" }).click();
		} else {
			await page.locator('[data-test="studio-models-menu"]').click();
		}
		await navigation.locator('a[href="/models/nano-banana-2-lite"]').click();
		await expect(page).toHaveURL(/\/models\/nano-banana-2-lite$/);
		await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText(
			"Nano Banana 2 Lite",
		);
		await expect(page.locator("#landing-edit-prompt")).toHaveValue("");
		await expect(sourcePreview).toHaveCount(0);
		expect(
			await page.evaluate(
				() => (window as typeof window & { __workspaceMarker?: string }).__workspaceMarker,
			),
		).toBe("preserved");

		await page.goto("/create?model=image-gpt-image-2");
		await page.locator("#landing-edit-prompt").fill("ANOTHER_STALE_SENTINEL");
		if (width <= 1200) {
			await page.locator('[data-test="header-navigation-trigger"]').click();
			await page.locator('.studio-drawer-create[href="/create"]').click();
		} else {
			await page.locator('.studio-sidebar-header a[href="/create"]').click();
		}
		await expect(page).toHaveURL(/\/create$/);
		await expect(page.locator("#landing-edit-prompt")).toHaveValue("");
	});
}

test("keeps the sidebar header and account fixed while its navigation scrolls", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 520 });
	await page.goto("/create");
	await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText("GPT Image 2");
	const navigation = page.locator(".studio-navigation");
	const header = page.locator(".studio-sidebar-header");
	const account = page.locator(".studio-account");
	await expect(header).toBeVisible();
	await expect(account).toBeVisible();
	const before = {
		header: await header.boundingBox(),
		account: await account.boundingBox(),
	};
	expect(await navigation.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(
		true,
	);
	await navigation.evaluate((element) => {
		element.scrollTop = element.scrollHeight;
	});
	await expect.poll(() => navigation.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
	const after = {
		header: await header.boundingBox(),
		account: await account.boundingBox(),
	};
	expect(after.header?.y).toBeCloseTo(before.header?.y ?? 0, 1);
	expect(after.account?.y).toBeCloseTo(before.account?.y ?? 0, 1);
});

test("account controls load when the browser receives a signed-in session", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.route("**/api/auth/get-session**", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({
				user: {
					id: "mobile-ui-owner",
					name: "Mobile UI test",
					email: "mobile-ui@example.test",
					emailVerified: true,
					isAnonymous: false,
				},
				session: { id: "mobile-ui-session", userId: "mobile-ui-owner" },
			}),
		}),
	);
	await page.route("**/api/rpc/notifications/unreadCount**", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({ json: { count: 0 } }),
		}),
	);
	await page.goto("/");
	// The signed-in header replaces the initial guest header when the session loads.
	await expect(page.locator(".studio-header-user-controls")).toBeAttached();
	await page.locator('[data-test="header-navigation-trigger"]').click();
	const userMenu = page
		.locator('[data-test="header-navigation-drawer"]')
		.getByRole("button", { name: "User menu", exact: true });
	await userMenu.click();
	await expect(page.getByRole("menu")).toContainText("mobile-ui@example.test");
	await expect(page.getByRole("menuitem", { name: "Account settings", exact: true })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(userMenu).toBeFocused();
});

test("account controls preserve logout and account switching across document reloads in two tabs", async ({
	page,
	context,
}) => {
	test.setTimeout(60_000);
	let userId: string | null = "first-owner";
	const peer = await context.newPage();
	await dismissHomepagePreview(peer);
	for (const tab of [page, peer]) {
		await tab.setViewportSize({ width: 1440, height: 900 });
		await tab.route("**/api/auth/get-session**", (route) =>
			route.fulfill({
				json: userId
					? {
							user: {
								id: userId,
								name: userId,
								email: `${userId}@example.test`,
								emailVerified: true,
								isAnonymous: false,
							},
							session: { id: `session-${userId}`, userId },
						}
					: null,
			}),
		);
		await tab.route("**/api/auth/organization/list**", (route) => route.fulfill({ json: [] }));
		await tab.route("**/api/rpc/**", (route) =>
			route.fulfill({
				json: {
					json: {
						products: [],
						items: [],
						count: 0,
						nextCursor: null,
						available: false,
						models: [],
						spendableCredits: "0",
						reservedCredits: "0",
					},
				},
			}),
		);
		await tab.route("**/api/auth/sign-out**", (route) => {
			userId = null;
			return route.fulfill({ json: { success: true } });
		});
		// A direct editor entry suppresses the independently tested automatic preview.
		await tab.goto("/?mode=image", { waitUntil: "domcontentloaded" });
		await tab
			.locator(".studio-header-user-controls")
			.getByRole("button", { name: "User menu", exact: true })
			.click();
		await expect(tab.getByRole("menu")).toContainText("first-owner@example.test");
		await tab.keyboard.press("Escape");
	}
	await page
		.locator(".studio-header-user-controls")
		.getByRole("button", { name: "User menu", exact: true })
		.click();
	await page.getByRole("menuitem", { name: "Logout", exact: true }).click();
	await page.waitForURL(/\/login$/, { waitUntil: "domcontentloaded" });
	await expect(page.locator(".studio-header-user-controls")).toHaveCount(0);
	await peer.reload({ waitUntil: "domcontentloaded" });
	await expect(peer.locator(".studio-header-user-controls")).toHaveCount(0);
	userId = "second-owner";
	for (const tab of [page, peer]) {
		// Logout deliberately navigates the first document to /login; reopen the public header.
		await tab.goto("/?mode=image", { waitUntil: "domcontentloaded" });
		await tab
			.locator(".studio-header-user-controls")
			.getByRole("button", { name: "User menu", exact: true })
			.click();
		await expect(tab.getByRole("menu")).toContainText("second-owner@example.test");
		await expect(tab.getByRole("menu")).not.toContainText("first-owner@example.test");
		await tab.keyboard.press("Escape");
	}
	await peer.close();
});

for (const [key, label] of [
	["Enter", "English"],
	["Space", "English"],
	["ArrowDown", "English"],
	["ArrowUp", "Français"],
] as const) {
	test(`the language menu supports a first keyboard open with ${key}`, async ({ page }) => {
		// Use a direct editor entry to test the menu independently of the automatic homepage preview.
		await page.goto("/?mode=image");
		await expect(stage(page, "ready")).toBeVisible();
		const trigger = page.getByRole("button", { name: "Language", exact: true });
		await expect(trigger).toBeVisible();
		await trigger.focus();
		await expect(trigger).toBeFocused();
		await page.keyboard.press(key);
		await expect(page.getByRole("menuitemradio", { name: label, exact: true })).toBeFocused();
		await page.keyboard.press("Escape");
		await expect(page.getByRole("menu")).toBeHidden();
		await expect(trigger).toBeFocused();
		await trigger.click();
		await expect(page.getByRole("menuitemradio", { name: "English", exact: true })).toBeVisible();
	});
}

test("the language menu cancels a pending open without reopening after its chunk arrives", async ({
	page,
}) => {
	test.skip(process.env.E2E_USE_PRODUCTION_BUILD !== "true", "Requires production chunks");
	await page.goto("/");
	await expect(stage(page, "ready")).toBeVisible();
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	const requested = new Set<string>();
	const finished = new Set<string>();
	page.on("requestfinished", (request) => {
		if (requested.has(request.url())) finished.add(request.url());
	});
	await page.route("**/_next/static/chunks/**", async (route) => {
		requested.add(route.request().url());
		await held;
		await route.continue();
	});
	const trigger = page.getByRole("button", { name: "Language", exact: true });
	try {
		await trigger.click();
		await expect.poll(() => requested.size).toBeGreaterThan(0);
		await expect(trigger).toHaveAttribute("aria-busy", "true");
		await trigger.press("Escape");
		await expect(trigger).toHaveAttribute("aria-busy", "false");
	} finally {
		release();
	}
	await page.unrouteAll({ behavior: "wait" });
	await expect.poll(() => finished.size).toBe(requested.size);
	await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
	await expect(page.getByRole("menu")).toBeHidden();
	await expect(trigger).toBeFocused();
	await trigger.click();
	await expect(page.getByRole("menuitemradio", { name: "English", exact: true })).toBeVisible();
});

test("the language menu retries a failed chunk on the next open", async ({ page }) => {
	test.skip(process.env.E2E_USE_PRODUCTION_BUILD !== "true", "Requires production chunks");
	await page.goto("/");
	await expect(stage(page, "ready")).toBeVisible();
	let rejected = 0;
	await page.route("**/_next/static/chunks/**", async (route) => {
		rejected++;
		await route.abort("failed");
	});
	const trigger = page.getByRole("button", { name: "Language", exact: true });
	await trigger.click();
	await expect.poll(() => rejected).toBeGreaterThan(0);
	await expect(trigger).toHaveAttribute("aria-busy", "false");
	await expect(page.getByRole("menu")).toBeHidden();
	await page.unrouteAll({ behavior: "wait" });
	await trigger.click();
	await expect(page.getByRole("menuitemradio", { name: "English", exact: true })).toBeVisible();
});

test("the production homepage excludes account tools, charts, and documentation styles", async ({
	page,
	request,
}, testInfo) => {
	test.skip(process.env.E2E_USE_PRODUCTION_BUILD !== "true", "Requires production bundles");
	const cspViolations: string[] = [];
	await page.exposeFunction("recordCspViolation", (directive: string) => {
		cspViolations.push(directive);
	});
	await page.addInitScript(() => {
		document.addEventListener("securitypolicyviolation", (event) => {
			void (
				window as unknown as { recordCspViolation: (value: string) => Promise<void> }
			).recordCspViolation(`${event.violatedDirective}: ${event.blockedURI}`);
		});
	});
	await page.setViewportSize({ width: 1350, height: 940 });
	const response = await page.goto("/");
	await expect(stage(page, "ready")).toBeVisible();
	expect(cspViolations, "Client validation must work without attempting unsafe-eval").toEqual([]);
	const resources = await page.evaluate(() => {
		const scripts = new Set([...document.scripts].map((script) => script.src));
		// Hydration can remove script tags after loading; keep those network resources too.
		for (const entry of performance.getEntriesByType("resource")) {
			const url = new URL(entry.name);
			if (url.origin === location.origin && url.pathname.endsWith(".js")) scripts.add(url.href);
		}
		return {
			scripts: [...scripts].filter((src) => src.startsWith(location.origin)),
			styles: [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')].map(
				(link) => link.href,
			),
			inlineStyles: [...document.querySelectorAll("style[data-href]")].map(
				(style) => style.textContent ?? "",
			),
		};
	});
	const readResources = (urls: string[]) =>
		Promise.all(
			urls.map(async (url) => {
				const response = await request.get(url);
				expect(response.ok(), url).toBe(true);
				return response.text();
			}),
		);
	const scripts = await readResources(resources.scripts);
	const externalStyles = await readResources(resources.styles);
	const styles = [...externalStyles, ...resources.inlineStyles];
	const html = (await response?.text()) ?? "";
	const initialScriptUrls = new Set(
		[...html.matchAll(/<script[^>]* src="([^"]+)"/g)].map(
			(match) => new URL(match[1]!, response!.url()).href,
		),
	);
	for (const marker of [
		"/two-factor/verify-totp",
		"ezpic.editor-upgrade.v1",
		"/api/media/guest-drafts/upload-intents",
		"/api/media/guest-drafts/upload-completions",
	]) {
		expect(
			resources.scripts.some(
				(url, index) => initialScriptUrls.has(url) && scripts[index]!.includes(marker),
			),
			`Keep deferred account and draft code out of the initial scripts (${marker})`,
		).toBe(false);
	}
	expect(
		resources.styles.length,
		"Shared styles must remain independently cacheable",
	).toBeGreaterThan(0);
	expect(resources.inlineStyles, "Do not duplicate global CSS inside HTML and RSC").toHaveLength(0);
	for (const marker of [
		"current-editor-result",
		"ezpic-auth-drafts",
		"notifications.markAllRead",
		// Analytics uses public keys; detailed video capabilities still belong to the editor.
		"OFFICIAL_MODEL_CONTRACT_UNAVAILABLE",
		"OFFICIAL_VARIANT_MAPPING_UNCONFIRMED",
		// The path itself also belongs to the shared payment-return helpers.
		"rumpelstiltskin-navigation",
		// The visible gift entry must not preload its detailed feedback form.
		"feedback-email-action",
		// Language choices load only when the visitor interacts with their trigger.
		"locale-switch-menu",
	]) {
		expect
			.soft(
				scripts.some((source) => source.includes(marker)),
				`Visitors must not download signed-in tools (${marker})`,
			)
			.toBe(false);
	}
	expect(
		scripts.some((source) => source.includes("recharts")),
		"Homepage must not load the chart library",
	).toBe(false);
	expect(
		styles.some((source) => source.includes("#nd-sidebar")),
		"Documentation CSS belongs to /docs",
	).toBe(false);
	for (const marker of [".magi-page", ".happywan-page"]) {
		expect(
			styles.some((source) => source.includes(marker)),
			"Video studio styles belong to their model page (" + marker + ")",
		).toBe(false);
	}
	expect(
		styles.some((source) => source.includes(".feedback-dialog")),
		"Feedback form styles must wait for its first open",
	).toBe(false);
	expect(response?.headers()["content-security-policy"]).toContain(
		"https://static.cloudflareinsights.com",
	);
	await expect(page.locator('link[rel="preload"][as="image"][media]')).toHaveAttribute(
		"media",
		"(min-width: 768px)",
	);
	const summary = {
		firstPartyScripts: scripts.length,
		javascriptBytes: scripts.reduce((total, source) => total + Buffer.byteLength(source), 0),
		javascriptGzipBytes: scripts.reduce((total, source) => total + gzipSync(source).length, 0),
		htmlBytes: Buffer.byteLength(html),
		htmlGzipBytes: gzipSync(html).length,
		stylesheets: resources.styles.length,
		inlineStylesheets: resources.inlineStyles.length,
		cssBytes: styles.reduce((total, source) => total + Buffer.byteLength(source), 0),
		cssGzipBytes: styles.reduce((total, source) => total + gzipSync(source).length, 0),
	};
	const initialTextGzipBytes =
		summary.javascriptGzipBytes +
		summary.htmlGzipBytes +
		externalStyles.reduce((total, source) => total + gzipSync(source).length, 0);
	console.log("Homepage production resources:", JSON.stringify(summary));
	const resourceDetails = resources.scripts.map((url, index) => ({
		url,
		gzipBytes: gzipSync(scripts[index]!).length,
		initialHtmlScript: initialScriptUrls.has(url),
		markers: {
			feedbackEntry: scripts[index]!.includes("feedback-gift-wrap"),
			feedbackForm: scripts[index]!.includes("feedback-email-action"),
			sharedDialogPopup: scripts[index]!.includes("data-[closed]:zoom-out-95"),
			nextDynamic: scripts[index]!.includes("LoadableComponent"),
		},
	}));
	console.log("Homepage production resource details:", JSON.stringify(resourceDetails));
	console.log(
		"Homepage production stylesheet details:",
		JSON.stringify(
			resources.styles.map((url, index) => ({
				url,
				gzipBytes: gzipSync(externalStyles[index]!).length,
				markers: {
					feedbackEntry: externalStyles[index]!.includes(".feedback-trigger"),
					feedbackForm: externalStyles[index]!.includes(".feedback-dialog"),
				},
			})),
		),
	);
	await testInfo.attach("homepage-resources.json", {
		body: JSON.stringify(summary, null, 2),
		contentType: "application/json",
	});
	await testInfo.attach("homepage-resource-details.json", {
		body: JSON.stringify(resourceDetails, null, 2),
		contentType: "application/json",
	});
	// Keep document size and forbidden dependency checks strict. The aggregate
	// target is advisory within a bounded margin for evolving public content.
	expect(summary.htmlGzipBytes, "Keep the initial document below 75 KiB gzip").toBeLessThan(
		75 * 1024,
	);
	// Count inline styles inside HTML only. Moving CSS into HTML must not conceal
	// a transfer regression behind a smaller number of stylesheet requests.
	const targetBytes = 550 * 1024;
	const maximumBytes = 600 * 1024;
	if (initialTextGzipBytes > targetBytes) {
		const description = `Homepage text is ${initialTextGzipBytes} gzip bytes; target ${targetBytes}, blocking limit ${maximumBytes}.`;
		testInfo.annotations.push({ type: "performance-budget", description });
		console.warn(description);
	}
	expect(
		initialTextGzipBytes,
		"Initial HTML, scripts, and external CSS exceed the blocking budget",
	).toBeLessThan(maximumBytes);
	await page.evaluate(() => document.fonts.ready.then(() => undefined));
	await page.screenshot({ path: testInfo.outputPath("homepage-desktop.png") });
	await page.setViewportSize({ width: 390, height: 844 });
	await page.screenshot({ path: testInfo.outputPath("homepage-mobile.png") });
	await page.goto("/docs/quick-start");
	await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
	await page.setViewportSize({ width: 1350, height: 940 });
	await page.screenshot({ path: testInfo.outputPath("documentation-desktop.png") });
});

test("the homepage shares one model catalog request between navigation and both editor inputs", async ({
	page,
}) => {
	let catalogRequests = 0;
	let capabilityRequests = 0;
	let allowanceRequests = 0;
	const revision = "a".repeat(64);
	const { products, ...details } = capability;
	await page.route("**/api/rpc/media/getPublicCatalog**", (route) =>
		route.fulfill({
			json: {
				json: {
					catalogVersion: "2026-09-14.1",
					pricingVersion: "2026-09-13.2",
					revision,
					products: products.map((product) => ({
						...product,
						credits: Number(product.credits),
						inputKinds: ["text-to-image", "image-to-image"],
					})),
				},
			},
		}),
	);
	await page.route("**/api/media/guest-capability", (route) => {
		const headers = route.request().headers();
		const checkingAllowance = headers[GUEST_TRIAL_ALLOWANCE_HEADER] === "1";
		if (checkingAllowance) allowanceRequests += 1;
		else capabilityRequests += 1;
		expect(headers[GUEST_CAPABILITY_PRESENTATION_HEADER]).toBe(
			GUEST_CAPABILITY_CATALOG_PRESENTATION,
		);
		return route.fulfill({
			json: {
				...details,
				reason: checkingAllowance ? "TRIAL_AVAILABLE" : null,
				catalogRevision: revision,
			},
		});
	});
	page.on("request", (request) => {
		if (request.url().includes("/api/rpc/media/getPublicCatalog")) catalogRequests += 1;
	});
	await page.goto("/");
	await expect(stage(page, "ready")).toBeVisible();
	await page.locator('[data-test="studio-models-menu"]').click();
	await expect(page.locator(".studio-navigation-popover")).toBeVisible();
	await page.keyboard.press("Escape");
	expect(allowanceRequests).toBe(0);
	await page.locator("#landing-source-image").setInputFiles(pngFile("shared-catalog.png"));
	await expect(stage(page, "ready")).toBeVisible();
	await expect(page.locator('[data-test="landing-model-trigger"]')).toBeEnabled();
	await expect(page.locator('[data-test="landing-generate"]')).toHaveAccessibleName(
		"Try one free edit",
	);
	expect(catalogRequests).toBe(1);
	expect(capabilityRequests).toBe(1);
	expect(allowanceRequests).toBe(1);
});

test("a guest text prompt is saved before sign-in navigation", async ({ page }) => {
	await page.route("**/login?**", (route) =>
		route.fulfill({ contentType: "text/html", body: "<h1>Sign in</h1>" }),
	);
	await page.goto("/");
	await expect(stage(page, "ready")).toBeVisible();
	const prompt = "A blue ceramic vase in warm afternoon light";
	await page.getByRole("textbox", { name: "Image prompt", exact: true }).fill(prompt);
	await page.getByRole("button", { name: /sign in to generate/i }).click();
	await expect(page).toHaveURL(/\/login\?redirectTo=/);
	const draft = await page.evaluate(() =>
		JSON.parse(window.sessionStorage.getItem("ezpic.editor-upgrade.v1") ?? "null"),
	);
	expect(draft).toMatchObject({
		draft: {
			productKey: "image-gpt-image-2",
			input: { kind: "text-to-image", prompt, skuKey: "gpt-image-2-1k" },
		},
		sourceReady: false,
	});
});

test("a guest text prompt stays editable when saving fails", async ({ page }) => {
	await page.route("**/login?**", (route) =>
		route.fulfill({ contentType: "text/html", body: "<h1>Sign in</h1>" }),
	);
	await page.goto("/");
	await expect(stage(page, "ready")).toBeVisible();
	await page.evaluate(() => {
		// oxlint-disable-next-line typescript/unbound-method -- Restore this native method with its original receiver behavior.
		const setItem = Storage.prototype.setItem;
		Storage.prototype.setItem = function (key, value) {
			if (key === "ezpic.editor-upgrade.v1") {
				Storage.prototype.setItem = setItem;
				throw new Error("Storage temporarily unavailable");
			}
			setItem.call(this, key, value);
		};
	});
	const prompt = page.getByRole("textbox", { name: "Image prompt", exact: true });
	await prompt.fill("A paper city at sunrise");
	const submit = page.getByRole("button", { name: /sign in to generate/i });
	await submit.click();
	await expect(
		page.getByText("This browser couldn't save your draft.", { exact: false }),
	).toBeVisible();
	await expect(stage(page, "ready")).toBeVisible();
	await expect(prompt).toHaveValue("A paper city at sunrise");
	await expect(submit).toBeEnabled();
	await submit.click();
	await expect(page).toHaveURL(/\/login\?redirectTo=/);
});

test("the landing generator reports capability checking before it becomes ready", async ({
	page,
}) => {
	const capabilityRequested = deferred<void>();
	const capabilityGate = deferred<void>();
	await page.route("**/api/media/guest-capability", async (route) => {
		capabilityRequested.resolve();
		await capabilityGate.promise;
		await route.fulfill({ contentType: "application/json", body: JSON.stringify(capability) });
	});

	await page.goto("/");
	await page.locator("#landing-source-image").setInputFiles(pngFile("checking-source.png"));
	await capabilityRequested.promise;
	try {
		await expect(stage(page, "checking")).toBeVisible();
		await expect(page.getByText(/wait while model availability is checked/i)).toBeVisible();
		await expect(page.getByRole("button", { name: /checking model availability/i })).toBeDisabled();
	} finally {
		capabilityGate.resolve();
	}
	await expect(stage(page, "ready")).toBeVisible();
});

test("text editing does not wait for guest upload availability", async ({ page }) => {
	const capabilityGate = deferred<void>();
	await page.route("**/api/media/guest-capability", async (route) => {
		await capabilityGate.promise;
		await route.fulfill({ contentType: "application/json", body: JSON.stringify(capability) });
	});
	try {
		await page.goto("/");
		await expect(stage(page, "ready")).toBeVisible();
		await page.locator("#landing-edit-prompt").fill("A blue ceramic cup in soft window light");
		await expect(page.locator('[data-test="landing-generate"]')).toBeEnabled();
	} finally {
		capabilityGate.resolve();
	}
});

test("reference editing does not wait for the text catalog", async ({ page }) => {
	const catalogGate = deferred<void>();
	const { products: _products, ...details } = capability;
	let fallbackRequests = 0;
	await page.route("**/api/media/guest-capability", (route) => {
		const presentation = route.request().headers()[GUEST_CAPABILITY_PRESENTATION_HEADER];
		if (presentation === GUEST_CAPABILITY_CATALOG_PRESENTATION) {
			return route.fulfill({ json: { ...details, catalogRevision: "a".repeat(64) } });
		}
		fallbackRequests += 1;
		return route.fulfill({ json: capability });
	});
	await page.route("**/api/rpc/media/getPublicCatalog**", async (route) => {
		await catalogGate.promise;
		await route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({ json: { products: [] } }),
		});
	});
	try {
		await page.goto("/");
		await page.locator("#landing-source-image").setInputFiles(pngFile("reference-source.png"));
		await expect(stage(page, "ready")).toBeVisible();
		await expect(page.locator('[data-test="landing-model-trigger"]')).toBeEnabled();
		expect(fallbackRequests).toBe(1);
	} finally {
		catalogGate.resolve();
	}
});

for (const viewport of [
	{ name: "desktop", width: 1280, height: 800 },
	{ name: "short landscape", width: 844, height: 390 },
]) {
	test(`a failed capability check can be retried without reloading the page (${viewport.name})`, async ({
		page,
	}) => {
		await page.setViewportSize({ width: viewport.width, height: viewport.height });
		await page.route("**/api/analytics/policy", (route) =>
			route.fulfill({ json: { requiresOptIn: true, privacySignal: false } }),
		);
		await page.route("**/api/analytics/traffic", (route) => route.fulfill({ status: 204 }));
		let attempts = 0;
		let allowCapability = false;
		await page.route("**/api/rpc/media/getPublicCatalog**", (route) =>
			route.fulfill({
				status: allowCapability ? 200 : 503,
				contentType: "application/json",
				body: JSON.stringify({
					json: {
						products: allowCapability
							? capability.products.map((product) => ({
									...product,
									inputKinds: ["text-to-image", "image-to-image"],
								}))
							: [],
					},
				}),
			}),
		);
		await page.route("**/api/media/guest-capability", async (route) => {
			attempts += 1;
			if (!allowCapability) {
				await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
				return;
			}
			await route.fulfill({ contentType: "application/json", body: JSON.stringify(capability) });
		});

		// A direct editor link leaves the separate auto-preview out of this layout check.
		await page.goto("/?mode=image");
		if (viewport.name === "short landscape") {
			await page.addStyleTag({ content: "html { font-size: 150%; }" });
		}
		const privacy = page.getByRole("region", { name: "We value your privacy" });
		await expect(privacy).toBeInViewport();
		await expect(stage(page, "failed")).toBeVisible();
		const retryName = /check availability/i;
		await expect(
			page.locator('[data-test="landing-generator"]').getByRole("button", { name: retryName }),
		).toBeEnabled();

		await page.locator("#examples").scrollIntoViewIfNeeded();
		const dock = page.locator('[data-test="floating-editor-dock"]');
		await expect(dock).toHaveCount(0);
		await page.locator("#how-it-works").scrollIntoViewIfNeeded();
		const panelsHaveRoom = async () => {
			const [dockBox, privacyBox] = await Promise.all([dock.boundingBox(), privacy.boundingBox()]);
			return !!dockBox && !!privacyBox && dockBox.y + dockBox.height <= privacyBox.y;
		};
		await expect.poll(panelsHaveRoom).toBe(true);
		await dock.getByRole("button", { name: /open the quick editor/i }).click();
		const floatingRetry = dock.getByRole("button", { name: retryName });
		await expect(floatingRetry).toBeEnabled();
		await expect.poll(panelsHaveRoom).toBe(true);
		await privacy.getByRole("button", { name: "Accept all", exact: true }).click({ trial: true });
		await privacy
			.getByRole("button", { name: "Reject non-essential", exact: true })
			.click({ trial: true });
		const beforeRetry = attempts;
		allowCapability = true;
		await floatingRetry.click();
		await expect(stage(page, "ready")).toBeVisible();
		expect(attempts).toBe(beforeRetry + 1);
		await expect(privacy).toBeInViewport();
		await page.keyboard.press("Escape");
		await expect(dock.getByRole("button", { name: /open the quick editor/i })).toBeFocused();
	});
}

test("an inconsistent enabled capability without products fails closed", async ({ page }) => {
	await page.route("**/api/rpc/media/getPublicCatalog**", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({ json: { products: [] } }),
		}),
	);
	await page.route("**/api/media/guest-capability", async (route) => {
		await route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({ ...capability, products: [] }),
		});
	});

	await page.goto("/");
	await expect(stage(page, "ready")).toBeVisible();
	await expect(page.getByText(/generation is unavailable right now/i)).toBeVisible();
	await expect(page.getByRole("group", { name: /image model/i })).toHaveCount(0);
	await expect(page.getByRole("button", { name: /check availability/i })).toBeEnabled();
	await expect(page.getByRole("button", { name: "Try one free edit", exact: true })).toHaveCount(0);
});

test("the public root exposes the image editor before authentication", async ({ page }) => {
	await page.goto("/");

	await expect(page).toHaveURL(/\/$/);
	await expect(page).toHaveTitle(/AI Image Editor No Restrictions/i);
	const canonical = await page.locator('link[rel="canonical"]').getAttribute("href");
	expect(canonical).not.toBeNull();
	expect(new URL(canonical!).origin).toBe(new URL(page.url()).origin);
	await expect(
		page.getByRole("heading", {
			level: 1,
			name: /ai image editor no restrictions/i,
		}),
	).toBeVisible();
	await expect(page.locator("#landing-source-image")).toBeAttached();
	await expect(
		page
			.locator('[data-test="landing-generator"]')
			.getByRole("button", { name: /add a reference image/i }),
	).toBeVisible();
	await expect(page.getByRole("textbox", { name: "Image prompt", exact: true })).toBeVisible();
	await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText("GPT Image 2");
	await expect(page.locator('[data-test="landing-model-image-gpt-image-2"]')).toHaveCount(0);
	await expect(page.locator('[data-test="landing-model-image-seedream-5-pro"]')).toHaveCount(0);
	await expect(page.getByRole("button", { name: /sign in to generate/i })).toBeVisible();
	await expect(page.getByRole("banner").getByRole("link", { name: /sign in/i })).toHaveAttribute(
		"href",
		"/login",
	);
	expect(
		await page
			.locator("main section[id]")
			.evaluateAll((sections) => sections.map((section) => section.id)),
	).toEqual([
		"image-editor",
		"quick-start",
		"models",
		"examples",
		"before-after",
		"how-it-works",
		"pricing",
		"faq",
	]);
	await expect(page.locator('[data-test="user-story-wall"]')).toHaveCount(0);
	await expect(page.getByRole("region", { name: "Start with the edit you need" })).toBeVisible();
	await expect(page.locator("body")).not.toContainText(
		/raphael|openrouter|sourceful|riverflow|providerModelId|providerCostMicros|providerTaskId|KIE_API_KEY|api\.kie\.ai/i,
	);
});

for (const width of [1440, 390]) {
	test(`feedback rewards stay beside the usable generator and dismiss for this visit at ${width}px`, async ({
		page,
	}, testInfo) => {
		test.setTimeout(60_000);
		await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
		await page.emulateMedia({ reducedMotion: "reduce" });
		await page.goto("/");
		await expect(stage(page, "ready")).toBeVisible();
		const entry = page.locator('[data-test="feedback-reward-entry"]');
		const dismiss = entry.getByRole("button", { name: "Dismiss feedback rewards", exact: true });
		const feedback = entry.getByRole("button", { name: /^Feedback rewards/ });
		const prompt = page.getByRole("textbox", { name: "Image prompt", exact: true });
		const generate = page.getByRole("button", { name: /sign in to generate/i });
		await expect(entry).toBeVisible();
		await expect(feedback).toContainText("100–1,000");
		await expect(dismiss).toBeVisible();
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await prompt.fill("A quiet lilac studio for the feedback layout review");
		await generate.click({ trial: true });
		for (const control of [prompt, generate, dismiss]) {
			await control.scrollIntoViewIfNeeded();
			expect(
				await control.evaluate((element) => {
					const box = element.getBoundingClientRect();
					const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
					return element === hit || element.contains(hit);
				}),
			).toBe(true);
		}
		expect(
			await entry.evaluate((element) =>
				["fixed", "absolute"].includes(getComputedStyle(element).position),
			),
		).toBe(false);
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
		).toBe(true);
		await entry.scrollIntoViewIfNeeded();
		await expect(generate).toBeInViewport();
		await page.evaluate(() => document.fonts.ready.then(() => undefined));
		const screenshotName = `feedback-${width === 1440 ? "desktop" : "mobile"}`;
		const screenshotPath = testInfo.outputPath(`${screenshotName}.png`);
		await page.screenshot({
			path: screenshotPath,
			animations: "disabled",
		});
		await testInfo.attach(screenshotName, { path: screenshotPath, contentType: "image/png" });
		await feedback.click();
		const dialog = page.getByRole("dialog", { name: "Help improve EzImageAI" });
		await expect(dialog).toBeVisible();
		await expect(dialog.getByText(/does not award credits/)).toBeVisible();
		await dialog.getByRole("button", { name: "Close feedback", exact: true }).click();
		await dismiss.click();
		await expect(entry).toHaveCount(0);
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(prompt).toHaveValue("A quiet lilac studio for the feedback layout review");
		for (const path of ["/create", "/models/nano-banana-2-lite", "/image-to-image", "/"]) {
			await page.goto(path);
			await expect(stage(page, "ready")).toBeVisible();
			await expect(entry).toHaveCount(0);
			await expect(page.getByRole("dialog")).toHaveCount(0);
		}
		await page.reload();
		await expect(stage(page, "ready")).toBeVisible();
		await expect(entry).toHaveCount(0);
		await page.screenshot({
			path: testInfo.outputPath(`${screenshotName}-dismissed.png`),
			animations: "disabled",
		});
		const footer = page.locator("[data-footer-navigation]");
		await footer.getByRole("button", { name: "Feedback rewards", exact: true }).click();
		await expect(dialog).toBeVisible();
		await expect(
			dialog.getByRole("link", { name: "Open email draft", exact: true }),
		).toHaveAttribute("href", /^mailto:/);
		await dialog.getByRole("button", { name: "Close feedback", exact: true }).click();
		await expect(entry).toHaveCount(0);
	});
}

test("feedback rewards appear on dedicated generators before dismissal carries across pages", async ({
	page,
}) => {
	const entry = page.locator('[data-test="feedback-reward-entry"]');
	const paths = ["/models/nano-banana-2-lite", "/image-to-image"];
	// Playwright gives this test a fresh browser context, with no prior dismissal.
	for (const path of paths) {
		await page.goto(path);
		await expect(stage(page, "ready")).toBeVisible();
		await expect(entry).toBeVisible();
		await expect(entry.getByRole("button", { name: /^Feedback rewards/ })).toBeVisible();
	}
	await entry.getByRole("button", { name: "Dismiss feedback rewards", exact: true }).click();
	await expect(entry).toHaveCount(0);
	await expect(page.getByRole("dialog")).toHaveCount(0);
	for (const path of paths) {
		await page.goto(path);
		await expect(stage(page, "ready")).toBeVisible();
		await expect(entry).toHaveCount(0);
	}
});

test("historical blog advertising routes stay free of ads and empty slots", async ({
	page,
	baseURL,
}, testInfo) => {
	const observed = await watchAdFreeBrowsing(page, baseURL!);
	for (const path of [
		"/blog/private-image-editing-workflow",
		"/blog/ai-image-editing-prompts?blogAdTest=banner",
		"/blog/tesco-ai-meal-planning-assistant?blogAdTest=native",
	]) {
		const response = await page.goto(path);
		expect(response?.status()).toBe(200);
		const csp = response?.headers()["content-security-policy"] ?? "";
		expect(csp).not.toMatch(/ads\.ezimageai\.com|highrevenueformat|profitableratecpmnetwork/);
		expect(csp).toContain("https://www.clarity.ms");
		await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
		await page.locator("[data-footer-navigation]").scrollIntoViewIfNeeded();
		await expectNoAdvertising(page, observed);
		if (
			path === "/blog/private-image-editing-workflow" &&
			/^[a-z0-9]{6,32}$/.test(process.env.NEXT_PUBLIC_CLARITY_PROJECT_ID ?? "")
		) {
			await expect.poll(() => observed.clarityRequests.length).toBeGreaterThan(0);
		}
	}
	await testInfo.attach("ad-free-blog-network.json", {
		body: JSON.stringify(observed, null, 2),
		contentType: "application/json",
	});
});

test("the editor follows the user as a compact dock and expands without losing input", async ({
	page,
}) => {
	await page.goto("/");
	await expect(stage(page, "ready")).toBeVisible();

	const dock = page.locator('[data-test="floating-editor-dock"]');
	await expect(dock).toHaveCount(0);

	await page.locator("#examples").scrollIntoViewIfNeeded();
	// The gallery intentionally clears the dock so it cannot cover example cards.
	await expect(dock).toHaveCount(0);
	await page.locator("#how-it-works").scrollIntoViewIfNeeded();
	await expect(dock).toBeVisible();
	await expect(dock.locator('[data-test="floating-editor-expanded"]')).toHaveCount(0);

	await dock.getByRole("button", { name: /open the quick editor/i }).click();
	await expect(dock.locator('[data-test="floating-editor-expanded"]')).toBeVisible();

	const floatingPrompt = dock.getByRole("textbox", { name: "Describe your image", exact: true });
	const mainPrompt = page
		.locator('[data-test="landing-generator"]')
		.getByRole("textbox", { name: "Image prompt", exact: true });
	await floatingPrompt.fill("Turn the background into a quiet lilac studio");
	await expect(mainPrompt).toHaveValue("Turn the background into a quiet lilac studio");

	await page.keyboard.press("Escape");
	await expect(dock.locator('[data-test="floating-editor-expanded"]')).toHaveCount(0);
	await expect(dock.getByRole("button", { name: /open the quick editor/i })).toBeFocused();

	await dock.getByRole("button", { name: /open the quick editor/i }).click();
	await expect(floatingPrompt).toBeFocused();
	await page.locator('[data-test="landing-generator"]').scrollIntoViewIfNeeded();
	await expect(dock).toHaveCount(0);
	await expect(mainPrompt).toBeFocused();
});

test("the landing generator supports model and SKU choice plus drop, replace, and removal", async ({
	page,
}) => {
	await page.goto("/");

	const nano = page.locator('[data-test="landing-model-trigger"]');
	const gpt = page.locator('[data-test="landing-model-trigger"]');
	const action = page.getByRole("button", { name: /sign in to generate/i });
	await expect(gpt).toContainText("GPT Image 2");
	await selectModel(page, "Nano Banana", "image-nano-banana-2-lite");
	await expect(nano).toContainText("Nano Banana 2 Lite");
	await expect(action).toBeDisabled();
	await expect(page.getByText(/describe the image you want to continue/i)).toBeVisible();

	await selectModel(page, "GPT Image", "image-gpt-image-2");
	await expect(gpt).toContainText("GPT Image 2");
	const settings = await openOutputSettings(page);
	await expect(settings.getByRole("radio", { name: "Automatic", exact: true })).toBeChecked();
	await expect(settings.getByRole("button", { name: "1K", exact: true })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	const fourK = settings.getByRole("button", { name: "4K", exact: true });
	await fourK.click();
	await expect(
		page.locator('[data-test="landing-generate"] [data-test="generation-credit-amount"]'),
	).toHaveText("17");
	await settings.getByText("16:9", { exact: true }).click();
	await expect(settings.getByRole("radio", { name: "16:9", exact: true })).toBeChecked();
	await expect(fourK).toHaveAttribute("aria-pressed", "true");
	await expect(settings.locator('[data-test="landing-settings-credits"]')).toHaveText(
		"4K · 17 EzImageAI Credits",
	);
	await page.keyboard.press("Escape");
	await expect(settings).toBeHidden();
	await expect(page.locator('[data-test="landing-output-settings-trigger"]')).toContainText("16:9");
	await expect(page.locator('[data-test="landing-output-settings-trigger"]')).toContainText("4K");

	const dropZone = page.locator('[data-test="landing-generator"]').getByRole("button", {
		name: /add a reference image/i,
	});
	await dropPng(page, dropZone, "dropped-source.png");
	await expect(page.getByRole("img", { name: /preview of dropped-source\.png/i })).toBeVisible();
	await expect(
		page.getByText(/gpt image 2 requires sign-in and a Pro, Ultimate, or Max plan/i),
	).toBeVisible();
	await expect(page.getByText(/describe the image you want to continue/i)).toBeVisible();

	await page.locator("#landing-source-image").setInputFiles(pngFile("replacement-source.png"));
	await expect(
		page.getByRole("img", { name: /preview of replacement-source\.png/i }),
	).toBeVisible();
	await expect(page.getByRole("button", { name: /replace image/i })).toBeVisible();

	await page
		.getByRole("textbox", { name: "Edit instruction", exact: true })
		.fill("Keep the subject and replace the background");
	await expect(page.getByRole("button", { name: /continue/i })).toBeEnabled();

	await page.getByRole("button", { name: /remove image/i }).click();
	await expect(page.getByRole("img", { name: /preview of replacement-source\.png/i })).toHaveCount(
		0,
	);
	await expect(gpt).toContainText("GPT Image 2");
	await expect(page.getByRole("textbox", { name: "Image prompt", exact: true })).toHaveValue(
		"Keep the subject and replace the background",
	);
	await expect(page.getByRole("button", { name: /sign in to generate/i })).toBeEnabled();
});

test("the selected model and SKU cross each private-upload stage without leaking routing details", async ({
	page,
}) => {
	const intentGate = deferred<void>();
	const uploadGate = deferred<void>();
	const verificationGate = deferred<void>();
	const intentRequested = deferred<void>();
	const uploadRequested = deferred<void>();
	const verificationRequested = deferred<void>();
	const handoffRequested = deferred<void>();
	let intentBody: Record<string, unknown> | undefined;
	let completionBody: Record<string, unknown> | undefined;
	let handoffBody = "";
	let intentCount = 0;
	let preparationCount = 0;

	await page.route("**/api/media/guest-drafts/upload-intents", async (route) => {
		intentCount += 1;
		intentBody = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
		intentRequested.resolve();
		await intentGate.promise;
		const appOrigin = new URL(route.request().url()).origin;
		await route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({
				sessionId: "landing-session",
				assetId: "landing-asset",
				uploadUrl: `${appOrigin}/__landing-upload/source`,
				completionToken: "c".repeat(43),
				expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
			}),
		});
	});
	await page.route("**/__landing-upload/source", async (route) => {
		uploadRequested.resolve();
		await uploadGate.promise;
		await route.fulfill({ status: 200, body: "" });
	});
	await page.route("**/api/media/guest-drafts/upload-preparations", async (route) => {
		preparationCount += 1;
		await route.fulfill({ json: { status: "SEALED" } });
	});
	await page.route("**/api/media/guest-drafts/upload-completions", async (route) => {
		completionBody = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
		verificationRequested.resolve();
		await verificationGate.promise;
		await route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({
				status: "READY",
				claimToken: "d".repeat(43),
				continueUrl: "/draft/continue",
				productKey: "image-gpt-image-2",
				skuKey: "gpt-image-2-4k",
				accessHint: "paid-account",
			}),
		});
	});
	await page.route("**/draft/continue", async (route) => {
		handoffBody = route.request().postData() ?? "";
		handoffRequested.resolve();
		await route.fulfill({ status: 204 });
	});

	await page.goto("/");
	await selectModel(page, "GPT Image", "image-gpt-image-2");
	const settings = await openOutputSettings(page);
	const background = settings.getByRole("group", { name: "Background", exact: true });
	await expect(background).toBeVisible();
	const transparent = background.getByRole("button", { name: "Transparent", exact: true });
	await transparent.click();
	await expect(transparent).toHaveAttribute("aria-pressed", "true");
	await settings.getByRole("button", { name: "4K", exact: true }).click();
	await expect(background).toHaveCount(0);
	await settings.getByText("16:9", { exact: true }).click();
	await expect(settings.getByRole("radio", { name: "16:9", exact: true })).toBeChecked();
	await page.keyboard.press("Escape");
	await expect(settings).toBeHidden();
	await page.locator("#landing-source-image").setInputFiles(pngFile("gpt-source.png"));
	// Upload begins on selection while the visitor can still edit the prompt.
	await intentRequested.promise;
	await expect(stage(page, "ready")).toBeVisible();
	await page
		.getByRole("textbox", { name: "Edit instruction", exact: true })
		.fill("Preserve the product details");
	expect(intentBody).toMatchObject({ productKey: "image-gpt-image-2" });
	intentGate.resolve();

	await uploadRequested.promise;
	await expect(page.getByRole("textbox", { name: "Edit instruction", exact: true })).toBeEnabled();
	await page.getByRole("button", { name: /continue/i }).click();
	await expect(stage(page, "preparing")).toBeVisible();
	uploadGate.resolve();

	await verificationRequested.promise;
	await expect(stage(page, "verifying")).toBeVisible();
	expect(intentCount).toBe(1);
	expect(preparationCount).toBe(1);
	expect(completionBody).toMatchObject({
		productKey: "image-gpt-image-2",
		skuKey: "gpt-image-2-4k",
		aspectRatio: "16:9",
	});
	expect(completionBody).not.toHaveProperty("background");
	await expect(page.locator("body")).not.toContainText(
		/openrouter|sourceful|riverflow|providerModelId|providerCostMicros|providerTaskId|KIE_API_KEY|api\.kie\.ai/i,
	);
	verificationGate.resolve();

	await handoffRequested.promise;
	await expect(stage(page, "handoff")).toBeVisible();
	expect(handoffBody).toContain("intent=continue-account-draft");
});

test("a retryable failure preserves the image, prompt, and selected model", async ({ page }) => {
	let attempts = 0;
	const secondAttempt = deferred<Record<string, unknown>>();
	await page.route("**/api/media/guest-drafts/upload-intents", async (route) => {
		attempts += 1;
		if (attempts === 2) {
			secondAttempt.resolve(
				JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>,
			);
		}
		await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
	});

	await page.goto("/");
	const gpt = page.locator('[data-test="landing-model-trigger"]');
	const prompt = page.getByRole("textbox", { name: "Edit instruction", exact: true });
	await selectModel(page, "GPT Image", "image-gpt-image-2");
	await page.locator("#landing-source-image").setInputFiles(pngFile("retry-source.png"));
	await prompt.fill("Keep this prompt through the retry");
	const trial = page.locator('[data-test="landing-generate"]');
	await expect(trial).toHaveAccessibleName("Continue with this photo");
	await trial.click();

	await expect(stage(page, "failed")).toBeVisible();
	await expect(page.getByRole("img", { name: /preview of retry-source\.png/i })).toBeVisible();
	await expect(prompt).toHaveValue("Keep this prompt through the retry");
	await expect(gpt).toContainText("GPT Image 2");
	await page.getByRole("button", { name: /retry/i }).click();
	await expect(secondAttempt.promise).resolves.toMatchObject({ productKey: "image-gpt-image-2" });
});

test("a guest upload limit explains the wait and preserves the draft without automatic retries", async ({
	page,
}) => {
	let attempts = 0;
	await page.route("**/api/media/guest-drafts/upload-intents", async (route) => {
		attempts += 1;
		await route.fulfill({
			status: 429,
			contentType: "application/json",
			body: JSON.stringify({ code: "TOO_MANY_REQUESTS", message: "GUEST_UPLOAD_RATE_LIMITED" }),
		});
	});
	await page.goto("/");
	await selectModel(page, "GPT Image", "image-gpt-image-2");
	await page.locator("#landing-source-image").setInputFiles(pngFile("limited-source.png"));
	const prompt = page.getByRole("textbox", { name: "Edit instruction", exact: true });
	await prompt.fill("Keep this draft for later");
	await expect(page.locator('[data-test="landing-generator"]').getByRole("alert")).toContainText(
		"Guest upload limit reached. Please try again later.",
	);
	await expect(page.getByRole("img", { name: /preview of limited-source\.png/i })).toBeVisible();
	await expect(prompt).toHaveValue("Keep this draft for later");
	await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText("GPT Image 2");
	expect(attempts).toBe(1);
	// A user-initiated retry is allowed; rerenders above must not resubmit by themselves.
	await page.locator('[data-test="landing-generate"]').click();
	await expect(stage(page, "failed")).toBeVisible();
	expect(attempts).toBe(2);
});

test("the landing page shows the original artwork and interactive illustration", async ({
	page,
}) => {
	await page.goto("/");
	const demo = page.getByRole("region", { name: "Compare an image edit before and after" });
	const comparison = demo.getByRole("slider", {
		name: "Compare original and edited illustration",
	});
	await demo.scrollIntoViewIfNeeded();
	await expect(comparison).toBeVisible();
	await expect(comparison).toHaveValue("52");
	await demo.getByRole("button", { name: "Show original", exact: true }).click();
	await expect(comparison).toHaveValue("0");
	await demo.getByRole("button", { name: "Show edit direction", exact: true }).click();
	await expect(comparison).toHaveValue("100");
	await comparison.fill("36");
	await expect(comparison).toHaveValue("36");

	const images = demo.locator("img");
	await expect(images).toHaveCount(2);
	await expect
		.poll(() =>
			images.evaluateAll((elements) =>
				elements.every((image) => image instanceof HTMLImageElement && image.naturalWidth > 0),
			),
		)
		.toBe(true);
	await expect(images.nth(0)).toHaveAttribute("src", "/examples/studio-before.svg");
	await expect(images.nth(1)).toHaveAttribute("src", "/examples/studio-after.svg");
	await expect(demo).toContainText("This illustration demonstrates the interface");

	const gallery = page.locator("#examples");
	await gallery.scrollIntoViewIfNeeded();
	await expect(gallery.locator("article")).toHaveCount(13);
	const artworks = gallery.locator("img");
	await expect(artworks).toHaveCount(13);
	await expect
		.poll(() =>
			artworks.evaluateAll((elements) =>
				elements.every((image) => image instanceof HTMLImageElement && image.naturalWidth > 0),
			),
		)
		.toBe(true);
	expect(
		await artworks.evaluateAll((elements) =>
			elements.every(
				(image) =>
					image instanceof HTMLImageElement &&
					Math.abs(
						image.clientHeight - (image.clientWidth * image.naturalHeight) / image.naturalWidth,
					) < 2,
			),
		),
		"example images preserve their original proportions",
	).toBe(true);
	const prompt = page.getByRole("textbox", { name: "Image prompt", exact: true });
	await gallery.getByRole("button", { name: /mediterranean quiet/i }).click();
	await expect(prompt).toHaveValue(/sunlit mediterranean retreat/i);
	await expect(prompt).toBeFocused();
});

for (const width of [1440, 390]) {
	test(`editing use cases link to actionable guides without overflow at ${width}px`, async ({
		page,
	}) => {
		await page.setViewportSize({ width, height: 900 });
		await page.goto("/");
		const useCases = page.getByRole("region", { name: "Start with the edit you need" });
		await useCases.scrollIntoViewIfNeeded();
		await expect(useCases.getByRole("article")).toHaveCount(3);
		const destinations = [
			[
				"Change a photo background",
				"/blog/ai-image-editing-prompts#change-a-photo-background-with-a-prompt",
			],
			["Create an 80s-style portrait", "/blog/1980s-ai-photo"],
			["Turn a photo into a coloring page", "/photo-to-coloring-page"],
		] as const;
		for (const [name, href] of destinations) {
			const link = useCases.getByRole("link", { name, exact: true });
			await expect(link).toBeVisible();
			await expect(link).toHaveAttribute("href", href);
			await link.focus();
			await expect(link).toBeFocused();
			const bounds = await link.boundingBox();
			expect(bounds!.x).toBeGreaterThanOrEqual(0);
			expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
		}
		await expect(page.locator("#creator-workflows")).toHaveCount(0);
		await page.screenshot({ path: test.info().outputPath(`editing-use-cases-${width}.png`) });
	});
}

function pngFile(name: string) {
	return {
		name,
		mimeType: "image/png",
		buffer: Buffer.from(ONE_PIXEL_PNG, "base64"),
	};
}

async function dropPng(page: Page, dropZone: Locator, name: string) {
	const dataTransfer = await page.evaluateHandle(
		({ base64, fileName }) => {
			const binary = atob(base64);
			const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
			const transfer = new DataTransfer();
			transfer.items.add(new File([bytes], fileName, { type: "image/png" }));
			return transfer;
		},
		{ base64: ONE_PIXEL_PNG, fileName: name },
	);
	await dropZone.dispatchEvent("dragenter", { dataTransfer });
	await dropZone.dispatchEvent("dragover", { dataTransfer });
	await dropZone.dispatchEvent("drop", { dataTransfer });
	await dataTransfer.dispose();
}

function stage(page: Page, value: string) {
	return page.locator(`[data-test="landing-stage"][data-stage="${value}"]`);
}

function deferred<T>() {
	let resolve!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

test("the landing tool stays usable at desktop and narrow mobile widths", async ({
	page,
}, testInfo) => {
	test.setTimeout(60_000);
	for (const viewport of [
		{ width: 1440, height: 1000 },
		{ width: 390, height: 844 },
		{ width: 320, height: 800 },
	]) {
		await page.setViewportSize(viewport);
		await page.goto("/");
		const preview = page.locator('[data-test="homepage-showcase"]');
		await expect(preview).toBeVisible();
		await preview.getByRole("button", { name: "Close previews", exact: true }).click();
		await expect(preview).toBeHidden();
		await expect(
			page.getByRole("textbox", { name: /^(?:Image prompt|Edit instruction)$/ }),
		).toBeVisible();
		await expect(
			page
				.locator('[data-test="landing-generator"]')
				.getByRole("button", { name: /add a reference image/i }),
		).toBeVisible();
		await expect(page.getByRole("button", { name: /sign in to generate/i })).toBeVisible();
		await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText("GPT Image 2");
		if (viewport.width < 768) {
			const navigation = page.locator('[data-test="header-navigation-trigger"]');
			await expect(navigation).toBeVisible();
			await navigation.click();
			const drawer = page.locator('[data-test="header-navigation-drawer"]');
			await drawer.locator("summary").filter({ hasText: "AI Image" }).click();
			await expect(drawer.locator('.studio-drawer-links a[href="/create"]')).toBeVisible();
			await drawer.locator("summary").filter({ hasText: "AI Models" }).click();
			await expect(drawer.locator('a[href="/models/gpt-image-2"]')).toBeVisible();
			await page.keyboard.press("Escape");
			await expect(drawer).toBeHidden();
			await expect(page.locator('[data-test="landing-model-trigger"]')).toBeVisible();
		}
		const [sourceRect, ideasRect, promptRect, tierRect] = await Promise.all([
			box(
				page
					.locator('[data-test="landing-generator"]')
					.getByRole("button", { name: /add a reference image/i }),
			),
			box(page.getByRole("button", { name: "Prompt ideas", exact: true })),
			box(page.getByRole("textbox", { name: /^(?:Image prompt|Edit instruction)$/ })),
			box(page.locator('[data-test="landing-model-trigger"]')),
		]);
		const controls = await box(page.locator('[data-test="landing-controls-panel"]'));
		const action = await box(page.locator('[data-test="landing-generate"]'));
		const composer = await box(page.locator('[data-test="landing-generator"]'));
		const help = await box(page.locator('[data-test="landing-generator-help"]'));
		expect(help.y).toBeGreaterThanOrEqual(composer.y + composer.height);
		if (viewport.width >= 768) {
			expect(action.x).toBeGreaterThanOrEqual(tierRect.x + tierRect.width);
			expect(
				Math.min(tierRect.y + tierRect.height, action.y + action.height) -
					Math.max(tierRect.y, action.y),
			).toBeGreaterThan(20);
		}
		expect(sourceRect.x + sourceRect.width).toBeLessThanOrEqual(promptRect.x);
		expect(Math.abs(sourceRect.y - ideasRect.y)).toBeLessThan(2);
		expect(ideasRect.y + ideasRect.height).toBeLessThanOrEqual(promptRect.y);
		expect(controls.y).toBeGreaterThan(
			Math.max(sourceRect.y + sourceRect.height, promptRect.y + promptRect.height),
		);
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
			`${viewport.width}px horizontal overflow`,
		).toBe(true);
		const useCaseColumns = await page
			.getByRole("region", { name: "Start with the edit you need" })
			.getByRole("article")
			.evaluateAll((cards) => [
				...new Set(cards.map((card) => Math.round(card.getBoundingClientRect().x))),
			]);
		expect(useCaseColumns).toHaveLength(viewport.width >= 768 ? 3 : 1);
		const exampleColumns = await page
			.locator("#examples article")
			.evaluateAll((examples) => [
				...new Set(examples.map((example) => Math.round(example.getBoundingClientRect().x))),
			]);
		expect(exampleColumns).toHaveLength(viewport.width >= 1280 ? 4 : 2);
		await selectModel(page, "GPT Image", "image-gpt-image-2");
		await page
			.locator("#landing-source-image")
			.setInputFiles(pngFile(`source-${viewport.width}.png`));
		await page
			.getByRole("textbox", { name: /^(?:Image prompt|Edit instruction)$/ })
			.fill("Keep the subject sharp");
		await expect(page.locator('[data-test="landing-generate"]')).toBeEnabled();
		await testInfo.attach(`landing-${viewport.width}`, {
			body: await page
				.locator("#image-editor")
				.screenshot({ path: testInfo.outputPath(`generator-${viewport.width}.png`) }),
			contentType: "image/png",
		});
	}
});

test("the before-and-after control has a visible keyboard focus treatment", async ({ page }) => {
	await page.goto("/");
	const slider = page.getByRole("slider", {
		name: /compare original and edited illustration/i,
	});
	await slider.focus();
	await expect(slider).toBeFocused();
	const frame = page.locator('[data-test="before-after-frame"]');
	await expect(frame).toBeVisible();
	expect(await frame.evaluate((element) => getComputedStyle(element).boxShadow)).not.toBe("none");
});

async function box(locator: Locator) {
	return locator.evaluate((element) => {
		const { x, y, width, height } = element.getBoundingClientRect();
		return { x, y, width, height };
	});
}

async function selectModel(page: Page, family: string, productKey: string, prefix = "landing") {
	await page.locator(`[data-test="${prefix}-model-trigger"]`).click();
	await page
		.getByRole("dialog", { name: "Image models", exact: true })
		.getByRole("group", { name: "Model families", exact: true })
		.getByRole("button", { name: new RegExp(family, "i") })
		.click();
	await page.locator(`[data-test="${prefix}-model-${productKey}"]`).click();
}

async function openOutputSettings(page: Page, prefix = "landing") {
	const trigger = page.locator(`[data-test="${prefix}-output-settings-trigger"]`);
	await expect(trigger).toHaveAccessibleName(/^Open output settings:/);
	await trigger.click();
	const panel = page.locator(`[data-test="${prefix}-output-settings-panel"]`);
	await expect(panel).toBeVisible();
	return panel;
}

test("model families expose descriptions and quality changes update the quoted credits", async ({
	page,
}, testInfo) => {
	await page.setViewportSize({ width: 1440, height: 1100 });
	await page.goto("/");
	await page.locator('[data-test="landing-model-trigger"]').click();
	const menu = page.getByRole("dialog", { name: "Image models", exact: true });
	await expect(menu).toBeVisible();
	await expect(menu.locator('[data-test="landing-model-image-gpt-image-2"]')).toBeVisible();
	await menu.getByRole("button", { name: "Nano Banana", exact: true }).click();
	await expect(menu.getByRole("button", { name: /Nano Banana 2 Lite/ })).toContainText(
		"Portraits and everyday retouching",
	);
	await menu.getByRole("button", { name: /Seedream/ }).click();
	await expect(menu.getByRole("button", { name: /Seedream 5 Pro/ })).toContainText(
		"From 8 credits",
	);
	await testInfo.attach("model-menu", {
		body: await page.screenshot({
			path: testInfo.outputPath("model-menu.png"),
			animations: "disabled",
		}),
		contentType: "image/png",
	});
	await page.locator('[data-test="landing-model-image-seedream-5-pro"]').click();
	const settings = await openOutputSettings(page);
	const quality = settings.getByRole("group", { name: "Quality", exact: true });
	const resolution = settings.getByRole("group", { name: "Resolution", exact: true });
	const credits = page.locator(
		'[data-test="landing-generate"] [data-test="generation-credit-amount"]',
	);
	await quality.getByRole("button", { name: "High", exact: true }).click();
	await expect(quality.getByRole("button", { name: "High", exact: true })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(resolution.getByRole("button", { name: "2K", exact: true })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(settings.locator('[data-test="landing-settings-credits"]')).toHaveText(
		"2K · High · 15 EzImageAI Credits",
	);
	await expect(credits).toHaveText("15");
	await testInfo.attach("quality-pricing", {
		body: await page.screenshot({
			path: testInfo.outputPath("quality-pricing.png"),
			animations: "disabled",
		}),
		contentType: "image/png",
	});
	await quality.getByRole("button", { name: "Basic", exact: true }).click();
	await expect(quality.getByRole("button", { name: "Basic", exact: true })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(resolution.getByRole("button", { name: "1K", exact: true })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(credits).toHaveText("8");
	await page.keyboard.press("Escape");
	await expect(settings).toBeHidden();
	// Stay before the final CTA: entering it intentionally dismisses the dock.
	await page.locator("#how-it-works").scrollIntoViewIfNeeded();
	const dock = page.locator('[data-test="floating-editor-dock"]');
	await dock.getByRole("button", { name: /open the quick editor/i }).click();
	await selectModel(page, "GPT Image", "image-gpt-image-2", "floating");
	const floatingSettings = await openOutputSettings(page, "floating");
	await floatingSettings.getByRole("button", { name: "4K", exact: true }).click();
	await expect(
		dock.locator('[data-test="floating-generate"] [data-test="generation-credit-amount"]'),
	).toHaveText("17");
	await page.keyboard.press("Escape");
	await expect(floatingSettings).toBeHidden();
	await expect(dock.locator('[data-test="floating-editor-expanded"]')).toBeVisible();
});
