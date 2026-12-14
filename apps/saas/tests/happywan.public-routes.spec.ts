import { mkdir } from "node:fs/promises";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";
import {
	getVideoModelOptions,
	HAPPYWAN_VIDEO_KEYS,
	type HappyWanVideoKey,
} from "@repo/config/video-models";
import {
	HAPPYWAN_RETAIL_PRICE_VERSION,
	resolveHappyWanRetailCredits,
} from "@repo/config/video-pricing.server";

import { addSessionCookieHint } from "./helpers/session-cookie";

const prompt = (page: Page) => page.getByRole("textbox", { name: "Video prompt" });
const action = (page: Page) => page.locator('[data-test="happywan-action"]');
const price = (page: Page) => page.locator('[data-test="happywan-cost"]');
const player = (page: Page) => page.locator('[data-test="happywan-reel"] video');
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

type Request = {
	productKey: HappyWanVideoKey;
	resolution: string;
	duration: number;
	mode: "text-to-video" | "image-to-video";
	sound: boolean;
};
function costs(input: Request, annual: boolean) {
	const { standardCredits, annualCredits } = resolveHappyWanRetailCredits(input);
	const credits = annual ? annualCredits : standardCredits;
	return {
		credits: String(credits),
		pricing: {
			policyVersion: HAPPYWAN_RETAIL_PRICE_VERSION,
			audience: annual ? "annual" : "standard",
			credits: String(credits),
			standardCredits: String(standardCredits),
			annualCredits: String(annualCredits),
			savedCredits: String(standardCredits - credits),
			annualSavingsCredits: String(standardCredits - annualCredits),
		},
	};
}

async function sandbox(page: Page, signedIn = false) {
	if (signedIn) await addSessionCookieHint(page);
	const state = {
		signedIn,
		balance: "5000",
		annual: false,
		failedClip: false,
		loseResponse: false,
		uploads: 0,
		price: "82",
		width: 1600,
		height: 900,
		errors: [] as string[],
		clips: [] as string[],
		received: [] as Record<string, unknown>[],
	};
	page.on("pageerror", (error) => state.errors.push(error.message));
	await page.context().route("**/*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return route.abort();
		if (url.pathname.startsWith("/videos/happywan/") && url.pathname.endsWith(".mp4")) {
			state.clips.push(url.pathname);
			if (state.failedClip) return route.fulfill({ status: 503 });
		}
		if (url.pathname === "/happywan-test-upload") return route.fulfill({ status: 200 });
		if (!url.pathname.startsWith("/api/")) return route.continue();
		if (url.pathname === "/api/auth/get-session")
			return route.fulfill({
				json: state.signedIn
					? {
							session: {
								id: "happywan-session",
								userId: "happywan-owner",
								token: "fixture",
								expiresAt: new Date(Date.now() + 3600000).toISOString(),
							},
							user: {
								id: "happywan-owner",
								name: "Test Editor",
								email: "editor@example.test",
								emailVerified: true,
								isAnonymous: false,
								onboardingComplete: true,
								role: "user",
								image: null,
							},
						}
					: null,
			});
		const rpc = url.pathname.split("/api/rpc/")[1];
		const reply = (json: unknown) => route.fulfill({ json: { json } });
		switch (rpc) {
			case "notifications/unreadCount":
				return reply({ count: 0 });
			case "notifications/getPreferences":
				return reply({ disabled: [] });
			case "payments/listPurchases":
				return reply([]);
			case "payments/getPendingSubscriptionCheckout":
				return reply(null);
			case "payments/getProviderAvailability":
			case "payments/getCreditPackProviderAvailability":
				return reply({ providers: [] });
			case "media/getCreditAccount":
				return reply({ spendableCredits: state.balance, reservedCredits: "0" });
			case "media/getDailyCheckIn":
				return reply({ day: "2026-12-13", checkedIn: false, streakDays: 0, rewardCredits: 2 });
			case "videoV1/availability":
				return reply({ available: true });
			case "videoV1/catalog":
				return reply({
					available: true,
					accessAllowed: true,
					maxInputBytes: 10_000_000,
					reasons: [],
					pricingValidUntil: null,
					models: HAPPYWAN_VIDEO_KEYS.map((productKey) => ({
						productKey,
						available: true,
						reasons: [],
						options: (["text-to-video", "image-to-video"] as const).flatMap((mode) =>
							getVideoModelOptions(productKey, mode)
								.filter((option) => option.aspectRatio === "16:9")
								.map((option) => ({
									...option,
									mode,
									available: true,
									reasons: [],
									...costs({ ...option, productKey, mode }, state.annual),
								})),
						),
					})),
				});
			case "videoV1/uploads/create":
				state.uploads++;
				return reply({
					sessionId: "happywan-test",
					uploadUrl: url.origin + "/happywan-test-upload",
					method: "PUT",
					expiresAt: new Date(Date.now() + 60000).toISOString(),
				});
			case "videoV1/uploads/complete":
				return reply({
					assetId: "sealed-frame",
					status: "VERIFYING",
					mimeType: "image/png",
					width: state.width,
					height: state.height,
				});
		}
		const job = {
			jobId: "happywan-accepted",
			stage: "GENERATING",
			credits: state.price,
			creditState: "RESERVED",
			canPlay: false,
			failureCode: null,
			updatedAt: new Date().toISOString(),
		};
		if (rpc === "videoV1/jobs/get") return reply(job);
		if (rpc === "videoV1/jobs/submit" || rpc === "videoV1/jobs/create") {
			const body = request.postDataJSON().json;
			state.received.push(body);
			if (state.loseResponse) {
				state.loseResponse = false;
				return route.abort("connectionreset");
			}
			const current = costs(body.request, state.annual);
			state.price = current.credits;
			if (rpc === "videoV1/jobs/create") return reply({ ...job, ...current });
			if (body.expectedCredits !== current.credits)
				return reply({
					kind: "quote_only",
					quote: {
						quoteId: "updated",
						...current,
						expiresAt: new Date(Date.now() + 60000).toISOString(),
						requestFingerprint: "fixture",
					},
				});
			return reply({ kind: "created", state: { ...job, ...current } });
		}
		return route.fulfill({ status: 503 });
	});
	return state;
}

async function capture(page: Page, name: string, fullPage = false) {
	if (process.env.HAPPYWAN_CAPTURE !== "true") return;
	const output = path.resolve(process.cwd(), "../../output/playwright/happywan");
	await mkdir(output, { recursive: true });
	await page.evaluate(() => document.fonts.ready.then(() => undefined));
	await page.screenshot({
		path: path.join(output, name + ".png"),
		animations: "disabled",
		fullPage,
		style: "nextjs-portal{display:none!important}",
	});
}

async function open(page: Page) {
	const response = await page.goto("/happywan");
	expect(response?.status()).toBe(200);
	await expect(prompt(page)).toBeEnabled({ timeout: 30_000 });
}

test("HappyWan opens on one playable shot with an accessible composer at desktop and phone widths", async ({
	page,
}) => {
	test.setTimeout(120000);
	const state = await sandbox(page);
	await page.setViewportSize({ width: 1440, height: 900 });
	await open(page);
	await expect(page.locator("main h1")).toHaveText("HappyWan AI Video Generator");
	await expect(player(page)).toHaveCount(1);
	await expect(player(page)).toHaveAttribute("preload", "none");
	await expect
		.poll(() => player(page).evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 15000 })
		.toBeGreaterThan(0);
	await button(page, "Pause example").click();
	await page.getByRole("slider", { name: "Seek example" }).fill("5");
	await expect
		.poll(() =>
			player(page).evaluate((v: HTMLVideoElement) => v.readyState >= 2 && !v.seeking && v.paused),
		)
		.toBe(true);
	await expect(price(page)).toContainText("82 credits");
	expect([...new Set(state.clips)]).toEqual(["/videos/happywan/fireline.mp4"]);
	await capture(page, "page", true);
	for (const [width, height] of [
		[1440, 900],
		[1366, 768],
		[1080, 830],
		[820, 900],
		[768, 850],
		[390, 844],
		[375, 812],
		[320, 844],
	] as const) {
		await page.setViewportSize({ width, height });
		await capture(page, "view-" + width);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
			width,
		);
		await expect(action(page)).toBeInViewport({ ratio: 1 });
		await expect(prompt(page)).toBeInViewport({ ratio: 1 });
		await expect(button(page, "HappyWan Prime")).toBeInViewport({ ratio: 1 });
	}
	expect(state.errors).toEqual([]);
});

test("a shot changes the film only, with explicit prompt apply, undo and independent audio", async ({
	page,
}) => {
	const state = await sandbox(page);
	await open(page);
	await prompt(page).fill("Hold a still wide shot for a moment.");
	await button(page, "HappyWan Prime").click();
	await expect(price(page)).toContainText("110 credits");
	await page.getByLabel("Duration", { exact: true }).selectOption("12");
	await page.getByLabel("Aspect ratio", { exact: true }).selectOption("9:16");
	await page.getByLabel("Resolution", { exact: true }).selectOption("1080p");
	await expect(price(page)).toContainText("474 credits");
	await button(page, "Generate audio").click();
	await page.getByRole("button", { name: /Red Canyon, FPV/ }).click();
	await expect(player(page)).toHaveAttribute("src", "/videos/happywan/red-canyon.mp4");
	await expect
		.poll(() => player(page).evaluate((v: HTMLVideoElement) => v.readyState))
		.toBeGreaterThan(1);
	await button(page, "Unmute example").click();
	await expect(player(page)).toHaveJSProperty("muted", false);
	await button(page, "English captions").click();
	await expect
		.poll(() => player(page).evaluate((v: HTMLVideoElement) => v.textTracks[0]?.mode))
		.toBe("showing");
	await button(page, "Watch full screen").click();
	await expect(button(page, "Exit full screen")).toBeVisible();
	await button(page, "Exit full screen").click();
	await expect(prompt(page)).toHaveValue("Hold a still wide shot for a moment.");
	await button(page, "Use Red Canyon prompt").click();
	await expect(prompt(page)).toHaveValue(/Mars/);
	await button(page, "Undo prompt").click();
	await expect(prompt(page)).toHaveValue("Hold a still wide shot for a moment.");
	await expect(button(page, "HappyWan Prime")).toHaveAttribute("aria-pressed", "true");
	await expect(button(page, "Generate audio")).toHaveAttribute("aria-pressed", "false");
	await expect(page.getByLabel("Aspect ratio", { exact: true })).toHaveValue("9:16");
	await expect(page.getByLabel("Duration", { exact: true })).toHaveValue("12");
	await expect(price(page)).toContainText("474 credits");
	await page.reload();
	await expect(prompt(page)).toHaveValue("Hold a still wide shot for a moment.");
	await expect(price(page)).toContainText("474 credits");
	expect(state.received).toEqual([]);
	expect(state.errors).toEqual([]);
});

test("reduced motion, explicit retry, offscreen pause and manual pause respect the viewer", async ({
	page,
}) => {
	const state = await sandbox(page);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await open(page);
	await expect(button(page, "Play example")).toBeVisible();
	expect(state.clips).toHaveLength(0);
	state.failedClip = true;
	await button(page, "Play example").click();
	await expect(button(page, "Retry video")).toBeVisible();
	state.failedClip = false;
	await button(page, "Retry video").click();
	await expect
		.poll(() => player(page).evaluate((v: HTMLVideoElement) => v.currentTime))
		.toBeGreaterThan(0);
	await page.locator("main details").last().scrollIntoViewIfNeeded();
	await expect(player(page)).toHaveJSProperty("paused", true);
	await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
	await expect(button(page, "Pause example")).toBeVisible();
	await button(page, "Pause example").click();
	await page.emulateMedia({ reducedMotion: "no-preference" });
	await page.getByRole("button", { name: /Orbit, 360/ }).click();
	await expect(player(page)).toHaveJSProperty("paused", true);
	await expect(button(page, "Play example")).toBeVisible();
	expect(state.errors).toEqual([]);
});

test("English canonical, crawlable comparison and private handoff are kept separate", async ({
	page,
	request,
}) => {
	test.setTimeout(120000);
	const res = await request.get("/happywan");
	expect(res.status()).toBe(200);
	const html = await res.text();
	expect(html).toContain("HappyWan vs. HappyWan Prime");
	expect(html).toContain("Credits for a 5-second video");
	expect(html).not.toMatch(
		/happywan\/video|providerCostMicros|HAPPYWAN_PRICE_ACCEPTED_VERSION|KIE_API_KEY|VIDEO_PRICE_BASIS/,
	);
	const state = await sandbox(page);
	await open(page);
	await expect(page.locator("main")).toHaveAttribute("lang", "en");
	await expect(page).toHaveTitle(/HappyWan & HappyWan Prime AI Video Generator/);
	await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", /\/happywan$/);
	await expect(page.locator("link[hreflang]")).toHaveCount(0);
	await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
		"content",
		/\/videos\/happywan\/fireline.webp$/,
	);
	await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /^index, follow/);
	const json = JSON.parse(
		(await page.locator('main script[type="application/ld+json"]').textContent())!,
	);
	expect(json).toMatchObject({
		"@type": "WebPage",
		inLanguage: "en",
		mainEntity: { "@type": "WebApplication" },
		breadcrumb: { "@type": "BreadcrumbList" },
	});
	expect(
		await page.locator("main").evaluate((root) =>
			[...root.querySelectorAll("a, img, video, track, button, form")]
				.filter(
					(el) => !el.matches('[data-footer-navigation] a.public-footer-support[href^="mailto:"]'),
				)
				.flatMap((el) =>
					["href", "src", "poster", "formaction", "action"].map((attr) => el.getAttribute(attr)),
				)
				.filter((href) => href && new URL(href, document.baseURI).origin !== location.origin),
		),
	).toEqual([]);
	for (const query of ["?lang=de", "?lang=es", "?lang=fr", "?videoJob=private", "?videoResume=1"]) {
		const response = await request.get("/happywan" + query);
		expect(response.status()).toBe(200);
		const header = query.startsWith("?lang") ? "noindex, follow" : "noindex, nofollow";
		expect(response.headers()["x-robots-tag"]).toBe(header);
		const body = await response.text();
		expect(body).toContain('content="' + header + '"');
		expect(body).toMatch(/rel="canonical" href="[^"]+\/happywan"/);
	}
	const sitemap = await (await request.get("/sitemap.xml")).text();
	expect(sitemap.match(/\/happywan<\/loc>/g)).toHaveLength(1);
	expect(sitemap).not.toContain("/happywan?lang=");
	expect(await (await request.get("/llms.txt")).text()).toContain("HappyWan and HappyWan Prime");
	expect(state.errors).toEqual([]);
});

test("one validated first frame survives model changes, annual prices and a private confirmation", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	state.annual = true;
	await page.setViewportSize({ width: 1280, height: 720 });
	await open(page);
	await expect(price(page)).toContainText("79 credits");
	await page.getByRole("button", { name: /Orbit, 360/ }).click();
	await button(page, "Pause example").click();
	await page.getByRole("slider", { name: "Seek example" }).fill("2");
	await prompt(page).fill("Follow the pilot through the corridor.");
	const upload = page.getByLabel("First frame image", { exact: true });
	await upload.setInputFiles(path.resolve("public/videos/happywan/orbit-thumb.webp"));
	await expect(page.getByText(/240–8,000 px/)).toBeVisible();
	expect(state.uploads).toBe(0);
	await upload.setInputFiles(path.resolve("public/videos/happywan/orbit.webp"));
	await expect(page.getByText(/Image secured/)).toBeVisible();
	expect(state.uploads).toBe(1);
	await button(page, "HappyWan Prime").click();
	await expect(price(page)).toContainText("104 credits");
	await expect(button(page, "Remove first frame")).toBeVisible();
	await page.getByLabel("Aspect ratio", { exact: true }).selectOption("adaptive");
	await button(page, "Generate audio").click();
	await expect(action(page)).toBeInViewport({ ratio: 1 });
	await capture(page, "signed-in-small");
	await page.setViewportSize({ width: 1440, height: 900 });
	await capture(page, "signed-in");
	await action(page).click();
	await expect(page.getByRole("dialog")).toContainText("HappyWan Prime · 5 s · adaptive · 720p");
	await expect(page.getByRole("dialog")).toContainText("Sound off");
	await capture(page, "review");
	expect(state.received).toHaveLength(0);
	await page.keyboard.press("Escape");
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(action(page)).toBeInViewport({ ratio: 1 });
	await capture(page, "signed-in-mobile");
	await action(page).click();
	await expect(button(page, "Confirm · 104 credits")).toBeInViewport({ ratio: 1 });
	await capture(page, "review-mobile");
	await page.setViewportSize({ width: 320, height: 720 });
	await expect(button(page, "Confirm · 104 credits")).toBeInViewport({ ratio: 1 });
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
	await button(page, "Confirm · 104 credits").click();
	await expect(page.locator('[data-test="video-job"]')).toBeVisible();
	await expect(page).toHaveURL(/\/happywan\?videoJob=happywan-accepted/);
	expect(state.received).toHaveLength(1);
	expect(state.received[0]).toMatchObject({
		request: {
			productKey: "video-happywan-prime",
			mode: "image-to-video",
			duration: 5,
			resolution: "720p",
			inputAssetId: "sealed-frame",
			sound: false,
			aspectRatio: "adaptive",
		},
		expectedCredits: "104",
		expectedPricing: { audience: "annual" },
	});
	expect(JSON.stringify(state.received)).not.toMatch(/https?:|kie|happywan\/video/i);
	expect(state.errors).toEqual([]);
});

test("lost requests keep the exact owner, model, price and request identity after reload", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	state.loseResponse = true;
	await open(page);
	await button(page, "Use Fireline prompt").click();
	await expect(action(page)).toHaveText("Generate video");
	await action(page).click();
	await button(page, "Confirm · 82 credits").click();
	await expect(action(page)).toHaveText("Check the same request");
	await page.reload();
	await expect(action(page)).toHaveText("Check the same request");
	await expect(prompt(page)).toBeDisabled();
	await expect(button(page, "HappyWan Prime")).toBeDisabled();
	await action(page).click();
	await expect(page.locator('[data-test="video-job"]')).toBeVisible();
	expect(state.received).toHaveLength(2);
	expect(state.received[0]).toEqual(state.received[1]);
	expect(state.errors).toEqual([]);
});

test("a new price requires a second confirmation before the job appears", async ({ page }) => {
	const state = await sandbox(page, true);
	await open(page);
	await button(page, "Use Fireline prompt").click();
	await expect(action(page)).toHaveText("Generate video");
	await action(page).click();
	state.annual = true;
	await button(page, "Confirm · 82 credits").click();
	await expect(action(page)).toHaveText("Review credit cost");
	await expect(price(page)).toContainText("79 credits");
	await expect(page.locator('[data-test="video-job"]')).toHaveCount(0);
	expect(state.received).toHaveLength(1);
	await action(page).click();
	await button(page, "Confirm · 79 credits").click();
	await expect(page.locator('[data-test="video-job"]')).toBeVisible();
	expect(state.received).toHaveLength(2);
	expect(state.errors).toEqual([]);
});

test("shortening to two seconds is offered only if this account can afford it", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	state.balance = "41";
	await open(page);
	await button(page, "Use Fireline prompt").click();
	await expect(action(page)).toHaveText("View credit packs");
	await button(page, "Use 2 s · 40 credits").click();
	await expect(price(page)).toContainText("40 credits");
	await expect(action(page)).toHaveText("Generate video");
	await expect(page.getByLabel("Duration", { exact: true })).toHaveValue("2");
	expect(state.received).toHaveLength(0);
	expect(state.errors).toEqual([]);
});

test("guest sign-in restores the same tool and draft without uploading or auto-submitting", async ({
	page,
}) => {
	const state = await sandbox(page);
	await page.route("**/login?**", (route) =>
		route.fulfill({ contentType: "text/html", body: "<main>Local login fixture</main>" }),
	);
	await open(page);
	await prompt(page).fill("The camera moves around a tree.");
	await button(page, "HappyWan Prime").click();
	await page.getByLabel("Duration", { exact: true }).selectOption("21");
	await page
		.getByLabel("First frame image", { exact: true })
		.setInputFiles(path.resolve("public/videos/happywan/first-light.webp"));
	await expect(page.getByText(/Local preview only/)).toBeVisible();
	await page.locator('a[href^="/login?redirectTo="]:visible').first().click();
	await page.waitForURL(/\/login\?/);
	const back = new URL(page.url()).searchParams.get("redirectTo");
	expect(back).toBe("/happywan?videoResume=1");
	state.signedIn = true;
	await addSessionCookieHint(page);
	await page.goto(back!);
	await expect(prompt(page)).toHaveValue("The camera moves around a tree.");
	await expect(button(page, "HappyWan Prime")).toHaveAttribute("aria-pressed", "true");
	await expect(page.getByLabel("Duration", { exact: true })).toHaveValue("21");
	await expect(page.getByText(/Choose the first frame again/)).toBeVisible();
	await action(page).click();
	expect(state.uploads).toBe(0);
	expect(state.received).toHaveLength(0);
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(page.locator('[data-test="happywan-editor"]').getByRole("alert")).toContainText(
		/image/i,
	);
	expect(state.errors).toEqual([]);
});

test("English homepage and create selectors expose both options and keep the tool and composer drafts apart", async ({
	page,
}) => {
	test.setTimeout(120000);
	const state = await sandbox(page);
	await open(page);
	await prompt(page).fill("A lighthouse in the rain.");
	for (const pathname of ["/", "/create"]) {
		await page.goto(pathname + "?mode=video");
		await expect(page.locator("#video-prompt")).toBeEnabled({ timeout: 30000 });
		const reject = button(page, "Reject non-essential");
		if (await reject.isVisible()) await reject.click();
		await expect(page.locator("#video-prompt")).not.toHaveValue("A lighthouse in the rain.");
		await page.locator("#video-model").click();
		const menu = page.locator('[data-test="video-model-menu"]');
		await menu
			.locator(".video-model-families")
			.getByRole("button", { name: "HappyWan", exact: true })
			.click();
		const models = menu.locator(".video-model-list");
		await expect(models.getByRole("link", { name: /Watch HappyWan/ })).toHaveAttribute(
			"href",
			"/happywan",
		);
		await expect(models.getByRole("button", { name: "HappyWan", exact: true })).toContainText(
			"Lower cost",
		);
		await expect(models.getByRole("button", { name: "HappyWan Prime", exact: true })).toContainText(
			"Faster generation",
		);
		if (pathname === "/create") await capture(page, "model-picker");
		await models
			.getByRole("button", {
				name: pathname === "/create" ? "HappyWan Prime" : "HappyWan",
				exact: true,
			})
			.click();
		await expect(page.locator("#video-model")).toHaveAttribute(
			"data-product-key",
			pathname === "/create" ? "video-happywan-prime" : "video-happywan",
		);
	}
	await page.goto("/happywan");
	await expect(prompt(page)).toHaveValue("A lighthouse in the rain.");
	expect(state.errors).toEqual([]);
});

test("non-English create pages do not add a HappyWan family or navigation links", async ({
	page,
}) => {
	test.setTimeout(120000);
	const state = await sandbox(page);
	for (const lang of ["de", "es", "fr"]) {
		await page.goto("/create?mode=video&lang=" + lang);
		await expect(page.locator("#video-prompt")).toBeEnabled({ timeout: 30000 });
		await page.locator("#video-model").click();
		await expect(page.locator('[data-test="video-model-menu"]')).toBeVisible();
		await expect(page.locator(".video-model-families")).not.toContainText("HappyWan");
		await expect(page.locator('a[href^="/happywan"]')).toHaveCount(0);
	}
	expect(state.errors).toEqual([]);
});

test("a previously uploaded image that is too small cannot be paid for in the shared HappyWan composer", async ({
	page,
}) => {
	test.setTimeout(90000);
	const state = await sandbox(page, true);
	state.width = 368;
	state.height = 207;
	await page.goto("/create?mode=video");
	await expect(page.locator("#video-prompt")).toBeEnabled({ timeout: 30000 });
	const reject = button(page, "Reject non-essential");
	if (await reject.isVisible()) await reject.click();
	await page.locator("#video-prompt").fill("Watch a pilot check the console.");
	await page.locator("#video-model").click();
	await page
		.locator(".video-model-families")
		.getByRole("button", { name: "HappyWan", exact: true })
		.click();
	const model = page
		.locator(".video-model-list")
		.getByRole("button", { name: "HappyWan Prime", exact: true });
	await expect(model).toBeEnabled();
	await expect(model).toContainText("110 credits");
	await model.click();
	await page
		.locator("#video-image")
		.setInputFiles(path.resolve("public/videos/happywan/orbit-thumb.webp"));
	await expect(page.getByText(/HappyWan needs a first frame/)).toBeVisible();
	await expect(page.locator('[data-test="video-generate"]')).toBeDisabled();
	state.width = 1600;
	state.height = 900;
	await page
		.locator("#video-image")
		.setInputFiles(path.resolve("public/videos/happywan/orbit.webp"));
	await expect(page.locator('[data-test="video-generate"]')).toBeEnabled();
	await expect(page.locator('[data-test="video-generate"]')).toContainText("110 credits");
	await expect(page.getByText(/HappyWan needs a first frame/)).toHaveCount(0);
	await page.goto("/create?mode=video&lang=fr");
	await expect(page.locator("#video-model")).toHaveAttribute(
		"data-product-key",
		"video-happywan-prime",
	);
	await page.locator("#video-model").click();
	await expect(page.locator('[data-test="video-model-menu"]')).not.toContainText("HappyWan");
	expect(state.received).toHaveLength(0);
	expect(state.errors).toEqual([]);
});
