import { readFile } from "node:fs/promises";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";
import { getVideoModelOptions, SEEDANCE_26_VIDEO_KEY } from "@repo/config/video-models";
import {
	resolveSeedance26RetailCredits,
	SEEDANCE_26_RETAIL_PRICE_VERSION,
} from "@repo/config/video-pricing.server";

import { seedanceMessages } from "../modules/seedance-2-6/messages.server";
import {
	CLIPS,
	clipPath,
	coverPath,
	SEEDANCE_PATH,
	timedPrompt,
} from "../modules/seedance-2-6/studio";
import { addSessionCookieHint } from "./helpers/session-cookie";
type Request = {
	productKey: typeof SEEDANCE_26_VIDEO_KEY;
	resolution: string;
	duration: number;
	mode: "text-to-video" | "image-to-video";
	sound: boolean;
};
function costs(input: Request, annual: boolean) {
	const { standardCredits, annualCredits } = resolveSeedance26RetailCredits(input);
	const credits = annual ? annualCredits : standardCredits;
	return {
		credits: String(credits),
		pricing: {
			policyVersion: SEEDANCE_26_RETAIL_PRICE_VERSION,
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
		ready: false,
		annual: false,
		fail: false,
		loseResponse: false,
		uploads: 0,
		price: "226",
		width: 1600,
		height: 900,
		errors: [] as string[],
		videos: new Set<string>(),
		unexpected: [] as string[],
		received: [] as Record<string, unknown>[],
	};
	page.on("pageerror", (error) => state.errors.push(error.message));
	await page.context().route("**/*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return route.abort();
		if (url.pathname.startsWith("/videos/seedance-2-6/") && url.pathname.endsWith(".mp4")) {
			state.videos.add(url.pathname);
			if (state.fail) return route.fulfill({ status: 503 });
		}
		if (url.pathname === "/seedance-2-6-test-upload") return route.fulfill({ status: 200 });
		if (!url.pathname.startsWith("/api/")) return route.continue();
		if (url.pathname === "/api/analytics/policy")
			return route.fulfill({
				json: { requiresOptIn: true, privacySignal: true, analyticsAllowed: false },
			});
		if (url.pathname === "/api/analytics/traffic") return route.fulfill({ status: 204 });
		if (url.pathname === "/api/auth/get-session")
			return route.fulfill({
				json: state.signedIn
					? {
							session: {
								id: "seedance-2-6-session",
								userId: "seedance-2-6-owner",
								token: "fixture",
								expiresAt: new Date(Date.now() + 3600000).toISOString(),
							},
							user: {
								id: "seedance-2-6-owner",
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
		if (request.url().includes("private-idea") || request.postData()?.includes("private-idea"))
			state.unexpected.push(url.pathname);
		if (/^(videoV1|media)\/(jobs|quotes?|uploads?|generate)/.test(rpc ?? ""))
			state.unexpected.push(url.pathname);
		const reply = (json: unknown) => route.fulfill({ json: { json } });
		switch (rpc) {
			case "notifications/unreadCount":
				return reply({ count: 0 });
			case "notifications/getPreferences":
				return reply({ disabled: [] });
			case "payments/getImagePassOffer":
				return reply({ available: false });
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
					models: ([SEEDANCE_26_VIDEO_KEY] as const).map((productKey) => ({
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
					sessionId: "seedance-2-6-test",
					uploadUrl: url.origin + "/seedance-2-6-test-upload",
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
		const content = "/api/video-v1/jobs/seedance-2-6-accepted/content";
		if (state.signedIn && state.ready) {
			if (rpc === "videoV1/jobs/playback")
				return reply({
					url: content + "?ticket=local-only",
					expiresAt: new Date(Date.now() + 300000).toISOString(),
				});
			if (url.pathname === content && url.search === "?ticket=local-only")
				return route.fulfill({
					path: path.resolve("public/videos/seedance-2-6/orbit.mp4"),
					contentType: "video/mp4",
				});
		}
		const job = {
			jobId: "seedance-2-6-accepted",
			stage: state.ready ? "READY" : "GENERATING",
			credits: state.price,
			creditState: state.ready ? "SETTLED" : "RESERVED",
			canPlay: state.ready,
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
	if (!process.env.SEEDANCE_CAPTURE_DIR) return;
	await page.evaluate(() => document.fonts.ready.then(() => undefined));
	await page.screenshot({
		path: path.join(process.env.SEEDANCE_CAPTURE_DIR, name + ".png"),
		fullPage,
		animations: "disabled",
		style: "nextjs-portal{display:none!important}",
	});
}

const video = (page: Page) => page.locator("main video[poster]");
const actions = (page: Page) => page.locator('main section[aria-labelledby="shot-prompts"]');
const shots = (page: Page) => actions(page).locator("ol textarea");
const clips = (page: Page) => page.locator('[data-test="seedance-view"]');
const settings = (page: Page) => page.locator('[data-test="seedance-settings"]');
const feature = (page: Page) => page.locator('[data-test="seedance-feature"]');
const useFeature = (page: Page) => page.locator('[data-test="seedance-feature-prompt"]');
const useExample = (page: Page) => page.locator('[data-test="seedance-use-prompt"]');
const closeViewer = (page: Page) => page.locator('[data-test="seedance-close"]');
const prompt = (page: Page) => page.locator('[data-test="seedance-editor"] textarea');
const action = (page: Page) => page.locator('[data-test="seedance-action"]');
const price = (page: Page) => page.locator('[data-test="seedance-cost"]');
const applyAll = (page: Page) => page.locator('[data-test="seedance-use-all"]');
const opening = (page: Page) => page.locator('[data-test="seedance-opening"]');
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

async function pauseOnFrame(page: Page, seconds = 26.4) {
	await video(page).evaluate((v: HTMLVideoElement, t) => {
		v.pause();
		v.currentTime = t;
	}, seconds);
	await expect
		.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.readyState >= 2 && !v.seeking))
		.toBe(true);
}

test("plays one example at a time and keeps edits and exports in the right storyboard", async ({
	page,
}) => {
	test.setTimeout(120000);
	const state = await sandbox(page);
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.setViewportSize({ width: 1440, height: 900 });
	const response = await page.goto(SEEDANCE_PATH);
	expect(response?.status()).toBe(200);
	expect(await response!.text()).not.toMatch(
		/bytedance\/seedance-2-6|providerCostMicros|SEEDANCE_26_PRICE_ACCEPTED_VERSION|KIE_API_KEY/,
	);
	await expect(prompt(page)).toBeEnabled();
	await expect(price(page)).toContainText("226 credits");
	await expect(page.locator("main h1")).toHaveText(seedanceMessages("en").title);
	await expect(page.locator("main")).toContainText(seedanceMessages("en").lead);
	await expect(video(page)).toHaveCount(1);
	await expect(video(page)).toHaveAttribute("preload", "none");
	await expect
		.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.muted && v.currentTime > 0), {
			timeout: 15000,
		})
		.toBe(true);
	expect([...state.videos]).toEqual([clipPath(CLIPS[2], ".mp4")]);
	await pauseOnFrame(page);
	await capture(page, "desktop-full", true);
	for (const width of [1440, 1366, 1100, 980, 820, 768, 390, 320]) {
		await page.setViewportSize({ width, height: width === 1366 ? 768 : 900 });
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
			width,
		);
		if (width === 1366 || width === 1440) {
			await expect(useFeature(page)).toBeInViewport({ ratio: 1 });
			await expect(action(page)).toBeInViewport({ ratio: 1 });
		}
		await capture(page, "screen-" + width);
	}
	await page.setViewportSize({ width: 1440, height: 900 });
	await clips(page).first().click();
	await expect(closeViewer(page)).toBeFocused();
	await pauseOnFrame(page, 12.5);
	await capture(page, "shots-desktop");
	await shots(page).first().fill("Pan left. private-idea");
	await actions(page).getByRole("button", { name: "Reset", exact: true }).click();
	await expect(shots(page).first()).not.toHaveValue(/private-idea/);
	await actions(page).getByRole("button", { name: "Undo reset" }).click();
	for (const i of [1, 2, 0]) {
		const clip = CLIPS[i]!;
		await page.locator('[data-test="seedance-thumb"]').nth(i).click();
		await expect(video(page)).toHaveAttribute("src", clipPath(clip, ".mp4"));
		await actions(page).locator("li button:first-child").nth(2).click();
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
		const response = await page.goto(href);
		// Parse the raw HTML, independent of hydration and serialized React props.
		const initial = await page.evaluate(
			(html) => {
				const root = new DOMParser().parseFromString(html, "text/html").querySelector("main")!;
				const schema = JSON.parse(
					root.querySelector('script[type="application/ld+json"]')!.textContent!,
				);
				return {
					title: root.querySelector("h1")?.textContent?.trim(),
					editor: !!root.querySelector('[data-test="seedance-editor"] textarea'),
					clips: [...root.querySelectorAll("article")].map((el) => [
						el.querySelector("h3")?.textContent,
						el.querySelector("blockquote")?.textContent,
						el.querySelectorAll('[data-test="seedance-cue"]').length,
					]),
					topics: [...root.querySelectorAll('[aria-labelledby="seedance-faq"] h3')].map(
						(el) => el.textContent,
					),
					questions: [...root.querySelectorAll("details")].map((el) => ({
						q: el.querySelector("summary")?.textContent?.trim(),
						a: el.querySelector("p")?.textContent?.trim(),
					})),
					videos: schema.hasPart.map((part: { "@type": string; contentUrl: string }) => [
						part["@type"],
						new URL(part.contentUrl).pathname,
					]),
				};
			},
			await response!.text(),
		);
		expect(initial).toEqual({
			title: copy.title,
			editor: true,
			clips: CLIPS.map(({ id }) => [copy.studio[id].title, copy.studio[id].prompt, 3]),
			topics: copy.faqGroups.map((group) => group.heading),
			questions: copy.faqGroups.flatMap((group) => group.questions),
			videos: CLIPS.map((clip) => ["VideoObject", clipPath(clip, ".mp4")]),
		});
		await expect(useExample(page).first()).toBeEnabled();
		await expect(action(page)).toBeInViewport({ ratio: 1 });
		await capture(page, "phone-" + locale, true);
		const faq = page.locator('[aria-labelledby="seedance-faq"]');
		for (const group of copy.faqGroups) {
			const item = group.questions.at(-1)!;
			const summary = faq.locator("summary").filter({ hasText: item.q });
			await summary.focus();
			await page.keyboard.press("Enter");
			await expect(faq.getByText(item.a, { exact: true })).toBeVisible();
			await page.keyboard.press("Space");
			await expect(faq.getByText(item.a, { exact: true })).toBeHidden();
		}
		await clips(page).first().click();
		await expect(applyAll(page)).toBeEnabled();
		await expect(page.locator("main")).toHaveAttribute("lang", locale);
		await expect(page.locator("main")).toContainText(copy.lead);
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
		await expect(applyAll(page)).toBeInViewport({ ratio: 1 });
		await expect(actions(page).getByRole("button", { name: copy.studio.copy })).toBeVisible();
		expect(
			await page
				.locator("main")
				.evaluate((root) =>
					[...root.querySelectorAll("a,img,video,track,button,form")]
						.flatMap((el) =>
							["src", "href", "action", "formaction", "poster"].map((key) => el.getAttribute(key)),
						)
						.filter(
							(url) =>
								url &&
								!url.startsWith("mailto:") &&
								new URL(url, document.baseURI).origin !== location.origin,
						),
				),
		).toEqual([]);
		await capture(page, "shots-" + locale);
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
		await expect(clips(page).first()).toBeFocused();
	}
	expect([...state.videos]).toEqual([]);
	await page.goto(SEEDANCE_PATH + "?videoJob=private");
	await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, nofollow");
	await expect(page.locator('main script[type="application/ld+json"]')).toHaveCount(0);
	await clips(page).first().click();
	await expect(applyAll(page)).toBeEnabled();
	state.fail = true;
	await actions(page).locator("li button:first-child").nth(1).click();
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

test("applies and undoes the full timing independently of the selected clip and other drafts", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	await page.goto(SEEDANCE_PATH);
	await expect(prompt(page)).toBeEnabled();
	await page.evaluate(() => {
		Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
		sessionStorage.setItem("video-v1:confirmation:seedance-2-6-owner", "unresolved");
		sessionStorage.setItem("video-v1:draft:seedance-2-6-owner", "original");
	});
	await prompt(page).fill("A boat turns.");
	await clips(page).nth(1).click();
	await expect(prompt(page)).toHaveValue("A boat turns.");
	await shots(page).first().fill("private-idea");
	await actions(page).getByRole("button", { name: "Copy prompt" }).click();
	await expect(actions(page).locator("textarea[readonly]")).toHaveValue(/private-idea/);
	await applyAll(page).click();
	await expect(prompt(page)).toHaveValue(/^0:00–0:08  private-idea/);
	await expect(feature(page).last()).toHaveAttribute("aria-pressed", "true");
	await expect(settings(page)).toContainText("29 s");
	await expect(settings(page)).toContainText("21:9");
	await expect(price(page)).toContainText("1354 credits");
	await button(page, "Undo").click();
	await expect(prompt(page)).toHaveValue("A boat turns.");
	await expect(feature(page).first()).toHaveAttribute("aria-pressed", "true");
	await expect(price(page)).toContainText("226 credits");
	await clips(page).nth(1).click();
	await button(page, "Use this shot").nth(1).click();
	await expect(prompt(page)).toHaveValue(seedanceMessages("en").studio.orbit.shots[1]!);
	expect(
		await page.evaluate(() => [
			sessionStorage.getItem("video-v1:confirmation:seedance-2-6-owner"),
			sessionStorage.getItem("video-v1:draft:seedance-2-6-owner"),
		]),
	).toEqual(["unresolved", "original"]);
	expect(state.unexpected).toEqual([]);
	expect(state.errors).toEqual([]);
});
test("guest sign-in returns to the localized 2.6 draft and keeps the first frame private", async ({
	page,
}) => {
	const state = await sandbox(page);
	await page.route("**/login?**", (route) =>
		route.fulfill({ contentType: "text/html", body: "<main>Login</main>" }),
	);
	await page.goto(SEEDANCE_PATH + "?lang=fr");
	await expect(prompt(page)).toBeEnabled();
	await prompt(page).fill("private-idea");
	await settings(page).click();
	await button(page, "4K").click();
	await button(page, seedanceMessages("fr").studio.done).click();
	await page
		.locator('main input[type="file"]')
		.setInputFiles(path.resolve("public/videos/seedance-2-6/runway.webp"));
	await expect(page.locator('[data-test="seedance-editor"] img')).toBeVisible();
	await page.locator('a[href^="/login?redirectTo="]:visible').first().click();
	await page.waitForURL(/\/login\?/);
	const back = new URL(page.url()).searchParams.get("redirectTo");
	expect(back).toBe("/seedance-2-6?lang=fr&videoResume=1");
	state.signedIn = true;
	await addSessionCookieHint(page);
	await page.goto(back!);
	await expect(prompt(page)).toHaveValue("private-idea");
	await expect(settings(page)).toContainText("4K");
	await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, nofollow");
	await action(page).click();
	await expect(page.locator('[data-test="seedance-editor"]').getByRole("alert")).toBeVisible();
	expect(state.unexpected).toEqual([]);
	expect(state.errors).toEqual([]);
});
test("submits one confirmed, sealed 4K first frame and shows the private result on the same page", async ({
	page,
}) => {
	test.setTimeout(90000);
	const state = await sandbox(page, true);
	state.annual = true;
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(SEEDANCE_PATH);
	await useFeature(page).click();
	await expect(price(page)).toContainText("221 credits");
	await pauseOnFrame(page);
	await page.mouse.move(2, 200);
	await capture(page, "editor");
	await capture(page, "editor-full", true);
	await page
		.locator('main input[type="file"]')
		.setInputFiles(path.resolve("public/videos/seedance-2-6/runway-thumb.webp"));
	await expect(page.getByText(/301 and 5,999/)).toBeVisible();
	expect(state.uploads).toBe(0);
	await page
		.locator('main input[type="file"]')
		.setInputFiles(path.resolve("public/videos/seedance-2-6/eye.webp"));
	await expect(page.getByText(/Image secured/)).toBeVisible();
	await settings(page).click();
	await button(page, "Auto").click();
	await button(page, "4K").click();
	await capture(page, "settings-desktop");
	await button(page, "Done").click();
	await page.getByRole("switch", { name: "Audio" }).click();
	await expect(price(page)).toContainText("838 credits");
	await page.setViewportSize({ width: 390, height: 844 });
	await page.evaluate(() => window.scrollTo(0, 0));
	await capture(page, "frame-mobile");
	await action(page).click();
	await expect(page.getByRole("dialog")).toContainText("Seedance 2.6 · 5 s · Auto · 4K");
	await expect(page.getByRole("dialog")).toContainText("Sound off");
	expect(state.received).toHaveLength(0);
	const confirm = button(page, "Confirm · 838 credits");
	await expect(confirm).toBeInViewport({ ratio: 1 });
	expect((await confirm.boundingBox())?.width).toBeGreaterThan(280);
	await capture(page, "confirm-mobile");
	await button(page, "Confirm · 838 credits").click();
	await expect(page.locator('[data-test="video-job"]')).toBeVisible();
	await expect(page).toHaveURL(/\/seedance-2-6\?videoJob=seedance-2-6-accepted/);
	expect(state.received).toHaveLength(1);
	expect(state.received[0]).toMatchObject({
		request: {
			productKey: SEEDANCE_26_VIDEO_KEY,
			mode: "image-to-video",
			inputAssetId: "sealed-frame",
			resolution: "4k",
			aspectRatio: "adaptive",
			sound: false,
			duration: 5,
		},
		expectedCredits: "838",
		expectedPricing: { audience: "annual" },
	});
	expect(JSON.stringify(state.received)).not.toMatch(/https?:|kie|bytedance|reference_video_urls/);
	state.ready = true;
	await page.reload();
	const result = page.locator('[data-test="video-job"] video');
	await expect(result).toHaveAttribute(
		"src",
		"/api/video-v1/jobs/seedance-2-6-accepted/content?ticket=local-only",
	);
	await expect(video(page)).toHaveCount(0);
	await result.evaluate((v: HTMLVideoElement) => {
		v.muted = true;
		return v.play();
	});
	await expect
		.poll(() => result.evaluate((v: HTMLVideoElement) => v.currentTime))
		.toBeGreaterThan(0);
	await clips(page).first().click();
	await expect
		.poll(() => video(page).evaluate((v: HTMLVideoElement) => v.currentTime))
		.toBeGreaterThan(0);
	await expect(result).toHaveJSProperty("paused", true);

	await closeViewer(page).click();
	await result.scrollIntoViewIfNeeded();
	await page.locator('[data-test="video-job"]').scrollIntoViewIfNeeded();
	await capture(page, "playback-mobile");
	await result.evaluate((v: HTMLVideoElement) => v.play());
	await expect(video(page)).toHaveCount(0);
	await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", "noindex, nofollow");
	expect(state.received).toHaveLength(1);
	expect(state.errors).toEqual([]);
});
test("a short balance offers an affordable duration without sending a request", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	state.balance = "200";
	await page.goto(SEEDANCE_PATH);
	await opening(page).click();
	await expect(action(page)).toHaveText("View credit packs");
	await expect(page.locator('[data-test="seedance-shortfall"]')).toContainText("26 more");
	await button(page, "Use 4 s · 179 credits").click();
	await expect(settings(page)).toContainText("4 s");
	await action(page).click();
	await expect(page.getByRole("dialog")).toContainText("21 left");
	expect(state.received).toHaveLength(0);
	expect(state.unexpected).toEqual([]);
	expect(state.errors).toEqual([]);
});
test("a price change requires fresh confirmation before text generation", async ({ page }) => {
	const state = await sandbox(page, true);
	await page.goto(SEEDANCE_PATH);
	await opening(page).click();
	await expect(action(page)).toHaveText("Generate");
	await action(page).click();
	state.annual = true;
	await button(page, "Confirm · 226 credits").click();
	await expect(action(page)).toHaveText("Review credit cost");
	await expect(page.locator('[data-test="video-job"]')).toHaveCount(0);
	await action(page).click();
	await button(page, "Confirm · 221 credits").click();
	await expect(page.locator('[data-test="video-job"]')).toBeVisible();
	expect(state.received).toHaveLength(2);
	expect(state.received[0]).toMatchObject({
		request: {
			productKey: SEEDANCE_26_VIDEO_KEY,
			mode: "text-to-video",
			resolution: "720p",
			duration: 5,
			sound: true,
		},
	});
	expect(state.errors).toEqual([]);
});
test("lost confirmation keeps the same 2.6 request across a refresh", async ({ page }) => {
	const state = await sandbox(page, true);
	state.loseResponse = true;
	await page.goto(SEEDANCE_PATH);
	await opening(page).click();
	await expect(action(page)).toHaveText("Generate");
	await action(page).click();
	await button(page, "Confirm · 226 credits").click();
	await expect(action(page)).toHaveText("Check the same request");
	await page.reload();
	await expect(action(page)).toHaveText("Check the same request");
	await expect(prompt(page)).toBeDisabled();
	await expect(useExample(page).first()).toBeDisabled();
	await clips(page).first().click();
	await expect(applyAll(page)).toBeDisabled();
	await closeViewer(page).click();
	await action(page).click();
	await expect(page.locator('[data-test="video-job"]')).toBeVisible();
	expect(state.received).toHaveLength(2);
	expect(state.received[0]).toEqual(state.received[1]);
	expect(state.errors).toEqual([]);
});
test("the shared video picker offers 2.6 alongside 2.5 and links to the correct language", async ({
	page,
}) => {
	test.setTimeout(100000);
	const state = await sandbox(page);
	await page.goto("/create?mode=video&lang=fr");
	await expect(page.locator("#video-prompt")).toBeEnabled({ timeout: 30000 });
	await page.locator("#video-model").click();
	const menu = page.locator('[data-test="video-model-menu"]');
	await menu
		.locator(".video-model-families")
		.getByRole("button", { name: "Seedance", exact: true })
		.click();
	await expect(menu.locator('a[href="/seedance-2-6?lang=fr"]')).toBeVisible();
	await expect(menu.getByRole("button", { name: "Seedance 2.5", exact: true })).toBeVisible();
	await menu.getByRole("button", { name: "Seedance 2.6", exact: true }).click();
	await expect(page.locator("#video-model")).toHaveAttribute(
		"data-product-key",
		SEEDANCE_26_VIDEO_KEY,
	);
	expect(state.unexpected).toEqual([]);
	expect(state.errors).toEqual([]);
});

test("keeps the mobile framing, duration, audio and price on one-click prompt reuse", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(SEEDANCE_PATH);
	await expect(prompt(page)).toBeEnabled();
	await expect(price(page)).toContainText("226 credits");
	await expect(useFeature(page)).toBeInViewport({ ratio: 1 });
	await pauseOnFrame(page);
	await capture(page, "mobile");
	await feature(page).nth(1).click();
	await useFeature(page).click();
	await expect(prompt(page)).toBeFocused();
	await expect(prompt(page)).toHaveValue(seedanceMessages("en").studio.runway.prompt);
	await expect(action(page)).toBeEnabled();
	await pauseOnFrame(page, 12.5);
	await expect(action(page)).toBeInViewport({ ratio: 1 });
	await capture(page, "mobile-idea");
	await opening(page).click();
	await expect(prompt(page)).toHaveValue(seedanceMessages("en").studio.orbit.prompt);
	await button(page, "Undo").click();
	await expect(prompt(page)).toHaveValue(seedanceMessages("en").studio.runway.prompt);
	await settings(page).click();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await settings(page).click();
	await button(page, "9:16").click();
	await button(page, "1080p").click();
	await page.getByRole("slider").press("ArrowRight");
	await expect(page.getByRole("slider")).toHaveValue("6");
	await expect(page.getByRole("dialog")).toContainText("658 credits");
	await capture(page, "settings-mobile");
	await button(page, "Done").click();
	await page.getByRole("switch", { name: "Audio" }).click();
	await prompt(page).fill("Keep this prompt");
	await useExample(page).nth(1).click();
	await expect(prompt(page)).toHaveValue(seedanceMessages("en").studio.orbit.prompt);
	await expect(settings(page)).toContainText("9:16");
	await expect(settings(page)).toContainText("6 s");
	await expect(settings(page)).toContainText("1080p");
	await expect(price(page)).toContainText("658 credits");
	await expect(page.getByRole("switch", { name: "Audio" })).toHaveAttribute(
		"aria-checked",
		"false",
	);
	await button(page, "Undo").click();
	await expect(prompt(page)).toHaveValue("Keep this prompt");
	await expect(feature(page).nth(1)).toHaveAttribute("aria-pressed", "true");
	await button(page, "Clear prompt").click();
	await expect(prompt(page)).toHaveValue("");
	await button(page, "Undo").click();
	await expect(prompt(page)).toHaveValue("Keep this prompt");
	expect(state.unexpected).toEqual([]);
	expect(state.errors).toEqual([]);
});

test("switches between film previews without losing the draft and returns from the guide", async ({
	page,
}) => {
	const state = await sandbox(page);
	await page.setViewportSize({ width: 680, height: 780 });
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto(SEEDANCE_PATH);
	await expect(useFeature(page)).toBeEnabled();
	await prompt(page).fill("My draft");
	await feature(page).last().click();
	await expect(video(page)).toHaveAttribute("poster", coverPath(CLIPS[1]));
	await expect(prompt(page)).toHaveValue("My draft");
	await expect(useFeature(page)).toBeInViewport({ ratio: 1 });
	await capture(page, "landscape-gallery");
	await feature(page).nth(1).click();
	await expect(video(page)).toHaveAttribute("poster", clipPath(CLIPS[0], ".webp"));
	await useFeature(page).click();
	await page.locator("main details").last().scrollIntoViewIfNeeded();
	await expect(button(page, "Back to editor")).toBeInViewport({ ratio: 1 });
	await button(page, "Back to editor").click();
	await expect(prompt(page)).toBeFocused();
	await expect(prompt(page)).toBeInViewport({ ratio: 1 });
	await expect(prompt(page)).toHaveValue(seedanceMessages("en").studio.runway.prompt);
	await expect(action(page)).toBeInViewport({ ratio: 1 });
	expect(state.videos.size).toBe(0);
	expect(state.unexpected).toEqual([]);
	expect(state.errors).toEqual([]);
});

test("plays a single inline movie, seeks through real frames, and returns the matching text", async ({
	page,
}) => {
	const state = await sandbox(page, true);
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto(SEEDANCE_PATH);
	await expect(prompt(page)).toBeEnabled();
	await expect(page.locator("main article")).toHaveCount(3);
	await expect(page.locator("main [data-test=seedance-cue]")).toHaveCount(9);
	await page
		.locator("main article")
		.first()
		.evaluate((el) => el.scrollIntoView({ block: "center" }));
	await capture(page, "examples");
	for (const [i, clip] of CLIPS.entries()) {
		const row = page.locator("main article").nth(i);
		for (const [index, second] of clip.starts.entries()) {
			const cue = row.locator('[data-test="seedance-cue"]').nth(index);
			await cue.click();
			await expect(video(page)).toHaveCount(1);
			await expect(video(page)).toHaveAttribute("src", clipPath(clip, ".mp4"));
			await expect
				.poll(
					() =>
						video(page).evaluate((v: HTMLVideoElement) =>
							v.readyState >= 2 && !v.seeking && !v.paused ? v.currentTime : 0,
						),
					{ timeout: 12000 },
				)
				.toBeGreaterThan(second);
			await expect(cue).toHaveAttribute("aria-current", "step");
		}
		if (i === 1) {
			await pauseOnFrame(page, 20.3);
			await row.evaluate((el) => el.scrollIntoView({ block: "center" }));
			await capture(page, "orbit");
			await clips(page).nth(i).click();
			await expect(actions(page).locator("li").last()).toHaveAttribute("aria-current", "step");
			await expect
				.poll(() =>
					video(page).evaluate((v: HTMLVideoElement) =>
						v.readyState >= 2 && !v.seeking ? v.currentTime : 0,
					),
				)
				.toBeGreaterThanOrEqual(clip.starts[2]);
			await closeViewer(page).click();
		}
	}
	await page.evaluate(() => window.scrollTo(0, 0));
	await expect(page.locator("main header video")).toHaveCount(1);
	await useExample(page).last().click();
	await expect(prompt(page)).toHaveValue(seedanceMessages("en").studio.eye.prompt);
	await expect(feature(page).first()).toBeInViewport({ ratio: 1 });
	await expect(prompt(page)).toBeFocused();
	await expect(video(page)).toHaveCount(1);
	expect(state.received).toHaveLength(0);
	expect(state.errors).toEqual([]);
});
