import { gzipSync } from "node:zlib";

import { expect, type Page, test } from "@playwright/test";

import { addSessionCookieHint } from "./helpers/session-cookie";

// Browser-only fixtures: no account writes, checkout or provider requests leave this boundary.
async function mockCustomerReads(page: Page, signedIn = false) {
	if (signedIn) await addSessionCookieHint(page);
	const reads: string[] = [];
	await page.context().route("**/*", async (route) => {
		const url = new URL(route.request().url());
		if (!["127.0.0.1", "localhost"].includes(url.hostname)) return route.abort();
		const reply = (json: unknown) => route.fulfill({ json: { json } });
		if (!url.pathname.startsWith("/api/")) return route.continue();
		reads.push(url.pathname);
		if (url.pathname === "/api/auth/get-session")
			return route.fulfill({
				json: signedIn
					? {
							session: {
								id: "performance-session",
								userId: "performance-owner",
								token: "browser-fixture-only",
								expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
							},
							user: {
								id: "performance-owner",
								name: "Performance Reviewer",
								email: "performance@example.test",
								emailVerified: true,
								isAnonymous: false,
								onboardingComplete: true,
								role: "user",
								image: null,
							},
						}
					: null,
			});
		if (url.pathname === "/api/media/guest-capability")
			return route.fulfill({
				json: {
					version: "performance-fixture",
					enabled: false,
					reason: "disabled",
					disabledProducts: [],
				},
			});
		if (url.pathname === "/api/rpc/notifications/unreadCount") return reply({ count: 0 });
		if (url.pathname === "/api/rpc/notifications/getPreferences") return reply({ disabled: [] });
		if (url.pathname === "/api/rpc/payments/listPurchases") return reply([]);
		if (url.pathname === "/api/rpc/payments/getImagePassOffer") return reply({ available: true });
		if (url.pathname === "/api/rpc/media/getDailyCheckIn")
			return reply({
				day: new Date().toISOString().slice(0, 10),
				checkedIn: false,
				streakDays: 0,
				rewardCredits: 2,
			});
		if (url.pathname === "/api/rpc/media/listJobs" || url.pathname === "/api/rpc/media/listAssets")
			return reply({ items: [], nextCursor: null });
		if (url.pathname === "/api/rpc/media/getCreditAccount")
			return reply({ spendableCredits: "0", reservedCredits: "0" });
		if (
			url.pathname === "/api/auth/list-accounts" ||
			url.pathname === "/api/auth/list-sessions" ||
			url.pathname === "/api/auth/passkey/list-user-passkeys"
		)
			return route.fulfill({ json: [] });
		return route.fulfill({ status: 503 });
	});
	return reads;
}

function observeRoutePrefetches(page: Page) {
	const paths: string[] = [];
	page.on("request", (request) => {
		const headers = request.headers();
		if (headers["next-router-prefetch"] || headers["next-router-segment-prefetch"])
			paths.push(new URL(request.url()).pathname);
	});
	return paths;
}

function captureScripts(page: Page) {
	const scripts = new Map<string, { gzipBytes: number; source: string }>();
	const pending = new Set<Promise<void>>();
	page.on("response", (response) => {
		if (
			!response.url().includes("/_next/static/") ||
			!response.url().split("?")[0]?.endsWith(".js")
		)
			return;
		const request = response.body().then((body) => {
			scripts.set(new URL(response.url()).pathname, {
				gzipBytes: gzipSync(body).byteLength,
				source: body.toString(),
			});
		});
		pending.add(request);
		void request.finally(() => pending.delete(request)).catch(() => {});
	});
	return {
		scripts,
		async settle() {
			await Promise.all([...pending]);
		},
	};
}

for (const route of ["/", "/create"]) {
	test(`${route} does not prefetch other pages while picking a model or browsing plans`, async ({
		page,
	}) => {
		test.skip(
			process.env.E2E_USE_PRODUCTION_BUILD !== "true",
			"Next only prefetches in production",
		);
		await page.setViewportSize({ width: 1440, height: 900 });
		const reads = await mockCustomerReads(page);
		const preloads = observeRoutePrefetches(page);
		await page.goto(route);
		if (route === "/") {
			const showcase = page.locator('[data-test="homepage-showcase"]');
			await expect(showcase).toBeVisible();
			await showcase.getByRole("button", { name: "Close previews", exact: true }).click();
		}
		const model = page.locator('[data-test="landing-model-trigger"]');
		await model.click();
		await expect(page.getByRole("button", { name: "Seedream", exact: true })).toBeVisible();
		await page.keyboard.press("Escape");
		const upgrade = page.locator('[data-test="header-upgrade"]');
		await expect(upgrade).toHaveAttribute("href", "/pricing?plan=ultimate&interval=year");
		await upgrade.click();
		await expect(page.locator(".studio-upgrade-dialog")).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page.locator(".studio-upgrade-dialog")).toBeHidden();
		for (const selector of ["#how-it-works", "#pricing", "footer"]) {
			const section = page.locator(selector).last();
			await section.scrollIntoViewIfNeeded();
			await expect(section).toBeInViewport();
		}
		await expect(page.locator("#pricing a[href^='/pricing?plan=']").first()).toBeAttached();
		expect(preloads).toEqual([]);
		expect(reads).not.toContain("/api/auth/get-session");
		expect(reads).not.toContain("/api/media/guest-capability");
		await expect(page).toHaveURL((url) => url.pathname === route);
	});
}

for (const [path, destinations] of [
	["/blog/sheru-bhai-ai-photo", ["/blog", "/blog?category=photo-ideas"]],
	[
		"/blog/ai-image-editing-prompts",
		[
			"/blog/1980s-ai-photo?preset=studio-portrait&source=ai-image-editing-prompts",
			"/blog/1980s-ai-photo?source=ai-image-editing-prompts",
		],
	],
	["/image-pass", ["/signup?redirectTo=%2Fimage-pass", "/create"]],
] as const) {
	test(`${path} keeps editor links usable without prefetching their destinations`, async ({
		page,
	}) => {
		test.skip(
			process.env.E2E_USE_PRODUCTION_BUILD !== "true",
			"Next only prefetches in production",
		);
		await page.setViewportSize({ width: 390, height: 844 });
		await mockCustomerReads(page);
		const preloads = observeRoutePrefetches(page);
		await page.goto(path);
		for (const href of destinations) {
			const link = page.locator(`a[href="${href}"]:visible`).last();
			await expect(link).toBeVisible();
			await link.scrollIntoViewIfNeeded();
			await expect(link).toBeInViewport();
			await link.focus();
		}
		await page.waitForLoadState("networkidle");
		expect(preloads).toEqual([]);
		await expect(page).toHaveURL(path);
	});
}

test("rejects unsupported and empty files locally before checking a guest trial", async ({
	page,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const reads = await mockCustomerReads(page);
	await page.goto("/create");
	const picker = page.locator("#landing-source-image");
	await expect(page.locator('[data-test="landing-model-trigger"]')).toBeVisible();
	await picker.setInputFiles({ name: "empty.png", mimeType: "image/png", buffer: Buffer.alloc(0) });
	await expect(picker).toHaveAttribute("aria-invalid", "true");
	const error = page.locator('[data-test="landing-source-panel"] [role="alert"]');
	await expect(error).toBeVisible();
	const previous = await error.innerText();
	await picker.setInputFiles({
		name: "other.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("no image"),
	});
	await expect(error).not.toHaveText(previous);
	expect(reads).not.toContain("/api/media/guest-capability");
	expect(reads).not.toContain("/api/media/guest-drafts/upload");
});

test("history panel production resources and editor continuity", async ({ page }, testInfo) => {
	test.skip(process.env.E2E_USE_PRODUCTION_BUILD !== "true", "Checks actual production chunks");
	await page.setViewportSize({ width: 1440, height: 1000 });
	await mockCustomerReads(page, true);
	const capture = captureScripts(page);
	await page.goto("/create");
	const historyLink = page.locator('.studio-sidebar a[href="/history"]');
	await expect(historyLink).toBeVisible();
	await expect(page.getByRole("button", { name: "Image", exact: true })).toBeVisible();
	await capture.settle();
	const initial = new Set(capture.scripts.keys());
	await historyLink.click();
	const panel = page.getByRole("region", { name: "Your history", exact: true });
	await expect(panel).toBeVisible();
	await expect(panel.getByText("No creations match this filter.")).toBeVisible();
	await capture.settle();
	const additional = [...capture.scripts].filter(([url]) => !initial.has(url));
	const summary = {
		panel: "history",
		addedScriptCount: additional.length,
		addedJavaScriptGzipBytes: additional.reduce((total, [, value]) => total + value.gzipBytes, 0),
		scripts: additional.map(([url, { gzipBytes }]) => ({ url, gzipBytes })),
	};
	console.log("Customer panel resources:", JSON.stringify(summary));
	await testInfo.attach("history-panel-resources.json", {
		body: JSON.stringify(summary, null, 2),
		contentType: "application/json",
	});
	expect(
		summary.addedJavaScriptGzipBytes,
		"A history list must not download every account panel",
	).toBeLessThan(32 * 1024);
	const addedSource = additional.map(([, value]) => value.source).join("\n");
	expect(addedSource).not.toContain("createCreditPackCheckout");
	expect(addedSource).not.toContain("startRegistration");
	await panel.getByRole("button", { name: /close/i }).click();
	await expect(panel).toBeHidden();
	await expect(page.getByRole("button", { name: "Image", exact: true })).toBeVisible();
	await expect(page).toHaveURL(/\/create$/);
});

test("history filters stay in the composer and never preload private job routes", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 1000 });
	await mockCustomerReads(page, true);
	const preloads: string[] = [];
	page.on("request", (request) => {
		const { pathname } = new URL(request.url());
		if (pathname.startsWith("/history/") || pathname === "/api/rpc/media/getJob")
			preloads.push(pathname);
	});
	const rows = Array.from({ length: 20 }, (_, index) => ({
		id: `history-test-${index}`,
		productKey: "image-gpt-image-2",
		skuKey: "gpt-image-2-1k",
		aspectRatio: "1:1",
		outputCount: 1,
		createdAt: "2026-11-01T00:00:00.000Z",
		status: "SUCCEEDED",
		version: 1,
		creditsReserved: "5",
		creditsCharged: "5",
		creditsReleased: "0",
		fundingSource: "CREDITS",
	}));
	await page.route("**/api/rpc/media/listJobs", (route) => {
		const { status } = route.request().postDataJSON().json;
		return route.fulfill({
			json: { json: { items: status === "failed" ? [] : rows, nextCursor: null } },
		});
	});
	await page.goto("/create");
	await page.locator('.studio-sidebar a[href="/history"]').click();
	const panel = page.locator(".studio-panel");
	await expect(panel).toHaveRole("region");
	await expect(panel).toHaveAccessibleName("Your history");
	const links = panel.locator('a[href^="/history/"]');
	await expect(links).toHaveCount(rows.length);
	await links.first().hover();
	await links.last().scrollIntoViewIfNeeded();
	const filter = panel.getByRole("combobox", { name: "Filter creations" });
	await filter.selectOption("failed");
	await expect(panel.getByText("No creations match this filter.")).toBeVisible();
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(panel).toHaveRole("dialog");
	await expect(panel).toHaveAccessibleName("Your history");
	await expect(filter).toHaveValue("failed");
	await filter.selectOption("all");
	await expect(links).toHaveCount(rows.length);
	await expect(links.first()).toHaveAttribute("href", "/history/history-test-0");
	await expect(page).toHaveURL(/\/create$/);
	expect(preloads).toEqual([]);
});

for (const route of ["/login", "/pricing"]) {
	test(`${route} initial production resources`, async ({ page }, testInfo) => {
		test.skip(process.env.E2E_USE_PRODUCTION_BUILD !== "true", "Checks actual production chunks");
		await mockCustomerReads(page);
		const capture = captureScripts(page);
		await page.goto(route);
		if (route === "/login") await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
		else await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
		await capture.settle();
		const summary = {
			route,
			scriptCount: capture.scripts.size,
			javaScriptGzipBytes: [...capture.scripts.values()].reduce(
				(total, value) => total + value.gzipBytes,
				0,
			),
			scripts: [...capture.scripts].map(([url, { gzipBytes }]) => ({ url, gzipBytes })),
		};
		console.log("Customer page resources:", JSON.stringify(summary));
		await testInfo.attach(`${route.slice(1)}-resources.json`, {
			body: JSON.stringify(summary, null, 2),
			contentType: "application/json",
		});
		if (route === "/login") {
			const initialSource = [...capture.scripts.values()].map(({ source }) => source).join("\n");
			expect(initialSource, "WebAuthn should load on authentication intent").not.toContain(
				"WebAuthn",
			);
		}
	});
}

test("panel intent preloads code without reading private history", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 1000 });
	const reads = await mockCustomerReads(page, true);
	const capture = captureScripts(page);
	await page.goto("/create");
	const historyLink = page.locator('.studio-sidebar a[href="/history"]');
	await expect(historyLink).toBeVisible();
	await capture.settle();
	const scriptCount = capture.scripts.size;
	await historyLink.focus();
	// Wait for intent-triggered static chunks, without activating a private view.
	await expect.poll(() => capture.scripts.size).toBeGreaterThan(scriptCount);
	await capture.settle();
	const historyCalls = () => reads.filter((url) => url === "/api/rpc/media/listJobs");
	await expect.poll(async () => page.locator(".studio-panel").count()).toBe(0);
	expect(historyCalls()).toHaveLength(0);
	await historyLink.press("Enter");
	await expect(page.getByText("No creations match this filter.")).toBeVisible();
	expect(historyCalls()).toHaveLength(1);
});

test("slow panel code can be closed without losing the draft or reopening later", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 1000 });
	await mockCustomerReads(page, true);
	await page.goto("/create");
	await page.getByRole("textbox", { name: "Image prompt", exact: true }).fill("Keep this draft");
	const historyLink = page.locator('.studio-sidebar a[href="/history"]');
	await expect(historyLink).toBeVisible();
	let release!: () => void;
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	let delayed = 0;
	await page.route("**/_next/static/chunks/*.js", async (route) => {
		delayed++;
		await pending;
		await route.continue();
	});
	try {
		await historyLink.click();
		const panel = page.getByRole("region", { name: "Your history", exact: true });
		await expect(panel.getByRole("status")).toBeVisible();
		await expect.poll(() => delayed).toBeGreaterThan(0);
		await panel.getByRole("button", { name: /close/i }).click();
		await expect(panel).toBeHidden();
		await expect(page.getByRole("textbox", { name: "Image prompt", exact: true })).toHaveValue(
			"Keep this draft",
		);
		release();
		await page.locator('.studio-sidebar a[href="/assets"]').click();
		const assets = page.getByRole("region", { name: "Your assets", exact: true });
		await expect(assets.getByText("No image assets yet.")).toBeVisible();
		await expect(panel).toHaveCount(0);
	} finally {
		release();
	}
});

test("failed panel code has an explicit retry and keeps the editor usable", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 1000 });
	await mockCustomerReads(page, true);
	await page.goto("/create");
	const historyLink = page.locator('.studio-sidebar a[href="/history"]');
	await expect(historyLink).toBeVisible();
	let fail = true;
	await page.route("**/_next/static/chunks/*.js", (route) =>
		fail ? route.abort("failed") : route.continue(),
	);
	await historyLink.click();
	const panel = page.getByRole("region", { name: "Your history", exact: true });
	await expect(panel.getByRole("alert")).toBeVisible();
	fail = false;
	await panel.getByRole("button", { name: /retry|try again/i }).click();
	await expect(panel.getByText("No creations match this filter.")).toBeVisible();
	await panel.getByRole("button", { name: /close/i }).click();
	await expect(page.getByRole("textbox", { name: "Image prompt", exact: true })).toBeEditable();
});

test("feedback code loading can be canceled and the dialog can open afterwards", async ({
	page,
}) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await mockCustomerReads(page);
	await page.goto("/create");
	const trigger = page
		.locator('[data-test="feedback-reward-entry"]')
		.getByRole("button", { name: /^Feedback rewards/ });
	await expect(trigger).toBeVisible();
	let release!: () => void;
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/_next/static/chunks/*.js", async (route) => {
		await pending;
		await route.continue();
	});
	try {
		await trigger.click();
		await expect(trigger).toHaveAttribute("aria-busy", "true");
		await expect(page.getByRole("button", { name: "Close panel", exact: true })).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(trigger).toHaveAttribute("aria-expanded", "false");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		release();
		await trigger.click();
		await expect(page.getByRole("dialog")).toBeVisible();
	} finally {
		release();
	}
});

test("account panels switch independently while the editor draft stays mounted", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 1000 });
	await mockCustomerReads(page, true);
	await page.goto("/create");
	const prompt = page.getByRole("textbox", { name: "Image prompt", exact: true });
	await prompt.fill("Keep the account panel draft");
	const preloads = observeRoutePrefetches(page);
	await page.locator(".studio-sidebar").getByRole("button", { name: "User menu" }).click();
	await expect(page.locator('[data-studio-menu] a[href="/docs"]')).toBeVisible();
	await expect(page.locator('[data-studio-menu] a[href="/"]')).toBeVisible();
	await page.getByRole("menuitem", { name: "Account settings" }).click();
	let panel = page.getByRole("region", { name: "Account settings", exact: true });
	await expect(panel.getByText("Your name", { exact: true })).toBeVisible();
	expect(preloads).toEqual([]);
	await panel.getByRole("button", { name: "Login & security", exact: true }).click();
	panel = page.getByRole("region", { name: "Login & security", exact: true });
	await expect(panel.getByText("Active sessions", { exact: true })).toBeVisible();
	await panel.getByRole("button", { name: "Notifications", exact: true }).click();
	panel = page.getByRole("region", { name: "Notifications", exact: true });
	await expect(panel.getByRole("table").first()).toBeVisible();
	await page.locator(".studio-credit-link").click();
	panel = page.getByRole("region", { name: "Credits & billing", exact: true });
	await expect(panel.getByRole("button", { name: "Claim 2 credits" })).toBeVisible();
	await expect(panel.getByText("Change your plan", { exact: true })).toBeVisible();
	await panel.getByRole("button", { name: /close/i }).click();
	await page.locator(".studio-sidebar").getByRole("button", { name: "User menu" }).click();
	await page.getByRole("menuitem", { name: "Daily check-in" }).click();
	await expect(panel.getByRole("button", { name: "Claim 2 credits" })).toBeVisible();
	await panel.getByRole("button", { name: /close/i }).click();
	await expect(prompt).toHaveValue("Keep the account panel draft");
	await expect(page).toHaveURL(/\/create$/);
});
