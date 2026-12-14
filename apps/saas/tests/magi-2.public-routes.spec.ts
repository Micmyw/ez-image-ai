import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";

import { expect, type Page, test } from "@playwright/test";
import { parseVideoRange } from "@repo/api/modules/video-v1/playback-policy";
import { getVideoModelOptions, MAGI_VIDEO_KEY } from "@repo/config/video-models";
import {
	MAGI_RETAIL_PRICE_VERSION,
	VIDEO_RETAIL_PRICE_VERSION,
} from "@repo/config/video-pricing.server";

import { CLIP_FILES, CLIP_ROOT } from "../modules/magi-2/clips";
import { addSessionCookieHint } from "./helpers/session-cookie";

// One second of solid color, local H.264 test data only. No supplier video.
const movie = path.join(__dirname, "fixtures/magi-playback.mp4");
const contentPath = "/api/video-v1/jobs/magi-accepted/content";
const output = path.resolve(process.cwd(), "../../output/playwright/magi-2");
const prompt = (page: Page) => page.locator("#magi-prompt");
const action = (page: Page) => page.locator('[data-test="magi-action"]');
const settings = (page: Page) => page.locator('[data-test="magi-settings"]');
const rates = (page: Page) => page.locator('[data-test="magi-price"]');
const panel = (page: Page) => page.getByRole("dialog");
const cost = (page: Page) => page.locator('[data-test="magi-credits"]');
async function capture(page: Page, name: string) {
	if (process.env.MAGI_CAPTURE !== "true") return;
	await mkdir(output, { recursive: true });
	await page.evaluate(async () => {
		await document.fonts.ready;
		await Promise.all(
			[...document.querySelectorAll("main img")].map((image) =>
				(image as HTMLImageElement).decode(),
			),
		);
	});
	// Freeze a decoded frame for the two gallery views, only in manual capture runs.
	if (name === "official-gallery" || name === "desktop") {
		const preview = page.locator('[data-test="shot-preview"] video');
		// A cold Next dev server compiles the local clip route on the first capture.
		await expect
			.poll(() => preview.evaluate((v: HTMLVideoElement) => v.readyState >= 2), { timeout: 30_000 })
			.toBe(true);
		await preview.evaluate(
			(v: HTMLVideoElement, time) => {
				v.pause();
				v.currentTime = time;
			},
			name === "desktop" ? 3.9 : 4.5,
		);
		await expect
			.poll(() => preview.evaluate((v: HTMLVideoElement) => !v.seeking && v.readyState >= 2))
			.toBe(true);
	}
	await page.screenshot({
		path: path.join(output, `${name}-viewport.png`),
		fullPage: false,
		animations: "disabled",
		style: "nextjs-portal{display:none!important}",
	});
	await page.screenshot({
		path: path.join(output, `${name}.png`),
		fullPage: true,
		animations: "disabled",
		style: "nextjs-portal{display:none!important}",
	});
}

function catalogPrice(seconds: number, annual: boolean, stale = false) {
	const previous = stale && seconds === 10;
	const standard = previous ? 174 : 54 + (seconds - 4) * 11;
	const discounted = previous ? 143 : 54 + (seconds - 4) * 10;
	const credits = String(annual ? discounted : standard);
	return {
		credits,
		pricing: {
			policyVersion: previous ? VIDEO_RETAIL_PRICE_VERSION : MAGI_RETAIL_PRICE_VERSION,
			audience: annual ? "annual" : "standard",
			credits,
			annualCredits: String(discounted),
			standardCredits: String(standard),
			savedCredits: String(annual ? standard - discounted : 0),
			annualSavingsCredits: String(standard - discounted),
		},
	};
}

async function sandbox(page: Page, signedIn = false) {
	if (signedIn) await addSessionCookieHint(page);
	const state = {
		signedIn,
		balance: "5000",
		clips: [] as string[],
		breakClip: false,
		price: "54",
		staleCatalog: false,
		received: [] as Record<string, unknown>[],
		uploads: 0,
		loseResponse: false,
		magiAvailable: true,
		annual: false,
		blockedDuration: 0,
		checkoutAttempts: 0,
		ready: false,
		downloadOrigin: "",
		playback: [] as Record<string, unknown>[],
		errors: [] as string[],
	};
	page.on("pageerror", (error) => state.errors.push(error.message));
	await page.context().route("**/*", async (route) => {
		const req = route.request();
		const url = new URL(req.url());
		if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return route.abort();
		if (url.pathname.startsWith("/magi-2/clips/")) {
			state.clips.push(url.pathname);
			if (state.breakClip) return route.fulfill({ status: 503 });
			if (process.env.MAGI_CAPTURE === "true") return route.continue();
			// Seeking a paused video requires the same byte-range semantics as the R2 route.
			const bytes = await readFile(movie);
			const range = parseVideoRange(req.headers().range ?? null, bytes.length);
			if (range === "invalid") return route.fulfill({ status: 416 });
			return route.fulfill({
				status: range ? 206 : 200,
				contentType: "video/mp4",
				headers: {
					"Accept-Ranges": "bytes",
					...(range
						? { "Content-Range": `bytes ${range.start}-${range.end}/${bytes.length}` }
						: {}),
				},
				body: range ? bytes.subarray(range.start, range.end + 1) : bytes,
			});
		}
		if (url.pathname === "/magi-upload-test") return route.fulfill({ status: 200 });
		if (!url.pathname.startsWith("/api/")) return route.continue();
		const reply = (json: unknown) => route.fulfill({ json: { json } });
		if (url.pathname === "/api/auth/get-session")
			return route.fulfill({
				json: state.signedIn
					? {
							session: {
								id: "magi-session",
								userId: "magi-owner",
								token: "fixture",
								expiresAt: new Date(Date.now() + 3600000).toISOString(),
							},
							user: {
								id: "magi-owner",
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
		if (url.pathname === "/api/rpc/notifications/unreadCount") return reply({ count: 0 });
		if (url.pathname === "/api/rpc/notifications/getPreferences") return reply({ disabled: [] });
		if (url.pathname === "/api/rpc/payments/listPurchases") return reply([]);
		if (url.pathname === "/api/rpc/payments/getPendingSubscriptionCheckout") return reply(null);
		if (
			[
				"/api/rpc/payments/getProviderAvailability",
				"/api/rpc/payments/getCreditPackProviderAvailability",
			].includes(url.pathname)
		)
			return reply({ providers: [] });
		if (url.pathname.startsWith("/api/rpc/payments/create")) {
			state.checkoutAttempts++;
			return route.abort();
		}
		if (url.pathname === "/api/rpc/media/getCreditAccount")
			return reply({ spendableCredits: state.balance, reservedCredits: "0" });
		if (url.pathname === "/api/rpc/media/getDailyCheckIn")
			return reply({ day: "2026-12-12", checkedIn: false, streakDays: 0, rewardCredits: 2 });
		const endpoint = url.pathname.split("/api/rpc/videoV1/")[1];
		if (endpoint === "availability") return reply({ available: true });
		if (endpoint === "catalog")
			return reply({
				available: true,
				accessAllowed: true,
				pricingValidUntil: null,
				reasons: [],
				maxInputBytes: 10_000_000,
				models: [MAGI_VIDEO_KEY, "video-seedance-2-5"].map((productKey) => ({
					productKey,
					available: productKey !== MAGI_VIDEO_KEY || state.magiAvailable,
					reasons: [],
					options: (["text-to-video", "image-to-video"] as const).flatMap((mode) =>
						getVideoModelOptions(productKey, mode)
							.filter((option) => option.aspectRatio === "16:9" && option.resolution === "1080p")
							.map((option) => ({
								...option,
								mode,
								...(productKey === MAGI_VIDEO_KEY
									? catalogPrice(option.duration, state.annual, state.staleCatalog)
									: { credits: "834" }),
								available: option.duration !== state.blockedDuration,
								reasons: [],
							})),
					),
				})),
			});
		if (endpoint === "uploads/create") {
			state.uploads++;
			return reply({
				sessionId: "magi-upload",
				assetId: "sealed",
				uploadUrl: url.origin + "/magi-upload-test",
				method: "PUT",
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			});
		}
		if (endpoint === "uploads/complete")
			return reply({
				assetId: "sealed",
				status: "VERIFYING",
				mimeType: "image/png",
				width: 1440,
				height: 810,
			});
		if (endpoint === "jobs/playback" && state.ready && state.signedIn) {
			const body = req.postDataJSON().json;
			state.playback.push(body);
			return reply({
				url: body.download
					? state.downloadOrigin + contentPath + "?ticket=attachment"
					: contentPath + "?ticket=preview",
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
			});
		}
		if (url.pathname === contentPath && state.ready && state.signedIn) {
			if (url.origin === state.downloadOrigin) return route.continue();
			if (url.search === "?ticket=preview")
				return route.fulfill({ path: movie, contentType: "video/mp4" });
		}
		const job = {
			jobId: "magi-accepted",
			stage: state.ready ? "READY" : "GENERATING",
			credits: state.price,
			creditState: state.ready ? "SETTLED" : "RESERVED",
			canPlay: state.ready,
			failureCode: null,
			updatedAt: new Date().toISOString(),
		};
		if (endpoint === "jobs/get") return reply(job);
		if (endpoint === "jobs/submit" || endpoint === "jobs/create") {
			const body = req.postDataJSON().json;
			state.received.push(body);
			if (state.loseResponse) {
				state.loseResponse = false;
				return route.abort("connectionreset");
			}
			const current = catalogPrice(body.request.duration, state.annual);
			state.price = current.credits;
			if (endpoint === "jobs/create") return reply({ ...job, ...current });
			if (
				body.expectedCredits !== current.credits ||
				body.expectedPricing?.policyVersion !== current.pricing.policyVersion
			) {
				return reply({
					kind: "quote_only",
					quote: {
						quoteId: "updated",
						...current,
						expiresAt: new Date(Date.now() + 60000).toISOString(),
						requestFingerprint: "fixture",
					},
				});
			}
			return reply({ kind: "created", state: { ...job, ...current } });
		}
		return route.fulfill({ status: 503 });
	});
	return state;
}

test("Magi studio opens with an empty four-second composer above the examples on desktop and mobile", async ({
	page,
}) => {
	test.setTimeout(90_000);
	const state = await sandbox(page);
	await page.setViewportSize({ width: 1440, height: 960 });
	await page.goto("/magi-2");
	await expect(action(page)).toBeEnabled({ timeout: 30000 });
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("MAGI-2 AI Video Generator");
	await expect(prompt(page)).toHaveValue("");
	await expect(cost(page)).toHaveText("54 credits");
	await expect(settings(page)).toContainText("16:9 · 4 s");
	await expect(action(page)).toHaveText("Try a prompt");
	await capture(page, "desktop");
	await page.setViewportSize({ width: 1366, height: 768 });
	await capture(page, "laptop");
	for (const width of [980, 820, 768, 390, 375, 320]) {
		await page.setViewportSize({ width, height: 844 });
		await expect(page.locator("main")).toBeVisible();
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
			width,
		);
		await expect(action(page)).toBeInViewport({ ratio: 1 });
		await expect(settings(page)).toBeInViewport({ ratio: 1 });
		await expect(page.getByRole("button", { name: "Add image" })).toBeInViewport({ ratio: 1 });
		await capture(page, "width-" + width);
	}
	expect(state.errors).toEqual([]);
});

test("only the active sample loads in view and switching clips never changes a draft", async ({
	page,
}) => {
	const state = await sandbox(page);
	await page.setViewportSize({ width: 1366, height: 590 });
	await page.goto("/magi-2");
	await expect(action(page)).toBeEnabled();
	const video = page.locator('[data-test="shot-preview"] video');
	await expect(video).toHaveCount(1);
	await expect(video).toHaveAttribute("preload", "none");
	await expect(video).toHaveAttribute("playsinline", "");
	expect(state.clips).toEqual([]);
	await prompt(page).fill("Leave my shot alone");
	const gallery = page.locator('section[aria-labelledby="example-heading"]');
	await gallery.scrollIntoViewIfNeeded();
	await expect
		.poll(() =>
			video.evaluate((v: HTMLVideoElement) => v.muted && v.loop && !v.paused && v.currentTime > 0),
		)
		.toBe(true);
	expect(new Set(state.clips)).toEqual(new Set([CLIP_ROOT + CLIP_FILES.art.web]));
	await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
	await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
	await video.scrollIntoViewIfNeeded();
	await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(false);
	await video.evaluate((v: HTMLVideoElement) => v.pause());
	await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
	await expect(video).not.toBeInViewport();
	await video.scrollIntoViewIfNeeded();
	await expect(video).toBeInViewport();
	expect(await video.evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
	await page.getByRole("button", { name: "A garden of giants" }).click();
	await expect(video).toHaveAttribute("src", CLIP_ROOT + CLIP_FILES.flora.web);
	await expect
		.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime > 0))
		.toBe(true);
	await page.getByRole("combobox", { name: "Playback quality" }).selectOption("original");
	await expect(video).toHaveAttribute("src", CLIP_ROOT + CLIP_FILES.flora.original);
	await expect
		.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState > 1 && !v.paused))
		.toBe(true);
	await expect(page.locator("#magi-example")).toContainText("blue headscarf");
	await expect(prompt(page)).toHaveValue("Leave my shot alone");
	await expect(settings(page)).toContainText("4 s");
	await expect(cost(page)).toHaveText("54 credits");
	await expect(gallery.getByRole("button", { name: "Use this image" })).toHaveCount(0);
	await page.setViewportSize({ width: 1440, height: 970 });
	await gallery.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
	await capture(page, "official-gallery");
	await page.getByRole("button", { name: "Next example" }).click();
	await expect(video).toHaveAttribute("src", CLIP_ROOT + CLIP_FILES.stage.web);
	await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime > 0)).toBe(true);
	await expect(page.locator("#magi-example")).toContainText("eyelid");
	await page.getByRole("button", { name: "Streetwear in motion" }).click();
	await expect(video).toHaveAttribute("src", CLIP_ROOT + CLIP_FILES.skate.web);
	await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime > 0)).toBe(true);
	await page.getByRole("button", { name: "Read full prompt" }).click();
	await page.getByRole("button", { name: "Use prompt", exact: true }).click();
	await expect(prompt(page)).toHaveValue(/skater/);
	await page.getByRole("button", { name: "Undo", exact: true }).click();
	await expect(prompt(page)).toHaveValue("Leave my shot alone");
	await page.getByRole("button", { name: "Photo prompts", exact: true }).click();
	await expect(video).toHaveCount(0);
	await page.getByRole("button", { name: "Video examples", exact: true }).click();
	await expect(video).toHaveAttribute("src", CLIP_ROOT + CLIP_FILES.skate.web);
	expect(state.received).toEqual([]);
	expect(state.uploads).toBe(0);
	expect(state.errors).toEqual([]);
});

test("changing resolution while paused preserves the frame, volume and draft", async ({ page }) => {
	const state = await sandbox(page);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/magi-2");
	await expect(action(page)).toBeEnabled();
	const gallery = page.locator('section[aria-labelledby="example-heading"]');
	const video = gallery.locator("video");
	await gallery.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
	await expect
		.poll(() => video.evaluate((v: HTMLVideoElement) => !v.paused && v.readyState >= 2))
		.toBe(true);
	const time = await video.evaluate((v: HTMLVideoElement) => {
		v.pause();
		v.muted = false;
		v.volume = 0.3;
		v.currentTime = v.duration * 0.45;
		return v.currentTime;
	});
	await expect
		.poll(() => video.evaluate((v: HTMLVideoElement) => !v.seeking && v.currentTime > 0))
		.toBe(true);
	for (const quality of ["original", "web"] as const) {
		await gallery.getByRole("combobox", { name: "Playback quality" }).selectOption(quality);
		await expect(video).toHaveAttribute("src", CLIP_ROOT + CLIP_FILES.art[quality]);
		await expect
			.poll(() =>
				video.evaluate((v: HTMLVideoElement) => ({
					seeking: v.seeking,
					ready: v.readyState >= 2,
					time: v.currentTime,
				})),
			)
			.toEqual({ seeking: false, ready: true, time: expect.closeTo(time, 1) });
		const info = await video.evaluate((v: HTMLVideoElement) => ({
			paused: v.paused,
			muted: v.muted,
			volume: v.volume,
			time: v.currentTime,
		}));
		expect(info.paused).toBe(true);
		expect(info.muted).toBe(false);
		expect(info.volume).toBeCloseTo(0.3);
		expect(info.time).toBeCloseTo(time, 1);
	}
	await expect(prompt(page)).toHaveValue("");
	await expect(cost(page)).toHaveText("54 credits");
	expect(state.received).toEqual([]);
	expect(state.errors).toEqual([]);
});

test("showcase route blocks unknown files and supports local byte seeks", async ({ request }) => {
	const denied = await request.get(CLIP_ROOT + "unlisted.mp4?key=" + CLIP_FILES.art.web);
	expect(denied.status()).toBe(404);
	expect(denied.headers()["cache-control"]).toContain("no-store");
	if (process.env.MAGI_CAPTURE !== "true") return;
	const path = CLIP_ROOT + CLIP_FILES.art.web;
	const head = await request.head(path);
	expect(head.status()).toBe(200);
	expect(head.headers()["content-length"]).toBe("7295114");
	expect(head.headers()["accept-ranges"]).toBe("bytes");
	expect(head.headers()["content-type"]).toBe("video/mp4");
	const partial = await request.get(path, {
		headers: { Range: "bytes=4-7", "If-Range": head.headers().etag! },
	});
	expect(partial.status()).toBe(206);
	expect(partial.headers()["content-range"]).toBe("bytes 4-7/7295114");
	expect((await partial.body()).toString()).toBe("ftyp");
	const invalid = await request.get(path, { headers: { Range: "bytes=7295114-" } });
	expect(invalid.status()).toBe(416);
	const cached = await request.get(path, { headers: { "If-None-Match": head.headers().etag! } });
	expect(cached.status()).toBe(304);
});

for (const setting of ["reduced-motion", "save-data"] as const) {
	test(
		"phone sample waits for a tap with " + setting + " and recovers from a playback error",
		async ({ page }) => {
			const state = await sandbox(page);
			await page.setViewportSize({ width: 390, height: 844 });
			if (setting === "reduced-motion") await page.emulateMedia({ reducedMotion: "reduce" });
			else
				await page.addInitScript(() =>
					Object.defineProperty(navigator, "connection", {
						value: { saveData: true },
						configurable: true,
					}),
				);
			await page.goto("/magi-2");
			await expect(action(page)).toBeEnabled();
			const gallery = page.locator('section[aria-labelledby="example-heading"]');
			const video = gallery.locator("video");
			await gallery.scrollIntoViewIfNeeded();
			await expect(video).toBeInViewport();
			await page.getByRole("button", { name: "A garden of giants" }).click();
			await expect(gallery.getByRole("button", { name: "Play example" })).toBeVisible();
			await expect(video).toHaveAttribute("src", CLIP_ROOT + CLIP_FILES.flora.web);
			expect(state.clips).toEqual([]);
			if (setting === "reduced-motion") {
				await gallery.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
				await capture(page, "phone-gallery");
			}
			// Preselecting the larger source must also wait for an explicit tap.
			await gallery.getByRole("combobox", { name: "Playback quality" }).selectOption("original");
			await expect(video).toHaveAttribute("src", CLIP_ROOT + CLIP_FILES.flora.original);
			expect(state.clips).toEqual([]);
			state.breakClip = true;
			await gallery.getByRole("button", { name: "Play example" }).click();
			await expect(gallery.getByRole("button", { name: "Retry video" })).toBeVisible();
			await expect(page.locator("#magi-example")).toContainText("ferns");
			state.breakClip = false;
			await gallery.getByRole("button", { name: "Retry video" }).click();
			await expect
				.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime > 0))
				.toBe(true);
			await expect(gallery.locator("video[controls]")).toHaveCount(1);
			await expect(prompt(page)).toHaveValue("");
			expect(state.received).toEqual([]);
			expect(state.errors).toEqual([]);
		},
	);
}

test("shot changes are explicit and reversible, keyboard settings and costs stay aligned", async ({
	page,
	context,
}) => {
	const state = await sandbox(page);
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.goto("/magi-2");
	await expect(action(page)).toBeEnabled();
	const cost = page.locator('[data-test="magi-credits"]');
	const before = await cost.innerText();
	const ownPrompt = "Follow one paper boat in the rain.";
	await prompt(page).fill(ownPrompt);
	await page.getByRole("button", { name: "Photo prompts", exact: true }).click();
	await page.getByRole("button", { name: "Liquid gold" }).click();
	await expect(prompt(page)).toHaveValue(ownPrompt);
	await page.getByRole("button", { name: "Use prompt", exact: true }).click();
	await expect(prompt(page)).toHaveValue(/perfume/);
	await expect(prompt(page)).toBeFocused();
	await expect(settings(page)).toContainText("4 s");
	await expect(cost).toHaveText(before);
	await page.getByRole("button", { name: "Undo", exact: true }).click();
	await expect(prompt(page)).toHaveValue(ownPrompt);
	await expect(settings(page)).toContainText("4 s");
	await expect(cost).toHaveText(before);
	await page.getByRole("button", { name: "Copy prompt" }).first().click();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(ownPrompt);
	await settings(page).click();
	await page.getByRole("slider").press("End");
	await expect(page.getByRole("slider")).toHaveValue("30");
	await expect(cost).not.toHaveText(before);
	await expect(page.getByRole("button", { name: "One second longer" })).toBeDisabled();
	await page.getByRole("slider").press("Home");
	await expect(page.getByRole("slider")).toHaveValue("4");
	await expect(page.getByRole("button", { name: "One second shorter" })).toBeDisabled();
	await panel(page).getByRole("switch", { name: "Generate audio" }).click();
	await page.getByRole("button", { name: "9:16", exact: true }).click();
	await panel(page).getByRole("button", { name: "Done" }).click();
	await expect(settings(page)).toBeFocused();
	await expect(page.locator('[data-test="shot-preview"]')).toContainText("9:16");
	await page.getByRole("button", { name: "Enlarge image" }).click();
	await expect(page.getByRole("dialog")).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await page.getByRole("button", { name: "Use Seedance 2.5" }).click();
	await expect(page.locator('[data-test="magi-editor"] select')).toHaveValue("video-seedance-2-5");
	await expect(prompt(page)).toHaveValue(ownPrompt);
	await expect(page.getByRole("switch", { name: "Generate audio" })).not.toBeChecked();
	await settings(page).click();
	await expect(page.getByRole("button", { name: "9:16", exact: true })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(page.getByRole("slider")).toHaveValue("4");
	await page.keyboard.press("Escape");
	await page.reload();
	await expect(page.locator('[data-test="magi-editor"] select')).toHaveValue("video-seedance-2-5");
	await expect(prompt(page)).toHaveValue(ownPrompt);
	expect(state.received).toEqual([]);
	expect(state.errors).toEqual([]);
});

test("credit estimates change the selected length without applying a prompt or charging", async ({
	page,
	context,
}) => {
	const state = await sandbox(page);
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/magi-2");
	await rates(page).click();
	await expect(page.locator('[data-test="magi-rate-4"]')).toContainText("≈ 54");
	const row = page.locator('[data-test="magi-rate-8"]');
	await expect(row).toContainText("≈ 98");
	await expect(row).toContainText("≈ 94");
	await expect(page.locator('[data-test="magi-rate-15"] span')).toHaveText([
		"15 s",
		"≈ 175",
		"≈ 164",
	]);
	await expect(page.locator('[data-test="magi-rate-30"] span')).toHaveText([
		"30 s",
		"≈ 340",
		"≈ 314",
	]);
	await row.click();
	await expect(panel(page)).toContainText("98 credits");
	await capture(page, "phone-rates");
	await panel(page).getByRole("button", { name: "Done" }).click();
	await expect(cost(page)).toHaveText("98 credits");
	await expect(prompt(page)).toHaveValue("");
	await page.getByRole("switch", { name: "Generate audio" }).click();
	await expect(cost(page)).toHaveText("98 credits");
	await page.getByRole("button", { name: "Read full prompt" }).click();
	await page.getByRole("button", { name: "Copy example prompt" }).click();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("brushstrokes");
	await expect(prompt(page)).toHaveValue("");
	await page.getByRole("button", { name: "Use prompt", exact: true }).click();
	await expect(prompt(page)).toHaveValue(/brushstrokes/);
	await expect(prompt(page)).toBeInViewport({ ratio: 1 });
	await expect(settings(page)).toContainText("8 s");
	await expect(page.getByRole("switch", { name: "Generate audio" })).not.toBeChecked();
	await page.getByRole("button", { name: "Undo", exact: true }).click();
	await expect(prompt(page)).toHaveValue("");
	await page.locator("#magi-questions").scrollIntoViewIfNeeded();
	await page.getByRole("button", { name: "Back to editor" }).click();
	await expect(prompt(page)).toBeFocused();
	await expect(action(page)).toBeInViewport({ ratio: 1 });
	expect(state.received).toHaveLength(0);
	expect(state.errors).toEqual([]);
});

test("annual catalog takes precedence over estimates during edits and submission", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	state.annual = true;
	state.balance = "94";
	await page.setViewportSize({ width: 375, height: 812 });
	await page.goto("/magi-2");
	await expect(rates(page)).toContainText("Annual");
	await expect(cost(page)).toHaveText("54 credits");
	await rates(page).click();
	const row = page.locator('[data-test="magi-rate-8"]');
	await expect(row.locator("span")).toHaveText(["8 s", "98", "94"]);
	await expect(row).not.toContainText("≈");
	await row.click();
	await capture(page, "phone-annual-rates");
	await page.keyboard.press("Escape");
	await expect(cost(page)).toHaveText("94 credits");
	await expect(action(page)).toBeDisabled();
	await prompt(page).fill("Across the hills a quiet mist rolls in.");
	await action(page).click();
	await expect(panel(page)).toContainText("MAGI-2 · 8 s");
	await expect(page.locator('[data-test="magi-balance"]')).toContainText("0 left");
	await expect(page.locator('[data-test="magi-shortfall"]')).not.toBeVisible();
	await capture(page, "phone-annual-confirm");
	expect(state.received).toHaveLength(0);
	await page.getByRole("button", { name: "Confirm · 94 credits" }).click();
	await expect(page.locator('[data-test="video-job"]')).toBeVisible();
	expect(state.received).toHaveLength(1);
	expect(state.received[0]).toMatchObject({
		expectedCredits: "94",
		expectedPricing: {
			policyVersion: MAGI_RETAIL_PRICE_VERSION,
			audience: "annual",
			standardCredits: "98",
			annualCredits: "94",
		},
		request: { duration: 8 },
	});
	expect(state.errors).toEqual([]);
});

test("a shortfall uses the account price, opens packs without checkout and retains the draft", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	state.balance = "8";
	await page.setViewportSize({ width: 375, height: 812 });
	await page.goto("/magi-2");
	await prompt(page).fill("Keep my idea private.");
	const hint = page.locator('[data-test="magi-shortfall"]');
	await expect(hint).toContainText("You have 8 credits. You need 46 more for 4 s.");
	await capture(page, "phone-balance");
	await expect(action(page)).toHaveText("View credit packs");
	await action(page).click();
	await expect(
		panel(page).getByRole("button", { name: "Credit Packs", exact: true }).first(),
	).toHaveAttribute("aria-pressed", "true");
	await page.keyboard.press("Escape");
	await expect(panel(page)).not.toBeVisible();
	await expect(prompt(page)).toHaveValue("Keep my idea private.");
	expect(state.checkoutAttempts).toBe(0);
	await page.locator('[data-test="magi-editor"] select').selectOption("video-seedance-2-5");
	await expect(hint).toContainText("826 more");
	state.balance = "1000";
	await page.getByRole("button", { name: "Refresh balance" }).click();
	await expect(hint).not.toBeVisible();
	await expect(action(page)).toHaveText("Generate video");
	expect(state.received).toHaveLength(0);
	expect(state.errors).toEqual([]);
});

test("shorter suggestions require a live available price and only change duration on click", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	state.balance = "80";
	state.blockedDuration = 6;
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/magi-2");
	await prompt(page).fill("An overhead shot of the water.");
	await page.getByRole("switch", { name: "Generate audio" }).click();
	await rates(page).click();
	await page.locator('[data-test="magi-rate-8"]').click();
	await panel(page).getByRole("button", { name: "Done" }).click();
	await expect(action(page)).toHaveText("View credit packs");
	const hint = page.locator('[data-test="magi-shortfall"]');
	await expect(hint).toContainText("You need 18 more for 8 s");
	await expect(settings(page)).toContainText("8 s");
	await capture(page, "phone-shorter");
	await hint.getByRole("button", { name: "Use 5 s · 65 credits" }).click();
	await expect(action(page)).toHaveText("Generate video");
	await expect(cost(page)).toHaveText("65 credits");
	await expect(settings(page)).toContainText("5 s");
	await expect(prompt(page)).toHaveValue("An overhead shot of the water.");
	await expect(page.getByRole("switch", { name: "Generate audio" })).not.toBeChecked();
	await expect(hint).not.toBeVisible();
	await action(page).click();
	await expect(panel(page)).toContainText("15 left");
	await page.keyboard.press("Escape");
	expect(state.received).toHaveLength(0);
	expect(state.checkoutAttempts).toBe(0);
	expect(state.errors).toEqual([]);
});

test("pasted images stay local for guests and replacing a prompt keeps the image", async ({
	page,
}) => {
	const state = await sandbox(page);
	await page.goto("/magi-2");
	await expect(prompt(page)).toBeEnabled();
	await prompt(page).evaluate(async (textarea) => {
		const data = new DataTransfer();
		const image = await fetch("/images/magi-2/amber-384.webp");
		data.items.add(new File([await image.blob()], "product.webp", { type: "image/webp" }));
		textarea.dispatchEvent(
			new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
		);
	});
	await expect(page.locator('[data-test="shot-preview"]')).toHaveAttribute("data-own", "true");
	await page.getByRole("button", { name: "Liquid gold" }).click();
	await page.getByRole("button", { name: "Use prompt", exact: true }).click();
	await expect(prompt(page)).toHaveValue(/perfume/);
	await expect(page.getByRole("button", { name: "Remove image" })).toBeVisible();
	await expect(page.locator('[data-test="magi-editor"]')).toContainText("Image to video");
	await expect(page.locator('[data-test="magi-editor"]')).toContainText("Local preview only");
	expect(state.uploads).toBe(0);
	expect(state.received).toHaveLength(0);
	expect(state.errors).toEqual([]);
});

test("guest image preview stays local and cannot turn into a text-only submission", async ({
	page,
}) => {
	const state = await sandbox(page);
	await page.goto("/magi-2");
	await expect(action(page)).toBeEnabled();
	await page.getByRole("button", { name: "Photo prompts", exact: true }).click();
	await page.getByRole("button", { name: "Use this image" }).click();
	await expect(page.locator('[data-test="shot-preview"]')).toHaveAttribute("data-own", "true");
	await expect(page.locator('[data-test="shot-preview"] img')).toHaveAttribute("src", /^blob:/);
	expect(state.uploads).toBe(0);
	await page.reload();
	await expect(page.getByText(/Reselect your image/)).toBeVisible();
	await page.getByRole("button", { name: "Remove image" }).click();
	await expect(page.getByText(/Reselect your image/)).toHaveCount(0);
	await page
		.locator("main input[type=file]")
		.setInputFiles({ name: "bad.txt", mimeType: "text/plain", buffer: Buffer.from("invalid") });
	await expect(page.getByText("Choose a JPEG, PNG or WebP image.")).toBeVisible();
	expect(state.uploads).toBe(0);
	expect(state.errors).toEqual([]);
});

test("registered image submission requires a second confirmation when the quote changes", async ({
	page,
}) => {
	test.setTimeout(90_000);
	const state = await sandbox(page, true);
	state.staleCatalog = true;
	await page.setViewportSize({ width: 1440, height: 920 });
	await page.goto("/magi-2");
	await expect(action(page)).toHaveText("Generate video");
	await expect(page.locator('[data-test="magi-credits"]')).toHaveText("54 credits");
	await expect(action(page)).toBeDisabled();
	await capture(page, "signed-in-fixture");
	await settings(page).click();
	for (let i = 0; i < 6; i++) await page.getByRole("slider").press("ArrowRight");
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "Photo prompts", exact: true }).click();
	await page.getByRole("button", { name: "Blue hour" }).click();
	await page.getByRole("button", { name: "Use prompt", exact: true }).click();
	await page.getByRole("button", { name: "Use this image" }).click();
	await expect(page.getByText(/Image secured/)).toBeVisible();
	expect(state.uploads).toBe(1);
	await action(page).click();
	await expect(page.getByRole("dialog")).toContainText("MAGI-2 · 10 s");
	await expect(page.locator('[data-test="magi-balance"]')).toContainText("4826 left");
	await page.keyboard.press("Escape");
	expect(state.received).toHaveLength(0);
	await action(page).click();
	await page.getByRole("button", { name: "Confirm · 174 credits" }).click();
	await expect(action(page)).toHaveText("Review credit cost");
	await expect(page.locator('[data-test="magi-credits"]')).toHaveText("120 credits");
	await rates(page).click();
	await expect(panel(page)).toContainText("120 credits");
	await page.keyboard.press("Escape");
	expect(state.received).toHaveLength(1);
	expect(state.received[0]).toMatchObject({
		expectedCredits: "174",
		expectedPricing: { policyVersion: VIDEO_RETAIL_PRICE_VERSION },
		request: {
			productKey: "video-magi-2",
			duration: 10,
			resolution: "1080p",
			sound: true,
			inputAssetId: "sealed",
			mode: "image-to-video",
		},
	});
	expect(JSON.stringify(state.received[0])).not.toMatch(
		/https?:|sand.ai|kie.ai|providerModel|callback/i,
	);
	await action(page).click();
	await page.getByRole("button", { name: "Confirm · 120 credits" }).click();
	await expect(page.locator('[data-test="video-job"]')).toHaveAttribute("data-stage", "GENERATING");
	expect(state.received).toHaveLength(2);
	expect(state.received[1]).toMatchObject({ quoteId: "updated" });
	expect(new URL(page.url()).pathname).toBe("/magi-2");
	expect(new URL(page.url()).searchParams.get("videoJob")).toBe("magi-accepted");
	await page.reload();
	await expect(page.locator('[data-test="video-job"]')).toBeVisible();
	expect(state.received).toHaveLength(2);
	expect(state.errors).toEqual([]);
});

test("lost submission recovery reuses its private request and never silently changes models", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	state.loseResponse = true;
	await page.goto("/magi-2");
	await prompt(page).fill("A white sail crosses the bay at dawn.");
	await expect(action(page)).toHaveText("Generate video");
	await action(page).click();
	await page.getByRole("button", { name: "Confirm · 54 credits" }).click();
	await expect(action(page)).toHaveText("Check the same request");
	await expect(prompt(page)).toBeDisabled();
	await page.reload();
	await expect(action(page)).toHaveText("Check the same request");
	await expect(page.locator('[data-test="magi-editor"] select')).toBeDisabled();
	await action(page).click();
	await expect(page.locator('[data-test="video-job"]')).toBeVisible();
	expect(state.received).toHaveLength(2);
	expect(state.received[0]).toEqual(state.received[1]);
	expect(state.errors).toEqual([]);
});

test("sign in returns to the same language and restores editing without creating a job", async ({
	page,
}) => {
	const state = await sandbox(page);
	await page.route("**/login?**", (route) =>
		route.fulfill({ contentType: "text/html", body: "<main>Local sign in fixture</main>" }),
	);
	await page.goto("/magi-2?lang=de");
	await expect(action(page)).toBeEnabled();
	const secretDraft = "Follow a single green sailboat along a quiet shore.";
	await prompt(page).fill(secretDraft);
	await settings(page).click();
	await page.getByRole("slider").press("ArrowRight");
	await page.getByRole("button", { name: "9:16", exact: true }).click();
	await panel(page).getByRole("switch").click();
	await page.keyboard.press("Escape");
	await page.locator('a[href^="/login?redirectTo="]:visible').first().click();
	await page.waitForURL(/\/login\?/);
	const redirect = new URL(page.url()).searchParams.get("redirectTo");
	expect(redirect).toBe("/magi-2?lang=de&videoResume=1");
	expect(decodeURIComponent(page.url())).not.toContain(secretDraft);
	state.signedIn = true;
	await addSessionCookieHint(page);
	await page.goto(redirect!);
	await expect(action(page)).toBeEnabled();
	await expect(prompt(page)).toHaveValue(secretDraft);
	await settings(page).click();
	await expect(page.getByRole("slider")).toHaveValue("5");
	await expect(page.getByRole("button", { name: "9:16", exact: true })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(panel(page).getByRole("switch")).not.toBeChecked();
	expect(state.uploads).toBe(0);
	expect(state.received).toEqual([]);
	expect(state.errors).toEqual([]);
});

test("a slow account check cannot briefly expose a guest draft or lose an early edit", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	let resume!: () => void;
	const pending = new Promise<void>((resolve) => {
		resume = resolve;
	});
	let checking!: () => void;
	const started = new Promise<void>((resolve) => {
		checking = resolve;
	});
	await page.route("**/api/auth/get-session**", async (route) => {
		checking();
		await pending;
		await route.fallback();
	});
	await page.addInitScript(() => {
		sessionStorage.setItem(
			"magi-2:video-v1:draft:guest",
			JSON.stringify({
				version: 1,
				ownerId: "guest",
				savedAt: Date.now(),
				draft: {
					productKey: "video-magi-2",
					mode: "text-to-video",
					duration: 8,
					sound: true,
					aspectRatio: "16:9",
					resolution: "1080p",
					inputAssetId: null,
					prompt: "Sensitive guest draft",
				},
			}),
		);
	});
	await page.goto("/magi-2", { waitUntil: "domcontentloaded" });
	await started;
	try {
		await expect(prompt(page)).toBeDisabled();
		await expect(prompt(page)).not.toHaveValue("Sensitive guest draft");
		await expect(action(page)).toBeDisabled();
	} finally {
		resume();
	}
	await expect(action(page)).toHaveText("Generate video");
	await expect(prompt(page)).toBeEnabled();
	await expect(prompt(page)).not.toHaveValue("Sensitive guest draft");
	await prompt(page).fill("First edit after sign in");
	await expect(prompt(page)).toHaveValue("First edit after sign in");
	expect(state.received).toEqual([]);
	expect(state.errors).toEqual([]);
});

test("a disabled model never spends credits or uploads a file to its alternative", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	state.magiAvailable = false;
	await page.goto("/magi-2");
	await expect(page.locator('[data-test="magi-credits"]')).toHaveText("54 credits");
	await expect(action(page)).toHaveText("Try a prompt");
	await action(page).click();
	await expect(prompt(page)).toHaveValue(/brushstrokes/);
	await expect(action(page)).toHaveText("Copy prompt");
	await expect(action(page)).toBeEnabled();
	const drop = await page.evaluateHandle(async () => {
		const transfer = new DataTransfer();
		const img = await fetch("/images/magi-2/amber-384.webp");
		transfer.items.add(new File([await img.blob()], "shot.webp", { type: "image/webp" }));
		return transfer;
	});
	const editor = page.locator('[data-test="magi-editor"]');
	await editor.dispatchEvent("dragover", { dataTransfer: drop });
	await expect(page.getByText("Drop one image here")).toBeVisible();
	await editor.dispatchEvent("drop", { dataTransfer: drop });
	await drop.dispose();
	await expect(page.locator('[data-test="shot-preview"]')).toHaveAttribute("data-own", "true");
	await expect(page.locator('[data-test="magi-editor"] select')).toHaveValue(MAGI_VIDEO_KEY);
	expect(state.uploads).toBe(0);
	await page.locator('[data-test="magi-editor"] select').selectOption("video-seedance-2-5");
	await expect(action(page)).toHaveText("Generate video");
	await expect(page.getByRole("button", { name: "Upload this image" })).toBeEnabled();
	expect(state.uploads).toBe(0);
	await page.getByRole("button", { name: "Upload this image" }).click();
	await expect(page.getByText(/Image secured/)).toBeVisible();
	expect(state.uploads).toBe(1);
	await action(page).click();
	await expect(page.getByRole("dialog")).toContainText("Seedance 2.5");
	await page.getByRole("button", { name: "Cancel confirmation" }).click();
	expect(state.received).toEqual([]);
	expect(state.errors).toEqual([]);
});

test("a blocked session store offers an explicit unsaved login with no private fields", async ({
	page,
}) => {
	const state = await sandbox(page);
	await page.addInitScript(() => {
		const original = window.sessionStorage.setItem.bind(window.sessionStorage);
		Object.defineProperty(window.sessionStorage, "setItem", {
			value: function (key: string, value: string) {
				if (key.startsWith("magi-2:")) throw new DOMException("denied", "SecurityError");
				return original(key, value);
			},
		});
	});
	await page.goto("/magi-2");
	await expect(action(page)).toBeEnabled();
	await prompt(page).fill("Private no-storage test draft");
	const link = page.getByRole("link", { name: "Sign in without saving this draft" });
	await expect(link).toHaveAttribute("href", "/login?redirectTo=%2Fmagi-2");
	await expect(prompt(page)).toHaveValue("Private no-storage test draft");
	expect(state.received).toEqual([]);
	expect(state.errors).toEqual([]);
});

test("phone controls are reachable, including at the slide and confirmation steps", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/magi-2");
	await expect(action(page)).toHaveText("Generate video");
	await capture(page, "phone");
	await page.getByRole("button", { name: "Photo prompts", exact: true }).click();
	await page.getByRole("button", { name: "Liquid gold" }).click();
	await page.getByRole("button", { name: "Use prompt", exact: true }).click();
	await expect(prompt(page)).toHaveValue(/perfume/);
	await settings(page).click();
	await expect(page.getByRole("slider")).toHaveValue("4");
	await page.getByRole("button", { name: "9:16", exact: true }).click();
	await page.getByRole("button", { name: "One second longer" }).click();
	await page.getByRole("button", { name: "One second longer" }).click();
	await expect(page.getByRole("slider")).toHaveValue("6");
	await panel(page).getByRole("switch", { name: "Generate audio" }).click();
	await capture(page, "phone-settings");
	await panel(page).getByRole("button", { name: "Done" }).click();
	await expect(settings(page)).toContainText("9:16 · 6 s");
	await action(page).click();
	await expect(page.getByRole("dialog")).toContainText("MAGI-2 · 6 s · 9:16");
	await expect(panel(page)).toContainText("Sound off");
	await capture(page, "phone-confirm");
	await page.keyboard.press("Escape");
	await expect(page.getByRole("dialog")).toHaveCount(0);
	expect(state.received).toEqual([]);
	await action(page).click();
	await page.getByRole("button", { name: "Confirm · 76 credits" }).click();
	await expect(page.locator('[data-test="video-job"]')).toBeInViewport({ ratio: 0.9 });
	expect(state.received).toHaveLength(1);
	await capture(page, "phone-progress");
	expect(state.errors).toEqual([]);
});

test("approved video plays privately and download requests separate authorization", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	state.ready = true;
	// Chromium anchor downloads bypass route.fulfill. Keep the inline preview on
	// the application origin and serve the attachment fixture on loopback only.
	const video = await readFile(movie);
	const server = createServer((req, res) => {
		if (!state.signedIn || !state.ready || req.url !== contentPath + "?ticket=attachment") {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, {
			"Content-Type": "video/mp4",
			"Content-Length": video.length,
			"Content-Disposition": 'attachment; filename="magi-output.mp4"',
			"Cache-Control": "private, no-store",
		});
		res.end(video);
	});
	try {
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(0, "127.0.0.1", resolve);
		});
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("No local playback listener");
		state.downloadOrigin = "http://127.0.0.1:" + address.port;
		await page.goto("/magi-2?videoJob=magi-accepted");
		const player = page.locator('[data-test="video-job"][data-stage="READY"] video');
		await expect(player).toBeVisible({ timeout: 30_000 });
		await expect(player).toHaveAttribute(
			"src",
			/^\/api\/video-v1\/jobs\/magi-accepted\/content\?ticket=preview$/,
		);
		await expect
			.poll(() => player.evaluate((el: HTMLVideoElement) => el.readyState))
			.toBeGreaterThan(0);
		await player.evaluate(async (el: HTMLVideoElement) => {
			el.muted = true;
			await el.play();
		});
		await expect
			.poll(() => player.evaluate((el: HTMLVideoElement) => el.currentTime))
			.toBeGreaterThan(0);
		const downloadEvent = page.waitForEvent("download");
		await page.getByRole("button", { name: "Download MP4" }).click();
		const download = await downloadEvent;
		expect(await download.failure()).toBeNull();
		expect(download.suggestedFilename()).toBe("magi-output.mp4");
		expect(await readFile(await download.path())).toEqual(video);
		expect(state.playback).toEqual([
			{ jobId: "magi-accepted" },
			{ jobId: "magi-accepted", download: true },
		]);
		expect(state.received).toEqual([]);
		expect(state.errors).toEqual([]);
	} finally {
		server.closeAllConnections();
		server.close();
	}
});

test("four public language versions have clean canonicals, private returns are not indexed", async ({
	page,
	request,
}) => {
	test.setTimeout(120_000);
	// Compile the sitemap before opening the browser. Compiling another route
	// during teardown can trigger a dev-server refresh on the final locale.
	const sitemapResponse = await request.get("/sitemap.xml");
	expect(sitemapResponse.status()).toBe(200);
	const sitemap = await sitemapResponse.text();
	for (const query of ["", "?lang=de", "?lang=es", "?lang=fr"])
		expect(sitemap).toContain("/magi-2" + query + "</loc>");
	const state = await sandbox(page);
	const examples = {
		en: [
			/brushstrokes/,
			/AI Video Generator with Sound/,
			/MAGI-2 AI Video Generator/,
			/turn a photo into a video/i,
			/windbreaker/,
		],
		de: [
			/Wirbel/,
			/KI-Videogenerator/,
			/KI-Videos mit MAGI-2 erstellen/,
			/aus einem Foto ein Video erstellen/,
			/Windjacke/,
		],
		es: [
			/pinceladas/,
			/Generador de vídeos con IA/,
			/Generador de vídeos con IA MAGI-2/,
			/convierto una foto en un vídeo/,
			/cortavientos/,
		],
		fr: [
			/touches de bleu/,
			/Générateur de vidéos IA/,
			/Générateur de vidéos IA MAGI-2/,
			/animer une photo avec l’IA/,
			/coupe-vent/,
		],
	} as const;
	for (const [lang, [example, meta, headingText, photoQuestion, photo]] of Object.entries(
		examples,
	)) {
		const query = lang === "en" ? "" : "?lang=" + lang;
		const response = await page.goto("/magi-2" + query);
		expect(response?.status()).toBe(200);
		await expect(page.locator("main")).toHaveAttribute("lang", lang);
		await expect(page.locator("h1")).toHaveText(headingText);
		await expect(page).toHaveTitle(meta);
		await expect(page.locator('meta[property="og:title"]')).toHaveAttribute("content", meta);
		await expect(page.locator('meta[name="description"]')).toHaveAttribute("content", /1080p/);
		await expect(page.locator("main summary").filter({ hasText: photoQuestion })).toHaveCount(1);
		await expect(page.locator("main video")).toHaveAttribute("src", /^\/magi-2\/clips\/art-720-/);
		const external = await page.locator("main").evaluate((root) => {
			const urls = [
				...root.querySelectorAll(
					"a[href],img[src],video[src],video[poster],form[action],button[formaction]",
				),
			]
				// The shared footer includes the site's existing support mailbox.
				.filter(
					(el) => !el.matches('[data-footer-navigation] a.public-footer-support[href^="mailto:"]'),
				)
				.flatMap((el) =>
					["href", "src", "poster", "action", "formaction"]
						.map((attr) => el.getAttribute(attr))
						.filter((url): url is string => Boolean(url)),
				);
			return urls.filter((url) => new URL(url, document.baseURI).origin !== location.origin);
		});
		expect(external).toEqual([]);
		const faq = page.locator("main details").filter({ hasText: "MAGI-2 Preview" });
		await faq.locator("summary").click();
		await expect(faq.locator("p")).toContainText("Magi 2");
		await faq.locator("summary").click();
		await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
		await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /^index, follow/);
		const href = await page.locator('link[rel="canonical"]').getAttribute("href");
		expect(new URL(href!).pathname + new URL(href!).search).toBe("/magi-2" + query);
		await expect(page.locator("link[hreflang]")).toHaveCount(5);
		await expect(page.locator('main a[href^="/magi-2"]')).toHaveAttribute(
			"href",
			"/magi-2" + query,
		);
		expect(
			await page
				.locator("main a[href]")
				.evaluateAll(
					(links) =>
						links.filter((node) => /^https?:/.test(node.getAttribute("href") ?? "")).length,
				),
		).toBe(0);
		await page.setViewportSize({ width: 375, height: 812 });
		await expect(action(page)).toBeEnabled();
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
			375,
		);
		await expect(prompt(page)).toHaveValue("");
		await expect(page.locator("#magi-example")).toContainText(example);
		await expect(action(page)).toBeInViewport({ ratio: 1 });
		await expect(settings(page)).toBeInViewport({ ratio: 1 });
		const row = page.locator('[data-test="shot-preview"]').locator("..").locator("..");
		const heading = await row.getByRole("heading", { level: 2 }).boundingBox();
		const previous = await row.locator("h2 + button + div button").first().boundingBox();
		expect(
			Math.abs(heading!.y + heading!.height / 2 - previous!.y - previous!.height / 2),
		).toBeLessThan(3);
		if (lang !== "en") await capture(page, "mobile-" + lang);
		await row.getByRole("button").first().click();
		await expect(page.locator("#magi-example")).toContainText(photo);
		await expect(row.locator("video")).toHaveCount(0);
	}
	await prompt(page).fill("My customized draft");
	await page.goto("/magi-2?lang=de");
	await expect(prompt(page)).toHaveValue("My customized draft");
	for (const query of ["?videoJob=private-job", "?lang=de&videoResume=1"]) {
		const response = await request.get("/magi-2" + query);
		expect(response.headers()["x-robots-tag"]).toBe("noindex, nofollow");
		expect(await response.text()).toContain('content="noindex, nofollow"');
	}
	expect(state.errors).toEqual([]);
});
