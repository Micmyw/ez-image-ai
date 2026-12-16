import { readFile } from "node:fs/promises";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { seedanceMessages } from "../modules/seedance-2-6/messages.server";
import { CLIPS, clipPath, SEEDANCE_PATH, timedPrompt } from "../modules/seedance-2-6/studio";
import { addSessionCookieHint } from "./helpers/session-cookie";

async function sandbox(page: Page, signedIn = false) {
	if (signedIn) await addSessionCookieHint(page);
	const state = {
		videos: new Set<string>(),
		errors: [] as string[],
		unexpected: [] as string[],
		fail: false,
	};
	page.on("pageerror", (error) => state.errors.push(error.message));
	await page.context().route("**/*", async (route) => {
		const req = route.request();
		const url = new URL(req.url());
		if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return route.abort();
		if (url.pathname.endsWith(".mp4")) {
			state.videos.add(url.pathname);
			if (state.fail) return route.fulfill({ status: 503 });
		}
		if (req.url().includes("private-idea") || req.postData()?.includes("private-idea"))
			state.unexpected.push(url.pathname);
		if (!url.pathname.startsWith("/api/")) return route.continue();
		if (url.pathname === "/api/auth/get-session")
			return route.fulfill({
				json: signedIn
					? {
							session: {
								id: "session",
								userId: "account",
								token: "fixture",
								expiresAt: new Date(Date.now() + 3600000).toISOString(),
							},
							user: {
								id: "account",
								name: "Director",
								email: "editor@example.test",
								role: "user",
								isAnonymous: false,
								emailVerified: true,
								onboardingComplete: true,
								image: null,
							},
						}
					: null,
			});
		const rpc = url.pathname.split("/api/rpc/")[1] ?? "";
		if (/^(videoV1|media)\/(jobs|quotes?|uploads?|generate)/.test(rpc)) state.unexpected.push(rpc);
		const reply = (json: unknown) => route.fulfill({ json: { json } });
		switch (rpc) {
			case "videoV1/availability":
				return reply({ available: true });
			case "media/getCreditAccount":
				return reply({ spendableCredits: "1000", reservedCredits: "0" });
			case "payments/getProviderAvailability":
			case "payments/getCreditPackProviderAvailability":
				return reply({ providers: [] });
			case "notifications/unreadCount":
				return reply({ count: 0 });
			case "notifications/getPreferences":
				return reply({ disabled: [] });
			case "payments/listPurchases":
				return reply([]);
			case "payments/getPendingSubscriptionCheckout":
				return reply(null);
			default:
				return route.fulfill({ status: 503 });
		}
	});
	return state;
}

async function capture(page: Page, name: string, fullPage = false) {
	if (!process.env.SEEDANCE_CAPTURE_DIR) return;
	await page.evaluate(() => document.fonts.ready.then(() => undefined));
	await page.screenshot({
		path: path.join(process.env.SEEDANCE_CAPTURE_DIR, name + ".png"),
		fullPage,
		animations: "disabled",
		style: "nextjs-portal{display:none!important}",
	});
}

const video = (page: Page) => page.locator("main video");
const actions = (page: Page) => page.locator('main section[data-clarity-mask="true"]');
const shots = (page: Page) => actions(page).locator("ol textarea");
const clips = (page: Page) => page.locator("main fieldset button");
const handoff = (page: Page) => actions(page).getByRole("button", { name: /Seedance 2.5/ });

test("plays one example at a time and keeps edits and exports in the right storyboard", async ({
	page,
}) => {
	test.setTimeout(120000);
	const state = await sandbox(page);
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.setViewportSize({ width: 1440, height: 900 });
	const response = await page.goto(SEEDANCE_PATH);
	expect(response?.status()).toBe(200);
	await expect(page.locator("main h1")).toHaveText("Seedance 2.6");
	await expect(page.locator("main")).toContainText(seedanceMessages("en").status);
	await expect(video(page)).toHaveCount(1);
	await expect(video(page)).toHaveAttribute("preload", "none");
	await expect
		.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.muted && v.currentTime > 0), {
			timeout: 15000,
		})
		.toBe(true);
	expect([...state.videos]).toEqual([clipPath(CLIPS[0], ".mp4")]);
	await video(page).evaluate((v: HTMLVideoElement) => {
		v.pause();
		v.currentTime = 12.5;
	});
	await expect
		.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.readyState >= 2 && !v.seeking))
		.toBe(true);
	await capture(page, "desktop-full", true);
	for (const width of [1440, 1366, 1100, 980, 820, 768, 390, 320]) {
		await page.setViewportSize({ width, height: width === 1366 ? 768 : 900 });
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
			width,
		);
		await capture(page, "screen-" + width);
	}
	await page.setViewportSize({ width: 1440, height: 900 });
	await shots(page).first().fill("Pan left. private-idea");
	await actions(page).getByRole("button", { name: "Reset", exact: true }).click();
	await expect(shots(page).first()).not.toHaveValue(/private-idea/);
	await actions(page).getByRole("button", { name: "Undo reset" }).click();
	for (const i of [1, 2, 0]) {
		const clip = CLIPS[i]!;
		await clips(page).nth(i).click();
		await expect(video(page)).toHaveAttribute("src", clipPath(clip, ".mp4"));
		await actions(page).locator("li button").nth(2).click();
		await expect
			.poll(
				() =>
					video(page).evaluate((v: HTMLVideoElement) =>
						v.readyState >= 2 && !v.seeking ? v.currentTime : 0,
					),
				{ timeout: 15000 },
			)
			.toBeGreaterThanOrEqual(clip.starts[2]);
		await expect(actions(page).locator("li").nth(2)).toHaveAttribute("aria-current", "step");
		await shots(page).first().focus();
		await expect.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.paused)).toBe(true);
	}
	const text = timedPrompt(CLIPS[0], [
		"Pan left. private-idea",
		...seedanceMessages("en").studio.runway.shots.slice(1),
	]);
	await expect(shots(page).first()).toHaveValue("Pan left. private-idea");
	await actions(page).getByRole("button", { name: "Copy prompt" }).click();
	await expect(actions(page)).toContainText("Copied");
	expect((await page.evaluate(() => navigator.clipboard.readText())).replaceAll("\r\n", "\n")).toBe(
		text,
	);
	const download = page.waitForEvent("download");
	await actions(page).getByRole("button", { name: "Save .txt" }).click();
	const result = await download;
	expect(result.suggestedFilename()).toBe("seedance-2-6-runway-en.txt");
	expect(await readFile(await result.path(), "utf8")).toBe(text + "\n");
	expect(state.unexpected).toEqual([]);
	expect(state.errors).toEqual([]);
});

test("localized examples respect reduced motion, retry failed videos and omit private state from metadata", async ({
	page,
}) => {
	test.setTimeout(90000);
	const state = await sandbox(page);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.setViewportSize({ width: 375, height: 812 });
	for (const locale of ["en", "de", "fr", "es"]) {
		const href = SEEDANCE_PATH + (locale === "en" ? "" : "?lang=" + locale);
		const copy = seedanceMessages(locale);
		await page.goto(href);
		await expect(handoff(page)).toBeEnabled();
		await expect(page.locator("main")).toHaveAttribute("lang", locale);
		await expect(page.locator("main")).toContainText(copy.status);
		await expect(video(page).locator("track")).toHaveAttribute("srclang", locale);
		await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
			"href",
			new URL(href, page.url()).href,
		);
		await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "index, follow");
		await expect(page.locator('main script[type="application/ld+json"]')).toHaveCount(1);
		await expect(page.locator("main a[href^='http']")).toHaveCount(0);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
			375,
		);
		await expect(shots(page).first()).toHaveValue(copy.studio.runway.shots[0]!);
		await expect(actions(page).getByRole("button", { name: copy.studio.copy })).toBeInViewport({
			ratio: 1,
		});
		await capture(page, "phone-" + locale, true);
	}
	expect([...state.videos]).toEqual([]);
	await page.goto(SEEDANCE_PATH + "?videoJob=private");
	await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, nofollow");
	await expect(page.locator('main script[type="application/ld+json"]')).toHaveCount(0);
	await expect(handoff(page)).toBeEnabled();
	state.fail = true;
	await actions(page).locator("li button").nth(1).click();
	const retry = page.getByRole("button", { name: "Retry video" });
	await expect(retry).toBeVisible();
	state.fail = false;
	await retry.click();
	await expect
		.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.currentTime))
		.toBeGreaterThan(0);
	await expect(retry).toHaveCount(0);
	expect(state.errors).toEqual([]);
	expect(state.unexpected).toEqual([]);
});

test("opens a guest 2.5 draft only after confirmation, with no prompt in the URL or generation request", async ({
	page,
}) => {
	test.setTimeout(90000);
	const state = await sandbox(page);
	await page.goto(SEEDANCE_PATH + "?lang=fr");
	await expect(handoff(page)).toBeEnabled();
	await clips(page).nth(1).click();
	await shots(page).first().fill("private-idea");
	await page.evaluate(() => sessionStorage.setItem("video-v1:draft:guest", "original"));
	page.once("dialog", async (dialog) => {
		await dialog.dismiss();
	});
	await handoff(page).click();
	await expect(handoff(page)).toBeEnabled();
	expect(await page.evaluate(() => sessionStorage.getItem("video-v1:draft:guest"))).toBe(
		"original",
	);
	page.once("dialog", async (dialog) => {
		await dialog.accept();
	});
	await handoff(page).click();
	await expect(page).toHaveURL(/\/create\?mode=video&lang=fr$/);
	await expect(page.locator("#video-model")).toHaveAttribute(
		"data-product-key",
		"video-seedance-2-5",
		{ timeout: 30000 },
	);
	await expect(page.locator("#video-prompt")).toHaveValue(/^0:00–0:08  private-idea/);
	await page.locator("#video-model").click();
	await expect(
		page.locator('[data-test="video-model-menu"] a[href="/seedance-2-6?lang=fr"]'),
	).toBeVisible();
	await expect(
		page.locator('[data-test="video-model-menu"] button').filter({ hasText: "Seedance 2.6" }),
	).toHaveCount(0);
	expect(state.errors).toEqual([]);
	expect(state.unexpected).toEqual([]);
});

test("keeps a signed-in pending submission intact and provides a manual copy fallback", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	await page.goto(SEEDANCE_PATH);
	await expect(handoff(page)).toBeEnabled();
	await page.evaluate(() => {
		Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
		sessionStorage.setItem("video-v1:confirmation:account", "unresolved");
		sessionStorage.setItem("video-v1:draft:account", "original");
	});
	await shots(page).first().fill("private-idea");
	await actions(page).getByRole("button", { name: "Copy prompt" }).click();
	await expect(actions(page).locator("textarea[readonly]")).toHaveValue(/private-idea/);
	await handoff(page).click();
	await expect(actions(page)).toContainText(seedanceMessages("en").studio.pending);
	expect(
		await page.evaluate(() => [
			sessionStorage.getItem("video-v1:confirmation:account"),
			sessionStorage.getItem("video-v1:draft:account"),
		]),
	).toEqual(["unresolved", "original"]);
	expect(state.unexpected).toEqual([]);
	expect(state.errors).toEqual([]);
});
