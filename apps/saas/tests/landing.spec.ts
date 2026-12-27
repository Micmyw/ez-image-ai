import path from "node:path";
import { gzipSync } from "node:zlib";

import { expect, type Locator, type Page, test } from "@playwright/test";
import { GUEST_TRIAL_ALLOWANCE_HEADER } from "@repo/config/guest-trial";

import {
	HOMEPAGE_SHOWCASE_KEYS,
	HOMEPAGE_SHOWCASE_MEDIA,
} from "../modules/landing/lib/homepage-showcase";
import { photoStarters } from "../modules/media/lib/photo-starters";
import { mockGuestChallenge } from "./fixtures/guest-challenge";
import { disabledExcept } from "./fixtures/image-availability";
import { expectNoAdvertising, watchAdFreeBrowsing } from "./helpers/ad-free-browsing";
import { addSessionCookieHint } from "./helpers/session-cookie";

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
		await expect(ideas.locator('[data-quick-start="animal-twin"]')).toHaveAttribute(
			"href",
			"/what-animal-do-i-look-like-ai",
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
	version: "landing-e2e-v3",
	enabled: true,
	reason: null,
	disabledProducts: disabledExcept(
		"image-nano-banana-2-lite",
		"image-gpt-image-2",
		"image-seedream-5-pro",
	),
} as const;

// The mocked capability launches background preparation on file selection.
// Keep those bytes on loopback. Upload and recovery tests override these routes.
test.beforeEach(async ({ page }) => {
	await mockGuestChallenge(page);
	await page.route("**/api/media/guest-drafts/upload", (route) =>
		route.fulfill({
			json: {
				status: "SEALED",
				assetId: "editor-input",
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			},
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
		// A first Webpack compilation can trigger Fast Refresh while the link is navigating.
		// Compile the dynamic route before the actual user journey in development only.
		if (process.env.E2E_USE_PRODUCTION_BUILD !== "true")
			await expect(await page.request.get("/models/gpt-image-2")).toBeOK();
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

test("public editors skip empty session reads and recheck a returning session", async ({
	page,
}) => {
	let reads = 0;
	await page.route("**/api/auth/get-session**", (route) => {
		reads++;
		return route.fulfill({ json: null });
	});
	for (const path of ["/", "/create"]) {
		await page.goto(path);
		await page.locator('[data-test="studio-models-menu"]').click();
		await expect(page.locator(".studio-navigation-popover")).toBeVisible();
		expect(reads).toBe(0);
	}
	await addSessionCookieHint(page);
	await page.reload();
	await expect.poll(() => reads).toBe(1);
	await expect(page.locator(".studio-header-user-controls")).toHaveCount(0);
});

test("account controls load when the browser receives a signed-in session", async ({ page }) => {
	await addSessionCookieHint(page);
	await page.setViewportSize({ width: 390, height: 844 });
	const reads: string[] = [];
	page.on("request", (request) => {
		const path = new URL(request.url()).pathname;
		if (
			/\/api\/rpc\/(notifications\/unreadCount|videoV1\/availability|payments\/listPurchases)$/.test(
				path,
			)
		)
			reads.push(path);
	});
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
	await page.route("**/api/rpc/videoV1/availability**", (route) =>
		route.fulfill({ json: { json: { available: true } } }),
	);
	await page.goto("/create");
	await expect(page.locator('[data-test="header-credits"]')).toBeVisible();
	await expect(page.locator(".studio-header-user-controls")).toHaveCount(0);
	expect(reads).toEqual([]);
	await page.locator('[data-test="header-navigation-trigger"]').click();
	await expect(
		page.locator('[data-test="header-navigation-drawer"] a[href="/video"]'),
	).toBeVisible();
	await expect.poll(() => reads.filter((path) => path.endsWith("/unreadCount"))).toHaveLength(1);
	const userMenu = page
		.locator('[data-test="header-navigation-drawer"]')
		.getByRole("button", { name: "User menu", exact: true });
	await userMenu.click();
	await expect(page.getByRole("menu")).toContainText("mobile-ui@example.test");
	await expect(page.getByRole("menuitem", { name: "Account settings", exact: true })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(userMenu).toBeFocused();
	expect(reads.filter((path) => path.endsWith("/availability"))).toHaveLength(1);
});

test("account controls preserve logout and account switching across document reloads in two tabs", async ({
	page,
	context,
}) => {
	test.setTimeout(60_000);
	let userId: string | null = "first-owner";
	await addSessionCookieHint(page);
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
	const requested = new Set<string>();
	page.on("request", (resource) => requested.add(resource.url()));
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
		"x-ezpic-upload-status",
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
	// Preload the responsive hero and the two opening comparison photos only.
	const portrait = page.locator('[data-portrait] img[fetchpriority="high"]');
	const preload = page.locator('link[rel="preload"][as="image"][imagesrcset]');
	await expect(preload).toHaveAttribute("fetchpriority", "high");
	await expect(preload).toHaveAttribute("imagesrcset", (await portrait.getAttribute("srcset"))!);
	await expect(preload).toHaveAttribute("imagesizes", (await portrait.getAttribute("sizes"))!);
	const { before, poster } = HOMEPAGE_SHOWCASE_MEDIA[HOMEPAGE_SHOWCASE_KEYS[0]];
	await expect(page.locator('link[rel="preload"][as="image"]')).toHaveCount(3);
	for (const href of [before, poster]) {
		await expect(page.locator(`link[rel="preload"][as="image"][href="${href}"]`)).toHaveAttribute(
			"fetchpriority",
			"high",
		);
	}
	await expect(page.locator('#editing-ideas img[loading="lazy"]')).toHaveCount(4);
	const resourceDetails = resources.scripts.map((url, index) => ({
		url,
		requested: requested.has(url),
		gzipBytes: gzipSync(scripts[index]!).length,
		initialHtmlScript: initialScriptUrls.has(url),
		markers: {
			feedbackEntry: scripts[index]!.includes("feedback-gift-wrap"),
			feedbackForm: scripts[index]!.includes("feedback-email-action"),
			sharedDialogPopup: scripts[index]!.includes("data-[closed]:zoom-out-95"),
			nextDynamic: scripts[index]!.includes("LoadableComponent"),
		},
	}));
	const stylesheetDetails = resources.styles.map((url, index) => ({
		url,
		requested: requested.has(url),
		gzipBytes: gzipSync(externalStyles[index]!).length,
		markers: {
			feedbackEntry: externalStyles[index]!.includes(".feedback-trigger"),
			feedbackForm: externalStyles[index]!.includes(".feedback-dialog"),
		},
	}));
	// The full budget includes declared nomodule bundles. Track what the browser requested separately.
	const htmlGzipBytes = gzipSync(html).length;
	const gzipTotal = (items: { gzipBytes: number }[]) =>
		items.reduce((total, item) => total + item.gzipBytes, 0);
	const assets = [...resourceDetails, ...stylesheetDetails];
	const initialTextGzipBytes = htmlGzipBytes + gzipTotal(assets);
	const summary = {
		firstPartyScripts: scripts.length,
		javascriptBytes: scripts.reduce((total, source) => total + Buffer.byteLength(source), 0),
		javascriptGzipBytes: gzipTotal(resourceDetails),
		htmlBytes: Buffer.byteLength(html),
		htmlGzipBytes,
		stylesheets: resources.styles.length,
		inlineStylesheets: resources.inlineStyles.length,
		cssBytes: styles.reduce((total, source) => total + Buffer.byteLength(source), 0),
		cssGzipBytes: gzipTotal(stylesheetDetails),
		initialTextGzipBytes,
		requestedTextGzipBytes: htmlGzipBytes + gzipTotal(assets.filter((item) => item.requested)),
	};
	console.log("Homepage production resources:", JSON.stringify(summary));
	console.log("Homepage production resource details:", JSON.stringify(resourceDetails));
	console.log("Homepage production stylesheet details:", JSON.stringify(stylesheetDetails));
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

test("mobile photo starters keep Generate in reach without opening the keyboard or submitting", async ({
	page,
	context,
	baseURL,
}, testInfo) => {
	test.setTimeout(110_000);
	await context.addCookies([{ name: "consent", value: "false", url: baseURL! }]);
	await page.route("**/api/media/guest-capability", (route) =>
		route.fulfill({ json: { ...capability, reason: "TRIAL_AVAILABLE" } }),
	);
	const submitted: string[] = [];
	await page.route(
		/\/api\/(media\/guest-drafts\/upload-completions|rpc\/media\/submitGuestGeneration)/,
		(route) => {
			submitted.push(route.request().method());
			return route.abort();
		},
	);
	for (const [path, width] of [
		["/", 390],
		["/create", 320],
		["/image-to-image", 375],
	] as const) {
		await page.setViewportSize({ width, height: width === 320 ? 640 : 844 });
		await page.goto(path, { waitUntil: "domcontentloaded" });
		const input = page.locator("#landing-source-image");
		const prompt = page.locator("#landing-edit-prompt");
		const generate = page.locator('[data-test="landing-generate"]');
		await expect(input).toHaveAttribute("data-ready", /.*/);
		await expect(prompt).toHaveValue("");
		await input.setInputFiles("public/images/image-tools/kingfisher.jpg");
		const choices = page.getByRole("group", { name: "Quick photo edits" });
		await expect(prompt).toHaveValue(photoStarters[0].prompt);
		expect(await prompt.evaluate((node) => node.scrollHeight <= node.clientHeight + 1)).toBe(true);
		await expect(prompt).not.toBeFocused();
		await expect(generate).toBeEnabled();
		await expect(generate).toBeInViewport({ ratio: 1 });
		await expect(choices.getByRole("button", { name: "Enhance" })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		await page.addStyleTag({ content: "nextjs-portal { visibility: hidden; }" });
		await page.screenshot({ path: testInfo.outputPath(`photo-editor-${width}.png`) });
		await choices.getByRole("button", { name: "Soft light" }).click();
		await expect(prompt).toHaveValue(photoStarters[1].prompt);
		await expect(prompt).not.toBeFocused();
		await expect(generate).toBeEnabled();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true,
		);
		await prompt.fill("Keep the blue feathers");
		await expect(choices).toHaveCount(0);
		await input.setInputFiles(pngFile("second.png"));
		await expect(prompt).toHaveValue("Keep the blue feathers");
		await prompt.fill("");
		await expect(generate).toBeDisabled();
		await expect(choices).toBeVisible();
		await choices.getByRole("button", { name: "Backdrop" }).click();
		await expect(prompt).toHaveValue(photoStarters[2].prompt);
	}
	expect(submitted).toEqual([]);
});

test("the reference and prompt fields stay aligned before and after choosing a photo", async ({
	page,
}) => {
	await page.route("**/api/media/guest-capability", (route) =>
		route.fulfill({
			json: {
				version: "v1",
				enabled: false,
				reason: "GUEST_ENVIRONMENT_DISABLED",
				disabledProducts: [],
			},
		}),
	);
	await page.route("**/api/media/guest-drafts/**", (route) => route.abort());
	test.setTimeout(60_000);
	for (const path of ["/", "/create"]) {
		await page.goto(path, { waitUntil: "domcontentloaded" });
		const prompt = page.locator("#landing-edit-prompt");
		const upload = page.locator('[data-test="landing-source-panel"] [data-reference-upload]');
		await expect(page.locator("#landing-source-image")).toHaveAttribute("data-ready", /.*/);
		await prompt.click();
		await expect(prompt).toBeFocused();
		const check = async () => {
			for (const width of [320, 390, 1280]) {
				await page.setViewportSize({ width, height: 844 });
				await expect(upload).toBeVisible();
				const left = await upload.boundingBox();
				const right = await prompt.boundingBox();
				expect(left!.x + left!.width).toBeLessThan(right!.x);
				expect(Math.abs(left!.y - right!.y)).toBeLessThan(1);
				expect(Math.abs(left!.height - right!.height)).toBeLessThan(1);
			}
		};
		await check();
		await prompt.fill("Sunlit mountains. ".repeat(45));
		await page.locator("#landing-source-image").setInputFiles(pngFile("align.png"));
		await expect(upload.locator("img")).toBeVisible();
		await check();
		expect(await prompt.evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
	}
});

test("the homepage uses local models and makes one private check per selected photo", async ({
	page,
}) => {
	let catalogRequests = 0;
	let capabilityRequests = 0;
	let offerRequests = 0;
	await page.route("**/api/media/guest-capability", (route) => {
		const headers = route.request().headers();
		const checkingAllowance = headers[GUEST_TRIAL_ALLOWANCE_HEADER] === "1";
		capabilityRequests += 1;
		expect(checkingAllowance).toBe(true);
		return route.fulfill({
			json: {
				...capability,
				disabledProducts: [],
				reason: capabilityRequests === 1 ? "TRIAL_AVAILABLE" : "TRIAL_USED",
			},
		});
	});
	page.on("request", (request) => {
		const path = new URL(request.url()).pathname;
		if (path === "/api/rpc/media/getPublicCatalog" || path === "/api/media/catalog")
			catalogRequests++;
		if (path === "/api/rpc/payments/getImagePassOffer") offerRequests++;
	});
	await page.goto("/");
	await expect(stage(page, "ready")).toBeVisible();
	await page.locator('[data-test="studio-models-menu"]').click();
	await expect(page.locator(".studio-navigation-popover")).toBeVisible();
	await page.keyboard.press("Escape");
	expect(capabilityRequests).toBe(0);
	expect(offerRequests).toBe(0);
	expect(catalogRequests).toBe(0);
	const upload = page.locator('[data-test="landing-source-panel"] [data-reference-upload]');
	const transfer = await page.evaluateHandle(() => {
		const data = new DataTransfer();
		data.items.add(new File(["preview"], "preview.png", { type: "image/png" }));
		return data;
	});
	await upload.dispatchEvent("dragover", { dataTransfer: transfer });
	await upload.dispatchEvent("dragleave", { dataTransfer: transfer });
	await transfer.dispose();
	const canceled = page.waitForEvent("filechooser");
	await upload.click();
	await (await canceled).setFiles([]);
	const picker = page.waitForEvent("filechooser");
	await upload.click();
	const chooser = await picker;
	expect(capabilityRequests).toBe(0);
	await chooser.setFiles(pngFile("shared-catalog.png"));
	await expect.poll(() => capabilityRequests).toBe(1);
	await expect(stage(page, "ready")).toBeVisible();
	await expect(page.locator('[data-test="landing-model-trigger"]')).toBeEnabled();
	await expect(page.locator('[data-test="landing-generate"]')).toHaveAccessibleName(
		"Try one free edit",
	);
	expect(catalogRequests).toBe(0);
	expect(capabilityRequests).toBe(1);
	expect(offerRequests).toBe(0);
	// Another tab consumed the trial before this replacement was selected.
	await dropPng(page, upload, "next-photo.png");
	await expect(page.locator('[data-test="landing-generate"]')).toHaveAccessibleName(
		/Sign in to continue with this photo/,
	);
	expect(capabilityRequests).toBe(2);
	expect(catalogRequests).toBe(0);
});

for (const blocked of ["neither", "IndexedDB", "sessionStorage", "both"] as const) {
	test(`a guest text prompt survives sign-in navigation (${blocked} blocked)`, async ({ page }) => {
		await page.route("**/api/auth/get-session*", (route) => route.fulfill({ json: null }));
		await page.goto("/");
		await expect(stage(page, "ready")).toBeVisible();
		const prompt = page.getByRole("textbox", { name: "Image prompt", exact: true });
		const text = "A blue ceramic vase in warm afternoon light";
		await prompt.fill(text);
		const restore = await page.evaluateHandle((failure) => {
			// A separate checkout draft must neither supply nor receive the sign-in prompt.
			sessionStorage.setItem("ezpic.editor-upgrade.v1", "independent-checkout");
			const open = indexedDB.open.bind(indexedDB);
			// oxlint-disable-next-line typescript/unbound-method -- Preserve the original Storage receiver.
			const setItem = Storage.prototype.setItem;
			if (failure === "IndexedDB" || failure === "both") {
				indexedDB.open = (name, version) => {
					if (name === "ezpic-auth-drafts") throw new DOMException("Blocked", "SecurityError");
					return open(name, version);
				};
			}
			if (failure === "sessionStorage" || failure === "both") {
				Storage.prototype.setItem = function (key, value) {
					if (this === sessionStorage && key.startsWith("ezpic.auth-draft."))
						throw new DOMException("Blocked", "QuotaExceededError");
					setItem.call(this, key, value);
				};
			}
			return () => {
				indexedDB.open = open;
				Storage.prototype.setItem = setItem;
			};
		}, blocked);
		const submit = page.getByRole("button", { name: /sign in to generate/i });
		await submit.click();
		if (blocked === "both") {
			const alert = page.locator('[data-test="landing-generator"]').getByRole("alert").filter({
				hasText: "We couldn’t save this draft. Keep this tab open.",
			});
			await expect(alert).toBeVisible();
			await expect(page).toHaveURL("/");
			await expect(stage(page, "ready")).toBeVisible();
			await expect(prompt).toHaveValue(text);
			await expect(prompt).toBeEditable();
			await expect(submit).toBeEnabled();
			await expect(alert.getByRole("button", { name: "Copy prompt" })).toBeEnabled();
			await expect(alert.getByRole("link", { name: "Sign in (new tab)" })).toHaveAttribute(
				"href",
				"/login?redirectTo=%2Fcreate",
			);
			await restore.evaluate((enable) => enable());
			await alert.getByRole("button", { name: "Try again" }).click();
		}

		await page.waitForURL(/\/login\?redirectTo=/);
		const login = new URL(page.url());
		const destination = new URL(login.searchParams.get("redirectTo")!, login);
		expect(destination.origin).toBe(login.origin);
		expect(destination.pathname).toBe("/create");
		expect(destination.searchParams.get("resume")).toBe("text");
		expect(destination.searchParams.get("model")).toBe("image-gpt-image-2");
		expect(destination.searchParams.getAll("authDraft")).toHaveLength(1);
		const id = destination.searchParams.get("authDraft")!;
		expect(id).toMatch(/^[a-f0-9-]{36}$/);
		expect([...destination.searchParams.keys()].sort()).toEqual(["authDraft", "model", "resume"]);
		const preview = page.locator('[data-auth-draft="saved"]');
		await expect(preview).toContainText(text);
		await expect(preview.getByRole("link")).toHaveAttribute("href", `/?authDraft=${id}`);
		const stored = await page.evaluate(
			async ({ id, fallback }) => {
				const session = sessionStorage.getItem("ezpic.auth-draft.text.v1");
				const state = {
					checkout: sessionStorage.getItem("ezpic.editor-upgrade.v1"),
					pointer: sessionStorage.getItem("ezpic.auth-draft.v1"),
					session,
				};
				if (fallback) return { ...state, draft: JSON.parse(session ?? "null") };
				const db = await new Promise<IDBDatabase>((resolve, reject) => {
					const request = indexedDB.open("ezpic-auth-drafts");
					request.onsuccess = () => resolve(request.result);
					request.onerror = () => reject(request.error);
				});
				try {
					const draft = await new Promise<unknown>((resolve, reject) => {
						const request = db.transaction("drafts").objectStore("drafts").get(id);
						request.onsuccess = () => resolve(request.result);
						request.onerror = () => reject(request.error);
					});
					return { ...state, draft };
				} finally {
					db.close();
				}
			},
			{ id, fallback: blocked === "IndexedDB" },
		);
		expect(stored.checkout).toBe("independent-checkout");
		expect(stored.pointer).toBe(blocked === "sessionStorage" ? null : id);
		if (blocked !== "IndexedDB") expect(stored.session).toBeNull();
		expect(stored.draft).toMatchObject({
			id,
			file: null,
			originPath: "/",
			sourceOwnerId: null,
			boundOwnerId: null,
			values: {
				productKey: "image-gpt-image-2",
				prompt: text,
				sourceAssetId: "",
				skuKey: "gpt-image-2-1k",
			},
		});
		await preview.getByRole("link").click();
		await expect(prompt).toHaveValue(text);
		await expect(prompt).toBeEditable();
	});
}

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

test("uses the local picker and one availability check when a product is disabled", async ({
	page,
}) => {
	let checks = 0;
	await page.route("**/api/media/guest-capability", (route) => {
		checks++;
		return route.fulfill({ json: { ...capability, disabledProducts: ["image-gpt-image-2"] } });
	});
	await page.goto("/");
	await page.locator("#landing-source-image").setInputFiles(pngFile("reference-source.png"));
	await expect.poll(() => checks).toBe(1);
	await expect(stage(page, "ready")).toBeVisible();
	await expect(page.locator('[data-test="landing-model-trigger"]')).toBeEnabled();
	await expect(page.locator('[data-test="landing-model-trigger"]')).not.toContainText(
		"GPT Image 2",
	);
	expect(checks).toBe(1);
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
		await expect(stage(page, "ready")).toBeVisible();
		expect(attempts).toBe(0);
		await page.locator("#landing-source-image").setInputFiles(pngFile("failed-availability.png"));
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

test("an enabled capability disabling every product fails closed", async ({ page }) => {
	await page.route("**/api/media/guest-capability", async (route) => {
		await route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({
				...capability,
				disabledProducts: disabledExcept(),
			}),
		});
	});

	await page.goto("/");
	await page.locator("#landing-source-image").setInputFiles(pngFile("no-products.png"));
	await expect(page.getByText(/generation is unavailable right now/i)).toBeVisible();
	await expect(stage(page, "failed")).toBeVisible();
	await expect(page.getByRole("group", { name: /image model/i })).toHaveCount(0);
	await expect(page.getByRole("button", { name: /check availability/i })).toBeEnabled();
	await expect(page.getByRole("button", { name: "Try one free edit", exact: true })).toHaveCount(0);
});

test("the public root exposes the image editor before authentication", async ({ page }) => {
	await page.goto("/");

	await expect(page).toHaveURL(/\/$/);
	await expect(page).toHaveTitle("AI Image Editor — Prompt Editing | EzImageAI");
	const canonical = await page.locator('link[rel="canonical"]').getAttribute("href");
	expect(canonical).not.toBeNull();
	expect(new URL(canonical!).origin).toBe(new URL(page.url()).origin);
	await expect(
		page.getByRole("heading", {
			level: 1,
			name: /ai image editor with a prompt/i,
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
		"image-tools",
		"models",
		"editing-ideas",
		"before-after",
		"quick-start",
		"examples",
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
		page.getByText(
			/sign in to use gpt image 2 with subscription credits, purchased credits or an eligible image pass/i,
		),
	).toBeVisible();
	await expect(page.locator("#landing-edit-prompt")).toHaveValue(photoStarters[0].prompt);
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
	const uploadGate = deferred<void>();
	const verificationGate = deferred<void>();

	const uploadRequested = deferred<void>();
	const verificationRequested = deferred<void>();
	const handoffRequested = deferred<void>();
	let uploadMetadata: Record<string, unknown> | undefined;
	let completionBody: Record<string, unknown> | undefined;
	let loginRequest: { url: string; method: string; body: string | null } | undefined;
	let uploadCount = 0;
	await page.route("**/api/media/guest-drafts/upload", async (route) => {
		uploadCount++;
		expect(route.request().method()).toBe("POST");
		uploadMetadata = JSON.parse(route.request().headers()["x-ezpic-upload"]!);
		uploadRequested.resolve();
		await uploadGate.promise;
		await route.fulfill({
			json: {
				status: "SEALED",
				assetId: "landing-asset",
				expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
			},
		});
	});
	await page.route("**/api/media/guest-drafts/upload-completions", async (route) => {
		completionBody = JSON.parse(route.request().postData() ?? "{}") as Record<string, unknown>;
		verificationRequested.resolve();
		await verificationGate.promise;
		await route.fulfill({
			json: { status: "READY", handoff: "LOGIN_REQUIRED" },
		});
	});
	await page.route(/\/login\?redirectTo=/, async (route) => {
		const request = route.request();
		loginRequest = { url: request.url(), method: request.method(), body: request.postData() };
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
	await uploadRequested.promise;
	await expect(stage(page, "ready")).toBeVisible();
	await page
		.getByRole("textbox", { name: "Edit instruction", exact: true })
		.fill("Preserve the product details");
	expect(uploadMetadata).toMatchObject({ productKey: "image-gpt-image-2" });

	await expect(page.getByRole("textbox", { name: "Edit instruction", exact: true })).toBeEnabled();
	await page.getByRole("button", { name: /continue/i }).click();
	await expect(stage(page, "preparing")).toBeVisible();
	uploadGate.resolve();

	await verificationRequested.promise;
	await expect(stage(page, "verifying")).toBeVisible();
	expect(uploadCount).toBe(1);
	expect(completionBody?.requestId).toBe(uploadMetadata?.requestId);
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
	expect(loginRequest).toEqual({
		method: "GET",
		body: null,
		url: new URL("/login?redirectTo=%2Fdraft%2Fcontinue", page.url()).href,
	});
	expect(completionBody).not.toHaveProperty("claimToken");
});

test("a retryable failure preserves the image, prompt, and selected model", async ({ page }) => {
	let attempts = 0;
	const secondAttempt = deferred<Record<string, unknown>>();
	await page.route("**/api/media/guest-drafts/upload", async (route) => {
		attempts += 1;
		if (route.request().headers()["x-ezpic-upload-status"] === "1") {
			await route.fulfill({ json: { status: "RETRY" } });
			return;
		}
		if (attempts > 1)
			secondAttempt.resolve(JSON.parse(route.request().headers()["x-ezpic-upload"]!));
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
	await page.route("**/api/media/guest-drafts/upload", async (route) => {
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

test("portrait previews leave drafts alone and reuse a chosen image across video mode", async ({
	page,
}) => {
	await page.goto("/#image-editor");
	const reel = page.locator("[data-portrait]");
	const apply = reel.getByRole("button", { name: "Use my photo" });
	await expect(apply).toBeEnabled();
	const prompt = page.locator("#image-editor [data-generator-panel=image] textarea").first();
	await prompt.fill("My own draft");
	const orbit = reel.getByRole("button", { name: "Orbit", exact: true });
	await orbit.press("ArrowRight");
	await expect(reel.getByRole("img", { name: /turquoise water/ })).toBeVisible();
	const original = reel.getByRole("button", { name: "Original", exact: true });
	await original.click();
	await expect(reel.getByRole("img", { name: /by the harbor/ })).toBeVisible();
	await original.click();
	await expect(prompt).toHaveValue("My own draft");
	const chooser = page.waitForEvent("filechooser");
	await apply.click();
	await (await chooser).setFiles(pngFile("private-portrait.png"));
	await expect(prompt).toHaveValue(/glowing jellyfish/);
	const photo = page.getByRole("img", { name: /preview of private-portrait/i });
	await expect(photo).toBeVisible();
	await page.locator('[data-generator-panel="image"] [data-generator-mode="video"]').click();
	await expect(page.locator('[data-generator-panel="video"]')).toBeVisible();
	await reel.getByRole("button", { name: "Crimson sky" }).click();
	await apply.click();
	await expect(prompt).toHaveValue(/Draw my portrait/);
	await expect(prompt).toBeFocused();
	await expect(photo).toBeVisible();
});

test("homepage previews keep the comparison keyboard operable and switch by wheel", async ({
	page,
	baseURL,
}) => {
	await page
		.context()
		.addCookies([{ name: "consent", value: "false", url: new URL("/", baseURL).href }]);
	await page.setViewportSize({ width: 1440, height: 970 });
	await page.goto("/");
	const dialog = page.locator("[data-test=homepage-showcase][data-showcase-enhanced]");
	await expect(dialog).toBeVisible();
	const slider = dialog.getByRole("slider", { name: "Drag to compare" });
	for (const [name, value] of [
		["Original", "0"],
		["Result", "100"],
		["Drag to compare", "50"],
	] as const) {
		const button = dialog.getByRole("button", { name, exact: true });
		await button.click();
		await expect(slider).toHaveValue(value);
		await expect(button).toHaveAttribute("aria-pressed", "true");
	}
	await slider.press("ArrowRight");
	await expect(slider).toHaveValue("51");
	await dialog.locator(".homepage-showcase-media").hover();
	await page.mouse.wheel(0, 110);
	await expect(dialog.getByRole("button", { name: "Animal twin" })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await dialog.getByRole("button", { name: "Animal twin" }).press("ArrowLeft");
	await expect(dialog.getByRole("button", { name: "Watercolor", exact: true })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(slider).toBeVisible();
});

test.describe("touch gestures on the homepage", () => {
	test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
	async function touchScreen(page: Page) {
		const cdp = await page.context().newCDPSession(page);
		return async (x: number, y: number, dx: number, dy: number) => {
			await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
			for (let i = 1; i <= 18; i++) {
				const t = (1 - Math.cos((Math.PI * i) / 18)) / 2;
				await cdp.send("Input.dispatchTouchEvent", {
					type: "touchMove",
					touchPoints: [{ x: x + dx * t, y: y + dy * t }],
				});
				await page.evaluate(() => new Promise<number>(requestAnimationFrame));
			}
			await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
		};
	}

	test("homepage previews distinguish product drags from vertical scrolling", async ({ page }) => {
		const swipe = await touchScreen(page);
		await page.goto("/#image-editor");
		await expect(page.locator("[data-portrait] button").last()).toBeEnabled();
		const frame = page.locator('[data-test="before-after-frame"]');
		const slider = frame.getByRole("slider");
		const value = async () => Number(await slider.inputValue());
		await frame.evaluate((el) =>
			scrollBy({ top: el.getBoundingClientRect().top - 395, behavior: "instant" }),
		);
		await expect.poll(value).toBeLessThan(40);
		await swipe(209, (await box(frame)).y + 178, 0, -206);
		await expect.poll(value).toBeGreaterThan(60);
		await swipe(206, (await box(frame)).y + 80, 0, 196);
		await expect.poll(value).toBeLessThan(45);
		await swipe(163, (await box(frame)).y + 120, 138, 0);
		await expect.poll(value).toBeGreaterThan(75);
		const manual = await slider.inputValue();
		await swipe(209, (await box(frame)).y + 178, 0, -142);
		await expect(slider).toHaveValue(manual);
	});

	test("homepage previews swipe vertically while portrait browsing swipes horizontally", async ({
		page,
		baseURL,
	}) => {
		await page
			.context()
			.addCookies([{ name: "consent", value: "false", url: new URL("/", baseURL).href }]);
		const swipe = await touchScreen(page);
		await page.goto("/");
		const dialog = page.locator("[data-test=homepage-showcase][data-showcase-enhanced]");
		await expect(dialog).toBeVisible();
		await expect(dialog.getByRole("slider")).toBeVisible();
		const media = dialog.locator(".homepage-showcase-media");
		const first = await box(media);
		await swipe(first.x + first.width * 0.55, first.y + first.height * 0.65, 0, -80);
		await expect(dialog.locator(".homepage-showcase-portrait")).toBeVisible();
		const second = await box(media);
		await swipe(second.x + second.width * 0.55, second.y + 38, 0, 100);
		await expect(dialog.getByRole("slider")).toBeVisible();
		await dialog.getByRole("button", { name: "Close previews" }).click();
		await expect(dialog).toBeHidden();
		const reel = page.locator("[data-portrait]");
		const rect = await box(reel);
		await swipe(rect.x + rect.width * 0.85, rect.y + rect.height * 0.55, -125, 2);
		await expect(reel.getByRole("img", { name: /turquoise water/ })).toBeVisible();
		await swipe(rect.x + rect.width * 0.8, rect.y + rect.height * 0.5, 0, -110);
		await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(15);
		await expect(reel).toHaveAttribute("data-look", "reef");
	});
});

test("homepage reduced motion keeps the product still until a manual edit", async ({ page }) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto("/#image-editor");
	const scene = page.locator("#before-after");
	const slider = scene.getByRole("slider");
	await scene.evaluate((el) => el.scrollIntoView({ block: "start" }));
	await expect(slider).toHaveValue("62");
	await slider.press("End");
	await expect(slider).toHaveValue("100");
	await slider.press("ArrowLeft");
	await expect(slider).toHaveValue("99");
});

test("the landing page scrolls through the product edit and respects manual comparison", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto("/#image-editor");
	const demo = page.getByRole("region", { name: "From catalog to campaign" });
	const comparison = demo.getByRole("slider", { name: "Drag to compare" });
	const scrollScene = async (top: number) =>
		demo.evaluate(
			(section, y) =>
				window.scrollBy({ top: section.getBoundingClientRect().top - y, behavior: "instant" }),
			top,
		);
	const percent = async () => Number(await comparison.inputValue());
	await page.locator("[data-portrait] button").last().waitFor();
	await scrollScene(525);
	await expect.poll(percent).toBeLessThan(40);
	await scrollScene(36);
	await expect.poll(percent).toBeGreaterThan(60);
	await scrollScene(350);
	await expect.poll(percent).toBeLessThan(55);
	await scrollScene(87);
	await expect(comparison).toBeVisible();
	const images = demo.locator("img");
	await expect(images).toHaveCount(2);
	await expect(images.first()).toHaveAttribute("src", /frames\/catalog-/);
	await expect(images.last()).toHaveAttribute("src", /frames\/ad-/);
	await expect
		.poll(() =>
			images.evaluateAll((nodes) =>
				nodes.every((node) => node instanceof HTMLImageElement && node.naturalWidth > 0),
			),
		)
		.toBe(true);
	await demo.getByRole("button", { name: "Original", exact: true }).click();
	await expect(comparison).toHaveValue("0");
	await demo.getByRole("button", { name: "Result", exact: true }).click();
	await expect(comparison).toHaveValue("100");
	await demo.getByRole("button", { name: "Compare", exact: true }).click();
	await expect(comparison).toHaveValue("62");
	await comparison.fill("36");
	await scrollScene(220);
	await comparison.press("ArrowRight");
	await expect(comparison).toHaveValue("37");
	await demo.getByRole("button", { name: "Use this prompt" }).click();
	const prompt = page.getByRole("textbox", { name: "Image prompt", exact: true });
	await expect(prompt).toHaveValue(/Suspend it above dark volcanic rock/);
	await expect(prompt).toBeFocused();
});

test("the landing page keeps image proportions and filters prompts by subject", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto("/#examples");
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
	const filters = gallery.locator(".showcase-filters");
	for (const [label, count] of [
		["Portraits", 3],
		["Illustration", 3],
		["Objects", 3],
		["All", 13],
		["Scenes", 4],
	] as const) {
		const control = filters.getByRole("button", { name: label, exact: true });
		await control.click();
		await expect(control).toHaveAttribute("aria-pressed", "true");
		await expect(gallery.locator("article:visible")).toHaveCount(count);
		if (count <= 4) {
			const row = gallery.locator("#prompt-gallery");
			const bounds = await row.boundingBox();
			const last = await row.locator("article:visible").last().boundingBox();
			expect(last!.x + last!.width).toBeCloseTo(bounds!.x + bounds!.width, 0);
		}
	}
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
		expect(Math.abs(sourceRect.y - promptRect.y)).toBeLessThan(1);
		expect(Math.abs(sourceRect.height - promptRect.height)).toBeLessThan(1);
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
	await page.goto("/#before-after");
	const slider = page.locator("#before-after").getByRole("slider", {
		name: /drag to compare/i,
	});
	await slider.focus();
	await expect(slider).toBeFocused();
	const frame = page.locator('[data-test="before-after-frame"]');
	await expect(frame).toBeVisible();
	expect(await frame.evaluate((element) => getComputedStyle(element).outlineStyle)).toBe("solid");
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
