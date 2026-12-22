import { expect, test, type Page } from "@playwright/test";
import { CREDIT_PACK_KEYS } from "@repo/config/client";

import { captureConsentedGrowthEvents, captureStarterEvents } from "./growth-events";
import { addSessionCookieHint } from "./helpers/session-cookie";

const pendingCheckoutFixture = {
	id: "pending-1",
	provider: "paypal",
	planId: "creator",
	interval: "year",
	status: "PENDING",
	canResume: true,
	canChange: false,
	waitUntil: null,
	checkedAt: null,
};

type BillingFixtures = {
	registered?: boolean;
	pending?: boolean;
	unavailable?: boolean;
	subscribed?: boolean;
	loseCheckInResponse?: boolean;
};

async function mockBilling(page: Page, options: BillingFixtures = {}) {
	if (options.registered !== false) await addSessionCookieHint(page);
	let checkedIn = false;
	const checkInDay = new Date().toISOString().slice(0, 10);
	await page.context().addCookies([
		{
			name: "consent",
			value: "false",
			url: process.env.NEXT_PUBLIC_SAAS_URL ?? "http://localhost:3000",
		},
	]);
	await page.route("**/api/auth/get-session**", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: JSON.stringify(
				options.registered === false
					? null
					: {
							session: {
								id: "checkout-ui-session",
								userId: "checkout-ui-user",
								expiresAt: "2099-01-01T00:00:00.000Z",
							},
							user: {
								id: "checkout-ui-user",
								name: "Preview Creator",
								email: "checkout-ui@example.invalid",
								role: "user",
								emailVerified: true,
								onboardingComplete: true,
								isAnonymous: false,
							},
						},
			),
		}),
	);
	await page.route("**/api/rpc/**", async (route) => {
		const path = new URL(route.request().url()).pathname;
		let json: unknown;
		if (path.endsWith("getCreditAccount"))
			json = {
				spendableCredits: checkedIn ? "1254" : "1250",
				reservedCredits: "0",
				creditDebt: "0",
				version: 1,
			};
		else if (path.endsWith("getDailyCheckIn") || path.endsWith("claimDailyCheckIn")) {
			if (path.endsWith("claimDailyCheckIn")) {
				checkedIn = true;
				if (options.loseCheckInResponse) return route.abort();
			}
			json = { day: checkInDay, checkedIn, streakDays: checkedIn ? 3 : 2, rewardCredits: 4 };
		} else if (path.endsWith("getCreditPackProviderAvailability")) {
			json = {
				providers: options.unavailable
					? []
					: CREDIT_PACK_KEYS.flatMap((packKey) =>
							["paypal", "waffo"].map((name) => ({ packKey, name })),
						),
			};
		} else if (path.endsWith("getProviderAvailability"))
			json = {
				providers: options.unavailable
					? []
					: [
							{ name: "paypal", capabilities: { checkout: true } },
							{ name: "waffo", capabilities: { checkout: true } },
						],
			};
		else if (path.endsWith("listPurchases"))
			json = options.subscribed
				? [
						{
							id: "existing",
							productKind: "PLAN",
							type: "SUBSCRIPTION",
							provider: "paypal",
							status: "active",
							planId: "creator",
							planPrice: { type: "subscription", amount: 19, currency: "USD", interval: "month" },
							isEffectiveSubscription: true,
							subscription: { cancelAtPeriodEnd: false, currentPeriodEnd: null },
						},
					]
				: [];
		else if (path.endsWith("getPendingSubscriptionCheckout"))
			json = options.pending ? pendingCheckoutFixture : null;
		else if (path.endsWith("unreadCount")) json = { count: 0 };
		else if (path.endsWith("createCheckoutLink") || path.endsWith("createCreditPackCheckout"))
			throw new Error("Test must intercept checkout; never call a real payment provider");
		else
			return route.fulfill({
				status: 200,
				contentType: "application/json",
				body: JSON.stringify({ json: [] }),
			});
		await route.fulfill({ contentType: "application/json", body: JSON.stringify({ json }) });
	});
	await page.route("**/api/media/guest-capability", (route) =>
		route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({
				version: "v1",
				enabled: false,
				disabledProducts: [],
				reason: "GUEST_ENVIRONMENT_DISABLED",
			}),
		}),
	);
}

test("a verified account can earn in an excluded region without sharing its draft", async ({
	page,
}) => {
	await mockBilling(page);
	await page.setViewportSize({ width: 320, height: 640 });
	let completed = 0,
		links = 0,
		daily = 0;
	let claimed = false;
	await page.addInitScript(() => {
		Object.defineProperty(navigator, "clipboard", {
			value: {
				writeText: async () => {
					throw new Error("denied");
				},
			},
		});
		Object.defineProperty(navigator, "share", {
			value: async (data: ShareData) => {
				(window as Window & { sharedInvite?: ShareData }).sharedInvite = data;
				throw new DOMException("Canceled", "AbortError");
			},
		});
	});
	await page.route("**/api/rpc/media/*", async (route) => {
		const url = new URL(route.request().url());
		const path = url.pathname.split("/").at(-1);
		let json: unknown;
		if (path === "getCreditAccount")
			json = {
				spendableCredits: String((claimed ? 2 : 0) + 5 * completed),
				reservedCredits: "0",
				creditDebt: "0",
				version: 1,
			};
		else if (path === "getDailyCheckIn" || path === "claimDailyCheckIn") {
			if (path === "claimDailyCheckIn") {
				claimed = true;
				daily++;
			}
			json = {
				day: new Date().toISOString().slice(0, 10),
				checkedIn: claimed,
				streakDays: claimed ? 1 : 0,
				rewardCredits: 2,
				loginAllowance: "excluded",
			};
		} else if (path === "getInviteRewards" || path === "createInviteLink") {
			const issue = path === "createInviteLink";
			if (issue) links++;
			json = {
				completed,
				rewardCredits: 5,
				limit: 5,
				link: issue ? url.origin + "/api/rewards/invite?code=" + "a".repeat(32) : null,
			};
		} else return route.fallback();
		return route.fulfill({ json: { json } });
	});
	await page.goto("/pricing");
	const earn = page.locator('[data-test="header-rewards"]');
	await expect(earn).toBeInViewport();
	await earn.click();
	const dialog = page.getByRole("dialog", { name: "Earn credits" });
	const details = dialog.locator("summary").filter({ hasText: "Reward details" });
	await expect(dialog.getByText(/welcome bonus isn’t available/)).toBeHidden();
	await expect(dialog.getByRole("button", { name: "Get my invite link" })).toBeInViewport({
		ratio: 1,
	});
	await details.click();
	await expect(dialog.getByText(/welcome bonus isn’t available/)).toBeVisible();
	await expect(dialog.getByText(/within 7 days/)).toBeVisible();
	await expect(dialog.getByText(/00:00 UTC/)).toBeVisible();
	await details.click();
	await expect(dialog.getByText("0 credits available")).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Claim 2 credits" })).toBeInViewport();
	await expect(dialog.getByRole("button", { name: "Get my invite link" })).toBeEnabled();
	expect(links).toBe(0);
	await dialog.getByRole("button", { name: "Claim 2 credits" }).click();
	await expect(dialog.getByText("2 credits available")).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Claimed 2 credits" })).toBeDisabled();
	await dialog.getByRole("button", { name: "Get my invite link" }).click();
	await dialog.getByRole("button", { name: "Share", exact: true }).click();
	expect(
		await page.evaluate(() => (window as Window & { sharedInvite?: ShareData }).sharedInvite),
	).toEqual({ url: new URL(page.url()).origin + "/api/rewards/invite?code=" + "a".repeat(32) });
	await expect(dialog.getByText(/manually/)).not.toBeVisible();
	await dialog.getByRole("button", { name: "Copy link" }).click();
	await expect(dialog.getByText(/manually/)).toBeVisible();
	await expect(dialog.getByRole("textbox")).toBeFocused();
	expect(links).toBe(1);
	expect(daily).toBe(1);
	await expect(dialog.getByText("0/5")).toBeVisible();
	completed = 5;
	await dialog.getByRole("button", { name: "Refresh invitation count" }).click();
	await expect(dialog.getByText("27 credits available")).toBeVisible();
	await expect(dialog.getByText("5/5")).toBeVisible();
	await expect(dialog.getByRole("textbox")).toHaveCount(0);
	await expect(dialog.getByText(/all your invitation rewards/)).toBeVisible();
	expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
	await page.keyboard.press("Escape");
	await expect(dialog).not.toBeVisible();
});

test("daily check-in from the header awards the third-day bonus and refreshes the balance", async ({
	page,
}) => {
	await mockBilling(page);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/pricing");
	const credits = page.locator('[data-test="header-credits"]');
	await expect(credits).toHaveText("1,250");
	let dailyReads = 0;
	page.on("request", (request) => {
		if (new URL(request.url()).pathname.endsWith("/getDailyCheckIn")) dailyReads++;
	});
	await credits.click();
	const card = page.getByRole("region", { name: "Daily check-in", exact: true });
	await expect(card.getByText("2 days in a row")).toBeVisible();
	const claim = card.getByRole("button", { name: "Claim 4 credits" });
	await expect(claim).toBeInViewport();
	const posted = page.waitForRequest((request) =>
		new URL(request.url()).pathname.endsWith("/claimDailyCheckIn"),
	);
	await claim.click();
	expect((await posted).postDataJSON().json).toEqual({
		expectedOwnerId: "checkout-ui-user",
		day: new Date().toISOString().slice(0, 10),
	});
	await expect(card.getByText("3 days in a row")).toBeVisible();
	await expect(card.getByRole("button", { name: "Claimed 4 credits" })).toBeDisabled();
	await page.keyboard.press("Escape");
	await expect(credits).toHaveText("1,254");
	expect(dailyReads).toBe(1);
	await page.reload();
	await credits.click();
	await expect(card.getByRole("button", { name: "Claimed 4 credits" })).toBeDisabled();
});

test("a lost check-in response refreshes the receipt and balance without a second grant", async ({
	page,
}) => {
	await mockBilling(page, { loseCheckInResponse: true });
	const requests: string[] = [];
	page.on("request", (request) => {
		const name = new URL(request.url()).pathname.split("/").pop();
		if (name === "getDailyCheckIn" || name === "claimDailyCheckIn") requests.push(name);
	});
	await page.goto("/pricing");
	const credits = page.locator('[data-test="header-credits"]');
	await expect(credits).toHaveText("1,250");
	await credits.click();
	await page.getByRole("button", { name: "Claim 4 credits" }).click();
	await expect(page.getByRole("button", { name: "Claimed 4 credits" })).toBeDisabled();
	await page.keyboard.press("Escape");
	await expect(credits).toHaveText("1,254");
	expect(requests).toEqual(["getDailyCheckIn", "claimDailyCheckIn", "getDailyCheckIn"]);
});

async function dismissHomepagePreviewWhenNeeded(page: Page) {
	const preview = page.locator('[data-test="homepage-showcase"]');
	await page.addLocatorHandler(preview, () => preview.locator("[data-showcase-close]").click());
}

test("header shows real available credits and opens the upgrade picker at desktop and mobile widths", async ({
	page,
}) => {
	test.setTimeout(120_000);
	await mockBilling(page);
	await dismissHomepagePreviewWhenNeeded(page);
	await page.goto("/");
	await expect(page.locator('[data-test="header-credits"]')).toHaveText("1,250");
	for (const viewport of [
		{ width: 1440, height: 900 },
		{ width: 1280, height: 720 },
		{ width: 1024, height: 768 },
		{ width: 768, height: 900 },
		{ width: 390, height: 844 },
		{ width: 320, height: 720 },
	]) {
		const { width } = viewport;
		await page.setViewportSize(viewport);
		const compact = width <= 1200;
		const drawer = page.locator('[data-test="header-navigation-drawer"]');
		if (compact) await page.locator('[data-test="header-navigation-trigger"]').click();
		const actions = compact ? drawer : page.getByRole("banner");
		const upgrade = actions.locator('[data-test="header-upgrade"]');
		await expect(upgrade).toBeVisible();
		await expect(actions.getByRole("button", { name: "Language", exact: true })).toBeVisible();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true,
		);
		await page.screenshot({ path: test.info().outputPath(`header-${width}.png`) });
		await upgrade.click();
		if (compact) await expect(drawer).not.toBeVisible();
		const dialog = page.getByRole("dialog");
		await expect(dialog).toBeVisible();
		await expect(dialog.locator('input[value="ultimate"]')).toBeChecked();
		await expect(dialog.locator('[data-test="subscription-checkout"]')).toBeEnabled();
		await expect(dialog.locator('[data-test="subscription-checkout"]')).toBeInViewport({
			ratio: 1,
		});
		await expect(dialog.locator('[data-test="checkout-selection"]')).toHaveText(
			"Ultimate$294.00/year",
		);
		await expect
			.poll(() => dialog.evaluate((element) => element.scrollWidth <= element.clientWidth))
			.toBe(true);
		await expect
			.poll(() =>
				dialog.evaluate(
					(element) =>
						element.getAnimations().filter((animation) => animation.playState === "running").length,
				),
			)
			.toBe(0);
		await page.screenshot({ path: test.info().outputPath(`upgrade-${width}.png`) });
		if (width < 480) {
			await dialog.locator('input[value="studio"]').check();
			await expect(dialog.locator('input[value="studio"]')).toBeChecked();
			await expect(dialog.locator('[data-test="checkout-selection"]')).toHaveText(
				"Max$474.00/year",
			);
			await expect(dialog.locator('[data-test="subscription-checkout"]')).toBeInViewport();
		}
		await page.keyboard.press("Escape");
		await expect(dialog).not.toBeVisible();
	}
	await page.locator('[data-test="header-credits"]').click();
	await expect(
		page.getByRole("dialog").getByRole("button", { name: "Credit Packs", exact: true }).first(),
	).toHaveAttribute("aria-pressed", "true");
	await expect
		.poll(() =>
			page
				.getByRole("dialog")
				.evaluate(
					(element) =>
						element.getAnimations().filter((animation) => animation.playState === "running").length,
				),
		)
		.toBe(0);
	for (const width of [1440, 390, 320]) {
		await page.setViewportSize({ width, height: 900 });
		await expect
			.poll(() =>
				page.getByRole("dialog").evaluate((element) => element.scrollWidth <= element.clientWidth),
			)
			.toBe(true);
		await page.screenshot({ path: test.info().outputPath(`credit-packs-${width}.png`) });
	}
});

test("guest sign-in preserves the selected plan and interval", async ({ page }) => {
	await mockBilling(page, { registered: false });
	let protectedLookups = 0;
	await page.route("**/api/rpc/payments/getProviderAvailability**", (route) => {
		protectedLookups++;
		return route.fulfill({
			status: 401,
			contentType: "application/json",
			body: JSON.stringify({
				json: { code: "UNAUTHORIZED", status: 401, message: "Unauthorized" },
			}),
		});
	});
	await page.goto("/pricing?plan=studio&interval=month");
	await page.getByRole("dialog").getByRole("button", { name: "Sign in to continue" }).click();
	await expect(page).toHaveURL(/\/login\?redirectTo=/);
	expect(new URL(page.url()).searchParams.get("redirectTo")).toBe(
		"/pricing?plan=studio&interval=month",
	);
	await expect(page.getByRole("dialog")).not.toBeVisible();
	await page.locator('input[name="email"]').fill("guest@example.com");
	await expect(page.locator('input[name="email"]')).toHaveValue("guest@example.com");
	expect(protectedLookups).toBe(0);
});

test("credit-pack payment locks every pack and restores retry after failure", async ({ page }) => {
	await mockBilling(page);
	let calls = 0;
	let release!: () => void;
	const responseGate = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/api/rpc/payments/createCreditPackCheckout", async (route) => {
		calls++;
		await responseGate;
		await route.fulfill({
			status: 503,
			contentType: "application/json",
			body: JSON.stringify({
				json: { code: "SERVICE_UNAVAILABLE", message: "Temporarily unavailable", status: 503 },
			}),
		});
	});
	await page.goto("/pricing?plan=ultimate&interval=year&view=credit-packs");
	const dialog = page.getByRole("dialog");
	const buttons = dialog.getByRole("button", { name: "Buy credits", exact: true });
	await expect(buttons).toHaveCount(4);
	await expect(buttons.first()).toBeEnabled();
	await buttons.first().evaluate((button: HTMLButtonElement) => {
		button.click();
		button.click();
	});
	await expect(dialog.getByRole("button", { name: "Preparing checkout…" })).toBeDisabled();
	await expect(buttons.last()).toBeDisabled();
	await expect(dialog.getByRole("button", { name: "Plans", exact: true })).toBeDisabled();
	await expect.poll(() => calls).toBe(1);
	release();
	await expect(buttons.first()).toBeEnabled();
	await expect(dialog.getByRole("alert")).toBeVisible();
});

async function expectFocusedStarter(page: Page) {
	const dialog = page.getByRole("dialog");
	await expect(dialog.locator('[data-plan-id="starter"]')).toBeVisible();
	await expect(dialog.locator('[data-test="checkout-selection"]')).toHaveText("Starter$9.90/month");
	await expect(dialog.locator('[data-test="starter-compare"]')).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Yearly", exact: true })).toBeHidden();
	await expect(dialog.locator('input[value="creator"]')).toBeHidden();
	await expect(dialog).toContainText(
		"Renews monthly until canceled. Unused credits expire each month.",
	);
}

test("Starter records each explicit click once with its entry and ignores automatic selections", async ({
	page,
	baseURL,
}) => {
	test.setTimeout(90_000);
	await mockBilling(page, { registered: false });
	await captureConsentedGrowthEvents(page);
	const { clicks, views, actions } = await captureStarterEvents(page, baseURL!);
	await page.goto("/");
	const offer = page.locator('[data-test="homepage-starter"]');
	await expect(offer).toBeInViewport({ ratio: 0.5 });
	await expect.poll(() => views).toEqual(["homepage_popup"]);
	expect(clicks).toHaveLength(0);
	await offer.click();
	const dialog = page.getByRole("dialog");
	const starter = dialog.locator('input[value="starter"]');
	await expectFocusedStarter(page);
	await expect.poll(() => clicks.length).toBe(1);
	expect(views).toEqual(["homepage_popup"]);
	await dialog.locator('[data-test="starter-compare"]').click();
	await dialog.getByRole("button", { name: "Yearly", exact: true }).click();
	await expect(starter).toHaveCount(0);
	await expect(dialog.locator('[data-test="subscription-checkout"]')).toHaveCount(0);
	await dialog.getByRole("button", { name: "Monthly", exact: true }).click();
	await expect(starter).toBeChecked();
	expect(clicks).toHaveLength(1);
	// Clicking an already selected label also dispatches a native radio click.
	await dialog
		.locator('[data-test="upgrade-plan-list"]')
		.getByText("Starter", { exact: true })
		.click();
	await expect.poll(() => clicks.length).toBe(2);
	await dialog.locator('input[value="creator"]').check();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	expect(clicks).toHaveLength(2);

	for (const [index, path] of ["/", "/pricing", "/create"].entries()) {
		if (path !== "/") await page.goto(path);
		await page.locator('[data-test="public-pricing-interval-month"]').click();
		await page
			.locator('#public-subscription-pricing [data-plan-id="starter"]')
			.getByRole("link")
			.click();
		await expectFocusedStarter(page);
		await expect.poll(() => clicks.length).toBe(3 + index);
	}
	expect(clicks.map(({ path, entry }) => [path, entry])).toEqual([
		["/", "homepage_popup"],
		["/", "plan_picker"],
		["/", "homepage_pricing"],
		["/pricing", "pricing_page"],
		["/create", "create_pricing"],
	]);
	expect(new Set(clicks.map(({ id }) => id)).size).toBe(5);
	expect(views.filter((entry) => entry === "homepage_popup")).toHaveLength(1);
	expect(actions).toEqual([]);
});

test("Starter counts a quick guest click as one view, one click and one sign-in request", async ({
	page,
	baseURL,
}) => {
	test.setTimeout(60_000);
	await mockBilling(page, { registered: false });
	await captureConsentedGrowthEvents(page);
	const { clicks, views, actions } = await captureStarterEvents(page, baseURL!);
	await page.goto("/");
	await page.locator('[data-test="homepage-starter"]').click();
	await expectFocusedStarter(page);
	await page.getByRole("dialog").getByRole("button", { name: "Sign in to continue" }).click();
	await expect(page).toHaveURL(/\/login\?redirectTo=/, { timeout: 20_000 });
	await expect.poll(() => actions).toEqual([["starter_sign_in_requested", "plan_picker"]]);
	expect(views).toEqual(["homepage_popup"]);
	expect(clicks.map(({ entry }) => entry)).toEqual(["homepage_popup"]);
});

test("Starter monthly shortcuts in yearly pricing and the plan picker wait for explicit payment", async ({
	page,
	baseURL,
}) => {
	test.setTimeout(60_000);
	await mockBilling(page);
	await captureConsentedGrowthEvents(page);
	const { clicks, actions } = await captureStarterEvents(page, baseURL!);
	const calls: unknown[] = [];
	const destination = new URL("/__e2e__/starter-checkout", baseURL).href;
	await page.route("**/api/rpc/payments/createCheckoutLink", async (route) => {
		calls.push(route.request().postDataJSON().json);
		await route.fulfill({ json: { json: { checkoutLink: destination } } });
	});
	await page.route(destination, (route) =>
		route.fulfill({ contentType: "text/html", body: "<h1>Mock Starter checkout</h1>" }),
	);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto("/pricing");
	await page.locator('[data-test="public-pricing-interval-year"]').click();
	await expect(page.locator('#public-subscription-pricing [data-plan-id="starter"]')).toHaveCount(
		0,
	);
	const shortcut = page.locator('[data-test="starter-monthly-shortcut"]');
	await expect(shortcut).toContainText("$9.90");
	await shortcut.click();
	await expectFocusedStarter(page);
	await expect.poll(() => clicks.map(({ entry }) => entry)).toEqual(["pricing_page"]);
	await page.keyboard.press("Escape");
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeHidden();

	await page.getByRole("banner").locator('[data-test="header-upgrade"]').click();
	await expect(dialog.locator('input[value="ultimate"]')).toBeChecked();
	await expect(dialog.locator('[data-test="checkout-selection"]')).toHaveText(
		"Ultimate$294.00/year",
	);
	await dialog.locator('[data-test="starter-picker-shortcut"]').click();
	await expectFocusedStarter(page);
	await expect
		.poll(() => clicks.map(({ entry }) => entry))
		.toEqual(["pricing_page", "plan_picker"]);
	const checkout = dialog.locator('[data-test="subscription-checkout"]');
	await expect(checkout).toBeEnabled();
	expect(calls).toEqual([]);
	expect(actions).toEqual([]);
	await checkout.click();
	await expect(page.getByRole("heading", { name: "Mock Starter checkout" })).toBeVisible();
	expect(calls).toEqual([expect.objectContaining({ planId: "starter", interval: "month" })]);
	await expect
		.poll(() => actions)
		.toEqual([
			["starter_checkout_requested", "plan_picker"],
			["starter_checkout_redirected", "plan_picker"],
		]);
	expect(clicks).toHaveLength(2);
});

test("Starter on the homepage opens a monthly checkout and keeps that choice through sign-in", async ({
	page,
	baseURL,
}) => {
	test.setTimeout(90_000);
	await mockBilling(page, { registered: false });
	const denied = await captureStarterEvents(page, baseURL!);
	await page.setViewportSize({ width: 360, height: 640 });
	await page.goto("/");
	const offer = page.locator('[data-test="homepage-starter"]');
	await expect(offer).toBeInViewport({ ratio: 1 });
	await expect(offer).toContainText("250 credits · $9.90/month");
	await expect(offer).toContainText("50 GPT Image 2 edits at 1K");
	await expect(offer).toContainText("Cancel anytime");
	await expect(offer).toHaveAttribute("href", "/pricing?plan=starter&interval=month");
	await page.screenshot({ path: test.info().outputPath("starter-mobile.png") });
	await offer.click();
	const dialog = page.getByRole("dialog");
	await expectFocusedStarter(page);
	await expect(dialog.locator('[data-test="subscription-checkout"]')).toBeInViewport({ ratio: 1 });
	await expect.poll(() => dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
	await dialog.getByRole("button", { name: "Sign in to continue" }).click();
	await expect(page).toHaveURL(/\/login\?redirectTo=/, { timeout: 20_000 });
	const destination = new URL(page.url()).searchParams.get("redirectTo");
	expect(destination).toBe("/pricing?plan=starter&interval=month");
	expect(denied).toEqual({ clicks: [], views: [], actions: [] });
	await page.unrouteAll({ behavior: "wait" });
	await mockBilling(page);
	await captureConsentedGrowthEvents(page);
	const restored = await captureStarterEvents(page, baseURL!);
	await page.goto(destination!);
	await expectFocusedStarter(page);
	await expect(dialog.locator('[data-test="subscription-checkout"]')).toBeEnabled();
	await expect
		.poll(() =>
			dialog.evaluate(
				(el) => el.getAnimations().filter((anim) => anim.playState === "running").length,
			),
		)
		.toBe(0);
	await expect(dialog.locator('[data-test="subscription-checkout"]')).toBeInViewport({ ratio: 1 });
	await page.screenshot({ path: test.info().outputPath("starter-checkout-mobile.png") });
	expect(restored.clicks).toHaveLength(0);
	expect(restored.actions).toEqual([]);
});

const starterTerms = {
	de: "Ungenutzte Credits verfallen monatlich.",
	fr: "Les crédits inutilisés expirent chaque mois.",
	es: "Los créditos sin usar caducan cada mes.",
};

for (const language of ["de", "fr", "es"] as const) {
	test("Starter retains the local price and language for " + language, async ({ page }) => {
		await mockBilling(page, { registered: false });
		await page.setViewportSize({ width: 320, height: 720 });
		await page.goto("/?lang=" + language);
		const offer = page.locator('[data-test="homepage-starter"]');
		await expect(offer).toBeInViewport({ ratio: 1 });
		await expect(offer).toContainText("250");
		await expect(offer).toContainText("9,90");
		await expect(offer).toContainText("50");
		await expect(offer).toHaveAttribute(
			"href",
			"/pricing?plan=starter&interval=month&lang=" + language,
		);
		await expect.poll(() => offer.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
		await page.screenshot({ path: test.info().outputPath("starter-" + language + ".png") });
		await offer.click();
		const dialog = page.getByRole("dialog");
		await expect(dialog.locator('[data-plan-id="starter"]')).toBeVisible();
		await expect(dialog.locator('[data-test="checkout-selection"]')).toContainText("9,90");
		await expect(dialog).toContainText(starterTerms[language]);
		await expect(dialog.locator('[data-test="starter-compare"]')).toBeVisible();
		await expect(dialog.locator('[data-test="subscription-checkout"]')).toBeInViewport({
			ratio: 1,
		});
	});
}

test("Starter only submits a monthly request after an explicit payment click", async ({
	page,
	baseURL,
}) => {
	await mockBilling(page);
	await captureConsentedGrowthEvents(page);
	const { clicks, actions } = await captureStarterEvents(page, baseURL!);
	const calls: unknown[] = [];
	await page.route("**/api/rpc/payments/createCheckoutLink", async (route) => {
		calls.push(route.request().postDataJSON().json);
		await route.fulfill({ status: 503, json: { error: "unavailable" } });
	});
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto("/");
	const offer = page.locator('[data-test="homepage-starter"]');
	await expect(offer).toBeInViewport({ ratio: 1 });
	await page.screenshot({ path: test.info().outputPath("starter-desktop.png") });
	await offer.click();
	const dialog = page.getByRole("dialog");
	const checkout = dialog.locator('[data-test="subscription-checkout"]');
	await expect(checkout).toBeEnabled();
	await expect(dialog.locator('[data-plan-id="starter"]')).toBeVisible();
	await expect(dialog.locator('[data-test="checkout-selection"]')).toHaveText("Starter$9.90/month");
	expect(calls).toEqual([]);
	await checkout.evaluate((button: HTMLButtonElement) => {
		button.click();
		button.click();
	});
	await expect(dialog.getByRole("alert")).toBeVisible();
	expect(calls).toEqual([expect.objectContaining({ planId: "starter", interval: "month" })]);
	await expect.poll(() => clicks.map(({ entry }) => entry)).toEqual(["homepage_popup"]);
	await expect
		.poll(() => actions)
		.toEqual([
			["starter_checkout_requested", "plan_picker"],
			["starter_checkout_failed", "plan_picker"],
		]);
});

for (const status of ["pending", "subscribed"] as const) {
	test("Starter is hidden for " + status + " accounts", async ({ page }) => {
		await mockBilling(page, { [status]: true });
		const loaded = Promise.all(
			["listPurchases", "getPendingSubscriptionCheckout"].map((path) =>
				page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/" + path)),
			),
		);
		await page.goto("/");
		await expect(page.locator('[data-test="homepage-showcase"]')).toBeVisible();
		await loaded;
		await expect(page.locator('[data-test="homepage-starter"]')).toHaveCount(0);
	});
}

test("a monthly plan goes straight to its selected checkout and rapid clicks send exactly one request", async ({
	page,
}) => {
	await mockBilling(page);
	let requests = 0;
	let payload: { json: { planId: string; interval: string; idempotencyKey: string } } | undefined;
	let release!: () => void;
	const responseGate = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/api/rpc/payments/createCheckoutLink", async (route) => {
		requests++;
		payload = route.request().postDataJSON();
		await responseGate;
		await route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({ json: { checkoutLink: "https://checkout.example.invalid/success" } }),
		});
	});
	await page.route("https://checkout.example.invalid/**", (route) =>
		route.fulfill({ contentType: "text/html", body: "<h1>Payment destination</h1>" }),
	);
	await dismissHomepagePreviewWhenNeeded(page);
	await page.goto("/");
	await page.locator('[data-test="public-pricing-interval-month"]').click();
	await page.locator('[data-plan-id="creator"] a').click();
	const dialog = page.getByRole("dialog");
	await expect(dialog.locator('input[value="creator"]')).toBeChecked();
	await expect(dialog.getByRole("button", { name: "Monthly", exact: true })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(page.locator(".studio-panel")).toHaveCount(0);
	const pay = dialog.locator('[data-test="subscription-checkout"]');
	await expect(pay).toBeEnabled();
	await expect(pay).toBeInViewport({ ratio: 1 });
	await expect
		.poll(() =>
			dialog.evaluate(
				(element) =>
					element.getAnimations().filter((animation) => animation.playState === "running").length,
			),
		)
		.toBe(0);
	await pay.evaluate((button: HTMLButtonElement) => {
		button.click();
		button.click();
		button.click();
	});
	await expect(pay).toBeDisabled();
	await expect(pay).toHaveText("Preparing checkout…");
	await expect(pay).toHaveAttribute("aria-busy", "true");
	await expect(dialog.getByRole("button", { name: "Yearly", exact: true })).toBeDisabled();
	await expect.poll(() => requests).toBe(1);
	expect(payload?.json).toMatchObject({ planId: "creator", interval: "month" });
	await page.screenshot({ path: test.info().outputPath("payment-processing.png") });
	release();
	await expect(page).toHaveURL("https://checkout.example.invalid/success");
	expect(requests).toBe(1);
});

test("failed checkout unlocks retry and reuses the same idempotency key", async ({ page }) => {
	await mockBilling(page);
	await page.setViewportSize({ width: 320, height: 720 });
	const keys: string[] = [];
	await page.route("**/api/rpc/payments/createCheckoutLink", async (route) => {
		keys.push(route.request().postDataJSON().json.idempotencyKey);
		await route.fulfill({
			status: 503,
			contentType: "application/json",
			body: JSON.stringify({
				json: { code: "SERVICE_UNAVAILABLE", message: "Temporarily unavailable", status: 503 },
			}),
		});
	});
	await page.goto("/pricing?plan=studio&interval=month");
	const dialog = page.getByRole("dialog");
	const pay = dialog.locator('[data-test="subscription-checkout"]');
	await expect(dialog.locator('input[value="studio"]')).toBeChecked();
	await pay.click();
	await expect(dialog.getByRole("alert")).toBeVisible();
	await expect(pay).toBeEnabled();
	await expect(dialog.getByRole("alert")).toBeInViewport({ ratio: 1 });
	await dialog.getByRole("button", { name: "Credit Packs", exact: true }).click();
	await dialog.getByRole("button", { name: "Plans", exact: true }).click();
	await expect(dialog.locator('input[value="studio"]')).toBeChecked();
	await pay.click();
	await expect.poll(() => keys.length).toBe(2);
	expect(keys[0]).toBeTruthy();
	expect(keys[1]).toBe(keys[0]);
});

test("Starter never presents another pending order as the selected monthly plan", async ({
	page,
}) => {
	await page.setViewportSize({ width: 360, height: 640 });
	await mockBilling(page, { pending: true });
	await page.goto("/pricing?plan=starter&interval=month");
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByRole("button", { name: "Resume checkout" })).toBeVisible();
	await expect(dialog).toContainText("Pro · Yearly · PayPal");
	await expect(dialog).not.toContainText("250 credits");
	await expect(
		dialog.locator(
			'[data-plan-id="starter"], [data-test="subscription-checkout"], [data-provider-selector]',
		),
	).toHaveCount(0);
});

test("unfinished checkout is resumed in place and blocks a second subscription", async ({
	page,
}) => {
	await mockBilling(page, { pending: true });
	const resumed: Array<{ checkoutIntentId: string }> = [];
	await page.route("**/api/rpc/payments/resumePendingSubscriptionCheckout", (route) => {
		resumed.push(route.request().postDataJSON().json);
		return route.fulfill({
			json: {
				json: { checkoutLink: new URL("/__e2e__/pending-checkout", page.url()).href },
			},
		});
	});
	await page.route("**/__e2e__/pending-checkout", (route) =>
		route.fulfill({ contentType: "text/html", body: "<h1>Mock pending checkout</h1>" }),
	);
	await page.goto("/pricing?plan=creator&interval=year");
	const dialog = page.getByRole("dialog");
	const resume = dialog.getByRole("button", { name: "Resume checkout", exact: true });
	await expect(resume).toBeVisible();
	await expect(dialog.locator('[data-test="subscription-checkout"]')).toHaveCount(0);
	expect(resumed).toEqual([]);
	await resume.click();
	await expect(page.getByRole("heading", { name: "Mock pending checkout" })).toBeVisible();
	expect(resumed).toEqual([{ checkoutIntentId: "pending-1" }]);
});

test("active subscribers see management and an unavailable channel never enables payment", async ({
	page,
}) => {
	await mockBilling(page, { subscribed: true });
	await page.goto("/pricing?plan=studio&interval=year");
	await expect(
		page.getByRole("dialog").getByRole("link", { name: "Credits & billing" }),
	).toBeVisible();
	await expect(page.getByRole("dialog").locator('[data-test="subscription-checkout"]')).toHaveCount(
		0,
	);
	await page.unrouteAll({ behavior: "wait" });
	await mockBilling(page, { unavailable: true });
	await page.reload();
	await expect(
		page.getByRole("dialog").locator('[data-test="subscription-checkout"]'),
	).toBeDisabled();
	await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
});

test("language selection updates public UI and uses translated canonical indexing", async ({
	page,
}) => {
	await mockBilling(page, { registered: false });
	await page.route("**/api/analytics/policy", (route) =>
		route.fulfill({ json: { requiresOptIn: true, privacySignal: false } }),
	);
	await page.route("**/api/analytics/traffic", (route) => route.fulfill({ status: 204 }));
	await page.goto("/");
	await dismissHomepagePreviewWhenNeeded(page);
	await page.getByRole("button", { name: "Language", exact: true }).click();
	await page.getByRole("menuitemradio", { name: "Deutsch", exact: true }).click();
	await page.waitForURL(/lang=de/);
	await expect(page.locator("html")).toHaveAttribute("lang", "de");
	await page.locator('[data-test="header-upgrade"]').click();
	await expect(page.getByRole("dialog")).toContainText("Mehr Raum für deine Ideen");
	await page.keyboard.press("Escape");
	const localized = await page.request.get("/?lang=de");
	expect(localized.headers()["x-robots-tag"]).toBeUndefined();
	expect(await localized.text()).toContain(
		`rel="canonical" href="${new URL("/?lang=de", test.info().project.use.baseURL).href}"`,
	);
	const english = await page.request.get("/");
	expect(english.headers()["x-robots-tag"]).toBeUndefined();
	expect(await english.text()).toContain('<html lang="en"');
});

test("Max stays fully visible and payment preferences remain selectable with an uncertain checkout", async ({
	page,
}) => {
	await mockBilling(page);
	let reads = 0;
	let refreshes = 0;
	await page.route("**/api/rpc/payments/getPendingSubscriptionCheckout**", (route) => {
		reads++;
		return route.fulfill({
			json: {
				json: {
					...pendingCheckoutFixture,
					id: "pending-waffo-123",
					provider: "waffo",
					status: "UNKNOWN",
					canResume: false,
				},
			},
		});
	});
	await page.route("**/api/rpc/payments/refreshPendingSubscriptionCheckout", (route) => {
		refreshes++;
		return route.abort("blockedbyclient");
	});
	for (const viewport of [
		{ width: 1280, height: 720 },
		{ width: 390, height: 844 },
		{ width: 320, height: 720 },
	]) {
		await page.setViewportSize(viewport);
		await page.goto("/pricing?plan=studio&interval=year");
		const dialog = page.getByRole("dialog");
		const max = dialog.locator("label").filter({ has: page.locator('input[value="studio"]') });
		await expect(dialog.getByRole("button", { name: "Check payment status" })).toBeVisible();
		await expect
			.poll(() =>
				max.evaluate((card) => {
					const rect = card.getBoundingClientRect();
					const footer = document.querySelector(".studio-checkout-footer")!.getBoundingClientRect();
					const list = card.closest('[data-test="upgrade-plan-list"]')?.getBoundingClientRect();
					return (
						rect.top >= (list?.top ?? 0) - 1 &&
						rect.bottom <= Math.min(footer.top, list?.bottom ?? innerHeight) + 1
					);
				}),
			)
			.toBe(true);
		await dialog.getByRole("radio", { name: "Waffo", exact: true }).check();
		await expect(dialog.getByRole("radio", { name: "Waffo", exact: true })).toBeChecked();
		await expect(dialog.locator('[data-test="subscription-checkout"]')).toHaveCount(0);
		const beforeManualCheck = reads;
		await dialog.getByRole("button", { name: "Check payment status" }).click();
		await expect.poll(() => reads).toBeGreaterThan(beforeManualCheck);
		expect(refreshes).toBe(0);
		await expect(
			dialog.getByText(
				"We could not confirm the payment status yet. Keep this order reference; you can check again or contact support.",
			),
		).toBeVisible();
		await expect(dialog.getByRole("link", { name: "Contact support" })).toHaveAttribute(
			"href",
			/(?:mailto:|\/contact)/,
		);
		await expect(dialog).toContainText("pending-waffo-123");
		await dialog.getByText("Order details & help", { exact: true }).click();
		await expect(dialog).toContainText("If you were charged, do not pay again.");
		await expect(dialog.locator('[data-test="subscription-checkout"]')).toHaveCount(0);
		await page.screenshot({ path: test.info().outputPath(`pending-max-${viewport.width}.png`) });
	}
	await page.goto("/pricing?plan=studio&interval=year&lang=de");
	const localized = page.getByRole("dialog");
	await expect(localized.getByRole("link", { name: "Support kontaktieren" })).toBeVisible();
	await localized.getByText("Bestelldetails & Hilfe", { exact: true }).click();
	await expect(
		localized.getByText("Falls bereits Geld abgebucht wurde, bezahle nicht erneut."),
	).toBeVisible();
	await expect(localized.locator('[data-test="pending-checkout-reference"]')).toHaveText(
		"Bestellreferenz: pending-waffo-123",
	);
});

test("plan changes retain methods while validating the selected SKU and reject stale availability", async ({
	page,
}) => {
	await mockBilling(page);
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/api/rpc/payments/getProviderAvailability**", async (route) => {
		const input = (
			route.request().method() === "GET"
				? JSON.parse(new URL(route.request().url()).searchParams.get("data")!)
				: route.request().postDataJSON()
		).json;
		if (input.planId !== "studio") return route.fallback();
		await gate;
		return route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({ json: { providers: [] } }),
		});
	});
	await page.goto("/pricing?plan=creator&interval=year");
	const dialog = page.getByRole("dialog");
	const waffo = dialog.getByRole("radio", { name: "Waffo", exact: true });
	await waffo.check();
	await dialog.locator('input[value="studio"]').check();
	await expect(waffo).toBeVisible();
	await expect(waffo).toBeChecked();
	await expect(dialog.locator('[data-test="subscription-checkout"]')).toBeDisabled();
	release();
	await expect(dialog.getByRole("alert")).toBeVisible();
	await expect(dialog.locator('[data-test="subscription-checkout"]')).toBeDisabled();
	await dialog.locator('input[value="ultimate"]').check();
	await expect(waffo).toBeChecked();
	await expect(dialog.locator('[data-test="subscription-checkout"]')).toBeEnabled();
});

test("checks only the selected plan and reads all visible credit packs in one request", async ({
	page,
}) => {
	await mockBilling(page);
	let lookups = 0;
	const planLookups: unknown[] = [];
	page.on("request", (request) => {
		if (request.url().includes("getProviderAvailability"))
			planLookups.push(request.postDataJSON().json);
	});
	await page.route("**/api/rpc/payments/getCreditPackProviderAvailability**", async (route) => {
		lookups++;
		expect(route.request().postDataJSON().json).toEqual({});
		const providers = CREDIT_PACK_KEYS.flatMap((packKey) =>
			(packKey === "credits-1500" ? ["paypal"] : ["paypal", "waffo"]).map((name) => ({
				name,
				packKey,
			})),
		);
		await route.fulfill({ json: { json: { providers } } });
	});
	let selected: { provider: string; packKey: string } | undefined;
	await page.route("**/api/rpc/payments/createCreditPackCheckout", (route) => {
		selected = route.request().postDataJSON().json;
		return route.fulfill({
			status: 503,
			contentType: "application/json",
			body: JSON.stringify({
				json: { code: "SERVICE_UNAVAILABLE", status: 503, message: "Test retry" },
			}),
		});
	});
	await page.goto("/pricing?plan=creator&interval=year");
	const dialog = page.getByRole("dialog");
	await expect(dialog.locator('[data-test="subscription-checkout"]')).toBeEnabled();
	expect(lookups).toBe(0);
	expect(planLookups).toEqual([{ planId: "creator", interval: "year" }]);
	await dialog.getByRole("button", { name: "Credit Packs", exact: true }).click();
	await expect(dialog.getByRole("radio", { name: "PayPal", exact: true })).toHaveCount(1);
	await expect(dialog.getByRole("button", { name: "Buy credits", exact: true })).toHaveCount(4);
	await dialog.getByRole("radio", { name: "Waffo", exact: true }).check();
	const packs = dialog.locator('[data-test="public-credit-pack"]');
	await expect(
		packs.first().getByRole("button", { name: "Buy credits", exact: true }),
	).toBeDisabled();
	await packs.last().getByRole("button", { name: "Buy credits", exact: true }).click();
	await expect.poll(() => selected?.provider).toBe("waffo");
	expect(selected?.packKey).toBe(await packs.last().getAttribute("data-pack-key"));
	await expect(
		packs.last().getByRole("button", { name: "Buy credits", exact: true }),
	).toBeEnabled();
	await dialog.getByRole("button", { name: "Plans", exact: true }).click();
	await dialog.getByRole("button", { name: "Credit Packs", exact: true }).click();
	await expect(dialog.getByRole("radio", { name: "Waffo", exact: true })).toBeChecked();
	expect(lookups).toBe(1);
	expect(planLookups).toHaveLength(1);
});

for (const status of ["PAID", "CLOSED"] as const) {
	test(`pending checkout ${status} uses recovery without creating another payment`, async ({
		page,
	}) => {
		await mockBilling(page, { pending: true });
		let checked = false;
		let calls = 0;
		let reads = 0;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const recoveryView = {
			...pendingCheckoutFixture,
			status,
			canResume: false,
		};
		await page.route("**/api/rpc/payments/getPendingSubscriptionCheckout**", async (route) => {
			reads++;
			return route.fulfill({
				json: {
					json: checked ? (status === "CLOSED" ? null : recoveryView) : pendingCheckoutFixture,
				},
			});
		});
		await page.route("**/api/rpc/payments/refreshPendingSubscriptionCheckout", async (route) => {
			calls++;
			await gate;
			checked = true;
			return route.fulfill({
				contentType: "application/json",
				body: JSON.stringify({ json: recoveryView }),
			});
		});
		await page.goto("/pricing?plan=studio&interval=year");
		const dialog = page.getByRole("dialog");
		const check = dialog.getByRole("button", { name: "Check payment status" });
		const beforeManualCheck = reads;
		await check.click();
		await expect.poll(() => reads).toBeGreaterThan(beforeManualCheck);
		expect(calls).toBe(0);
		const finish = dialog.getByRole("button", { name: "Finish approved subscription" });
		await expect(finish).toBeEnabled();
		await finish.evaluate((button: HTMLButtonElement) => {
			button.click();
			button.click();
		});
		await expect(finish).toBeDisabled();
		await expect.poll(() => calls).toBe(1);
		release();
		if (status === "PAID") {
			await expect(dialog).toContainText(
				"We are confirming its payment and updating your account.",
			);
			await expect(
				dialog.getByRole("button", { name: "Resume checkout", exact: true }),
			).toHaveCount(0);
			await expect(dialog.locator('[data-test="subscription-checkout"]')).toHaveCount(0);
		} else {
			await expect(check).toHaveCount(0);
			await expect(dialog.locator('[data-test="subscription-checkout"]')).toBeEnabled();
		}
	});
}

test("keeps all packs disabled until the shared check resolves and skips invisible plans", async ({
	page,
}) => {
	await mockBilling(page);
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const unrelated: string[] = [];
	page.on("request", (request) => {
		if (
			/payments\/(getProviderAvailability|getPendingSubscriptionCheckout|getSubscriptionCompensation)$/.test(
				request.url(),
			)
		)
			unrelated.push(request.url());
	});
	await page.route("**/api/rpc/payments/getCreditPackProviderAvailability**", async (route) => {
		await gate;
		return route.fallback();
	});
	await page.goto("/pricing?plan=studio&interval=year&view=credit-packs");
	const dialog = page.getByRole("dialog");
	await expect(
		dialog.locator('[data-test="public-pricing-credit-packs"]').getByRole("status"),
	).toHaveText("Checking payment options…");
	await expect(dialog.getByRole("radio", { name: "PayPal", exact: true })).toHaveCount(0);
	const buttons = dialog.getByRole("button", { name: "Buy credits", exact: true });
	await expect(buttons).toHaveCount(4);
	for (const button of await buttons.all()) await expect(button).toBeDisabled();
	release();
	await expect(dialog.getByRole("radio", { name: "PayPal", exact: true })).toBeChecked();
	for (const button of await buttons.all()) await expect(button).toBeEnabled();
	expect(unrelated).toEqual([]);
});
