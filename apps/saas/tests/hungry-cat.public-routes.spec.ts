import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { references } from "../modules/hungry-cat/references";
import { HUNGRY_CAT_PATH as route } from "../modules/portrait-trends/lib/paths";
import { happyWanSandbox } from "./helpers/happywan-sandbox";
import { portraitObservations } from "./helpers/portrait-observations";
import { addSessionCookieHint } from "./helpers/session-cookie";

const photo = path.resolve(__dirname, "../public/images/hungry-cat/photo.webp");
const file = (p: Page) => p.getByLabel("Choose a cat photo", { exact: true });
const create = (p: Page) => p.locator('[data-test="hungry-cat-action"]');
const price = (p: Page) => p.locator('[data-test="cat-cost"]');
const report = path.resolve(__dirname, "../../../output/playwright/hungry-cat");
test.setTimeout(150_000);
test.use({ serviceWorkers: "block", contextOptions: { reducedMotion: "reduce" } });

test.beforeEach(async ({ page, context, baseURL }) => {
	const origin = new URL(baseURL!).origin;
	expect(["127.0.0.1", "localhost", "[::1]"]).toContain(new URL(origin).hostname);
	await context.addCookies([
		{ name: "consent", value: "false", url: origin },
		{ name: "consent_version", value: "2", url: origin },
	]);
	await page.route("**/api/analytics/policy", (r) =>
		r.fulfill({ json: { requiresOptIn: true, privacySignal: false } }),
	);
	await page.route("**/api/rpc/payments/getImagePassOffer**", (r) =>
		r.fulfill({ json: { json: { available: false } } }),
	);
});

async function capture(page: Page, name: string, fullPage = false) {
	if (process.env.CAT_CAPTURE !== "true") return;
	await mkdir(report, { recursive: true });
	if (fullPage) await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
	await page.evaluate(() => document.fonts.ready.then(() => undefined));
	await page.screenshot({
		path: path.join(report, name + ".png"),
		fullPage,
		animations: "disabled",
		style: "nextjs-portal {display:none!important}",
	});
}

test("cat public page, single-photo storyboard, captions, SEO and mobile fit", async ({
	page,
	baseURL,
}) => {
	const state = await happyWanSandbox(page, false, "hungry-cat");
	const previews: string[] = [];
	const events = await portraitObservations(page, false, previews);
	await page.setViewportSize({ width: 1440, height: 900 });
	const response = await page.goto(route);
	expect(response?.status()).toBe(200);
	expect(await response!.text()).not.toMatch(
		/minimax-h3\/reference-to-video|subject_definitions|retention_analysis|non_diegetic_music|reference_image_urls/,
	);
	expect(response?.headers()["x-robots-tag"]).toBeUndefined();
	await expect(page.locator("h1")).toHaveText("Hungry Cat at 5 AM");
	await expect(page).toHaveTitle(/Hungry Cat at 5 AM AI Video Generator/);
	await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
		"href",
		new URL(route, baseURL).href,
	);
	await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /^index,? follow/);
	await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
		"content",
		new URL("/images/hungry-cat/share.webp", baseURL).href,
	);
	await expect(page.getByRole("radio")).toHaveCount(2);
	await expect(page.getByRole("radio", { name: /768P.*181 credits/ })).toBeChecked();
	await expect(
		page.locator("#video-editor textarea, #video-editor select, #video-editor input[type=text]"),
	).toHaveCount(0);
	await expect(file(page)).toBeEnabled({ timeout: 30000 });
	const referencesPanel = page.getByRole("region", { name: "Trend references" });
	await expect(referencesPanel.locator("iframe")).toHaveCount(0);
	await expect(referencesPanel.getByRole("link")).toHaveAttribute("href", references[0].href);
	await page.route(references[0].player, (r) =>
		r.fulfill({
			contentType: "text/html",
			body: '<script>parent.postMessage({type:"MOUNTED"},"*");</script>',
		}),
	);
	await referencesPanel.getByRole("button", { name: "Load Instagram original" }).click();
	await expect(referencesPanel.locator("iframe")).toHaveAttribute("src", references[0].player);
	await referencesPanel.getByRole("button", { name: "Storyboard", exact: true }).click();
	await expect
		.poll(() =>
			page
				.locator("#video-editor img")
				.evaluateAll((nodes) => nodes.every((node) => (node as HTMLImageElement).naturalWidth > 0)),
		)
		.toBe(true);
	const urls = await page.locator("a[href], img[src], form[action]").evaluateAll((nodes) =>
		nodes.flatMap((node) => {
			const raw =
				node.getAttribute("href") ?? node.getAttribute("src") ?? node.getAttribute("action")!;
			if (raw.startsWith("data:application/x-subrip") || raw.startsWith("data:text/x-ssa"))
				return [];
			const url = new URL(raw, location.href);
			return url.origin !== location.origin ? [url.protocol + "//" + url.hostname] : [];
		}),
	);
	expect(urls).toEqual([]);
	for (const [width, height] of [
		[1440, 900],
		[1024, 768],
		[768, 1024],
		[390, 844],
		[320, 640],
	] as const) {
		await page.setViewportSize({ width, height });
		await expect(page.getByRole("button", { name: /Upload your cat/ })).toBeInViewport({
			ratio: 0.5,
		});
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
		).toBeLessThanOrEqual(1);
		if (width <= 768) {
			const story = (await page
				.getByRole("figure", { name: "Breakfast storyboard" })
				.boundingBox())!;
			expect(Math.abs(story.x + story.width / 2 - width / 2)).toBeLessThan(2);
		}
		if (width === 1440 || width === 390)
			await capture(page, width === 1440 ? "desktop" : "mobile", true);
		if (width === 320) await capture(page, "compact");
	}
	await page.getByRole("button", { name: "Show example photo" }).click();
	await expect(page.getByText("Example photo", { exact: true })).toBeVisible();
	const story = page.getByRole("figure", { name: "Breakfast storyboard" });
	const main = story.getByRole("button", { name: "Play preview" });
	for (const [time, image] of [
		["5:00am", "breakfast"],
		["5:03am", "scratch"],
		["5:06am", "sob"],
		["5:08am", "scream"],
		["5:10am", "bat"],
	] as const) {
		await story.getByRole("button", { name: new RegExp("^" + time) }).click();
		await expect(main.locator("img")).toHaveAttribute(
			"src",
			"/images/hungry-cat/" + image + ".webp",
		);
		await expect(main).toHaveText(time);
		const clockBox = (await main.locator("span").boundingBox())!;
		const frameBox = (await main.boundingBox())!;
		expect(
			Math.abs(clockBox.y + clockBox.height / 2 - frameBox.y - frameBox.height / 2),
		).toBeLessThan(2);
		expect(
			Math.abs(clockBox.x + clockBox.width / 2 - frameBox.x - frameBox.width / 2),
		).toBeLessThan(2);
		expect(clockBox.width).toBeLessThan(frameBox.width * 0.3);
	}
	await page.getByRole("button", { name: "Play storyboard" }).click();
	await page.getByRole("button", { name: "Pause storyboard" }).click();
	await story.getByRole("button", { name: /^5:10am/ }).click();
	await page.getByRole("button", { name: "Play storyboard" }).click();
	await expect(page.getByRole("button", { name: "Replay storyboard" })).toBeVisible({
		timeout: 10000,
	});
	await expect(main.locator("img")).toHaveAttribute("src", "/images/hungry-cat/bottle.webp");
	await expect(main).toHaveText("5:10am");
	await story.getByRole("button", { name: "Replay storyboard" }).click();
	await expect(story.getByRole("button", { name: "Pause preview" })).toHaveText("5:00am");
	await story.getByRole("button", { name: "Pause storyboard" }).click();
	await page.getByText("See the script and time stamps").click();
	const script = page.locator("#video-editor details");
	await expect(script.locator("dt")).toHaveText(["5:00am", "5:03am", "5:06am", "5:08am", "5:10am"]);
	await expect(script.locator("dd").first()).toContainText(
		/Yo\. I'm starving\..*off camera.*Five more minutes\./,
	);
	await expect(script.locator("dd").nth(1)).toContainText("I'm starving over here!");
	await expect(script).toContainText(/Can I eat now\?.*off camera.*It can wait\./);
	const clock = page.waitForEvent("download");
	await page.getByRole("link", { name: /Centered clock/ }).click();
	const ass = await clock;
	expect(ass.suggestedFilename()).toBe("hungry-cat-clock.ass");
	expect(await readFile(await ass.path(), "utf8")).toContain(
		"0:00:12.00,0:00:15.00,Clock,,0,0,0,,5:10am",
	);
	const download = page.waitForEvent("download");
	await page.getByRole("link", { name: /optional captions/ }).click();
	const captions = await download;
	expect(captions.suggestedFilename()).toBe("hungry-cat-at-5am.srt");
	if (process.env.CAT_CAPTURE === "true")
		await captions.saveAs(path.join(report, "hungry-cat-at-5am.srt"));
	const srt = await readFile(await captions.path(), "utf8");
	expect(srt).toContain("00:00:01,650 --> 00:00:02,700\r\nFive more minutes.");
	expect(srt).toContain("00:00:09,450 --> 00:00:10,450\r\nIt can wait.");
	expect(srt).toContain("Okay. Your water can wait too.");
	await file(page).setInputFiles(photo);
	await expect(page.getByRole("img", { name: "Your selected cat" })).toBeVisible();
	expect(events).toEqual([]);
	expect(previews).toEqual([]);
	expect(state.uploads).toBe(0);
	expect(state.received).toEqual([]);
	expect(state.errors).toEqual([]);
	for (const query of ["?lang=de", "?videoResume=1", "?videoJob=private-job"]) {
		const privateResponse = await page.goto(route + query);
		if (query.startsWith("?video"))
			await expect(page.locator("#video-editor iframe")).toHaveCount(0);
		expect(privateResponse?.headers()["x-robots-tag"]).toContain("noindex");
		await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
		await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
			"href",
			new URL(route, baseURL).href,
		);
	}
});

test("original references are isolated, permission-aware and never treated as customer results", async ({
	page,
}) => {
	const state = await happyWanSandbox(page, false, "hungry-cat");
	const previews: string[] = [];
	const events = await portraitObservations(page, true, previews);
	const requested: string[] = [];
	await page.route(/^https:\/\/www\.(?:instagram|tiktok)\.com\//, async (intercept) => {
		const request = intercept.request();
		expect(request.headers().referer).toBeUndefined();
		const post = references.find((item) => item.player === request.url());
		expect(post).toBeTruthy();
		requested.push(post!.key);
		const body =
			post!.platform === "Instagram"
				? '<script>parent.postMessage(JSON.stringify({type:"MEASURE", details:{height:99999}}),"*");parent.postMessage(JSON.stringify({type:"MOUNTED"}),"*");</script>'
				: '<script>parent.postMessage({"x-tiktok-player":true, type:"onPlayerReady"},"*");</script>';
		return intercept.fulfill({ contentType: "text/html", body });
	});
	await page.setViewportSize({ width: 1280, height: 1000 });
	const response = await page.goto(route);
	const csp = response!.headers()["content-security-policy"];
	for (const item of references) expect(csp).toContain(item.player.split("?")[0]);
	const panel = page.getByRole("region", { name: "Trend references" });
	const player = panel.locator("iframe");
	const check = async (i: number) => {
		await expect(player).toHaveCount(1);
		await expect(player).toHaveAttribute("src", references[i].player);
		await expect(panel.getByRole("link")).toHaveAttribute("href", references[i].href);
		await expect(panel.getByRole("link")).toHaveAttribute("rel", /noreferrer/);
		await expect.poll(() => requested.at(-1)).toBe(references[i].key);
	};
	await check(0);
	await expect.poll(() => previews).toContain(route + " reference_viewed ig_siamese");
	expect((await player.boundingBox())!.height).toBeLessThan(900);
	expect(previews).toHaveLength(1);
	for (const index of [1, 2]) {
		await panel.getByRole("button", { name: "Next Instagram reference" }).click();
		await check(index);
	}
	await panel.getByRole("button", { name: "TikTok", exact: true }).click();
	await check(3);
	await page.evaluate(() => {
		// Neither a same-window sender nor an untrusted origin may spoof the embed.
		const source = document.querySelector<HTMLIFrameElement>("#video-editor iframe")!.contentWindow;
		const data = { "x-tiktok-player": true, type: "onStateChange", value: 1 };
		window.dispatchEvent(
			new MessageEvent("message", { source: window, origin: "https://www.tiktok.com", data }),
		);
		window.dispatchEvent(
			new MessageEvent("message", { source, origin: "https://example.invalid", data }),
		);
	});
	await expect.poll(() => previews).toContain(route + " reference_viewed tk_black");
	expect(previews.some((s) => s.includes("tiktok_played"))).toBe(false);
	const send = async (type: string, value: number | string) => {
		await panel
			.frameLocator("iframe")
			.locator("body")
			.evaluate(
				(_, event) => {
					parent.postMessage({ "x-tiktok-player": true, ...event }, "*");
				},
				{ type, value },
			);
	};
	await send("onStateChange", 1);
	await send("onStateChange", 2);
	await send("onStateChange", 1);
	await expect.poll(() => previews).toContain(route + " tiktok_played tk_black");
	await panel.getByRole("button", { name: "Next TikTok reference" }).click();
	await check(4);
	await send("onPlayerError", "TOO_MANY_REQUESTS");
	await expect(panel.getByRole("status")).toContainText("couldn’t load");
	await expect(panel.getByRole("link", { name: "Open on TikTok" })).toHaveAttribute(
		"href",
		references[4].href,
	);
	await expect(player).toHaveCount(0);
	await expect.poll(() => previews).toContain(route + " reference_error tk_skit");
	await panel.getByRole("button", { name: "Retry TikTok" }).click();
	await check(4);
	await panel.getByRole("button", { name: "Next TikTok reference" }).click();
	await check(5);
	await panel.getByRole("button", { name: "Storyboard", exact: true }).click();
	await expect(player).toHaveCount(0);
	await page.getByRole("radio", { name: /2K/ }).check();
	await page.getByText("See the script and time stamps").click();
	await expect.poll(() => previews).toContain(route + " script_opened");
	await expect.poll(() => previews).toContain(route + " quality_selected 2k");
	expect(previews.filter((s) => s.includes("tiktok_played"))).toHaveLength(1);
	expect(previews.filter((s) => s.includes("reference_selected"))).toHaveLength(5);
	expect(previews).toContain(route + " storyboard_selected");
	expect(requested).toEqual([
		"ig_siamese",
		"ig_calico",
		"ig_ginger",
		"tk_black",
		"tk_skit",
		"tk_skit",
		"tk_original",
	]);
	expect(events).toEqual([]);
	expect(state.errors).toEqual([]);
	expect(state.received).toEqual([]);
});

test("cat photo stays local until sign-in, annual prices update and a lost response replays exactly once", async ({
	page,
	baseURL,
}) => {
	const state = await happyWanSandbox(page, false, "hungry-cat");
	const events = await portraitObservations(page);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(route);
	await expect(file(page)).toBeEnabled({ timeout: 30000 });
	const choice = page.waitForEvent("filechooser");
	await page.getByRole("button", { name: /Upload your cat/ }).click();
	await (await choice).setFiles(photo);
	await expect(page.getByRole("img", { name: "Your selected cat" })).toBeVisible();
	const quality = page.getByRole("radio", { name: /2K/ });
	await quality.check();
	await expect(price(page)).toContainText("511 credits");
	expect(state.uploads).toBe(0);
	await capture(page, "local-selection", true);
	await page.getByRole("button", { name: /Sign in to (generate|check access)/ }).click();
	await page.waitForURL((url) => url.pathname === "/login", { waitUntil: "domcontentloaded" });
	const target = new URL(new URL(page.url()).searchParams.get("redirectTo")!, baseURL);
	expect(target.pathname + target.search).toBe(route + "?videoResume=1");
	state.signedIn = true;
	state.annual = true;
	await addSessionCookieHint(page);
	await page.goto(target.href);
	await expect(page.getByRole("img", { name: "Your selected cat" })).toBeVisible({
		timeout: 30000,
	});
	await expect(quality).toBeChecked();
	await expect(price(page)).toContainText("293 credits");
	await expect(page).toHaveURL((url) => !url.searchParams.has("videoResume"));
	expect(state.uploads).toBe(0);
	await page.getByRole("button", { name: "Use this photo" }).click();
	await expect(create(page)).toHaveText("Make my cat video");
	await page.getByRole("radio", { name: /768P/ }).check();
	await expect(price(page)).toContainText("132 credits");
	await quality.check();
	await expect(price(page)).toContainText("293 credits");
	await create(page).click();
	const review = page.locator("dialog[open]");
	await expect(review).toContainText(/MiniMax H3.*15 s.*9:16.*2k/i);
	await expect(review).toContainText("293");
	await capture(page, "confirm");
	await page.keyboard.press("Escape");
	await expect(review).toHaveCount(0);
	expect(state.received).toHaveLength(0);
	state.loseResponse = true;
	await create(page).click();
	await review.getByRole("button", { name: /credits/i }).click();
	await expect.poll(() => state.received.length).toBe(1);
	expect(state.received[0]).toMatchObject({
		request: {
			hungryCat: "five-am-pov-v1",
			productKey: "video-minimax-h3",
			duration: 15,
			mode: "image-to-video",
			prompt: "Hungry Cat at 5 AM",
			aspectRatio: "9:16",
			inputAssetId: "sealed-frame",
			resolution: "2k",
			sound: true,
		},
		expectedCredits: "293",
		idempotencyKey: expect.any(String),
	});
	await expect(quality).toBeDisabled();
	await page.reload();
	await expect(quality).toBeDisabled();
	await expect(create(page)).toBeEnabled({ timeout: 30000 });
	await create(page).click();
	await expect(page).toHaveURL(/videoJob=hungry-cat-accepted/);
	expect(state.received).toEqual([state.received[0], state.received[0]]);
	await expect
		.poll(() => events)
		.toEqual([
			route + " hungry-cat upload_clicked",
			route + " hungry-cat photo_selected",
			route + " hungry-cat sign_in_clicked",
			route + " quote",
			route + " quote",
			route + " confirm",
		]);
	expect(state.uploads).toBe(1);
	await expect(page.getByRole("img", { name: "Your selected cat" })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Choose a photo to start" })).toBeVisible();
	expect(state.errors).toEqual([]);
});

test("cat photo at default quality survives header sign-in once without uploading", async ({
	page,
	baseURL,
}) => {
	const state = await happyWanSandbox(page, false, "hungry-cat");
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(route);
	await expect(file(page)).toBeEnabled({ timeout: 30000 });
	await file(page).setInputFiles(photo);
	const preview = page.getByRole("img", { name: "Your selected cat" });
	await expect(preview).toBeVisible();
	await page.getByRole("link", { name: /^sign in$/i }).click();
	await page.waitForURL((url) => url.pathname === "/login", { waitUntil: "domcontentloaded" });
	const target = new URL(new URL(page.url()).searchParams.get("redirectTo")!, baseURL);
	expect(target.pathname + target.search).toBe(route + "?videoResume=1");
	state.signedIn = true;
	await addSessionCookieHint(page);
	await page.goto(target.href);
	await expect(page.getByRole("button", { name: "Use this photo" })).toBeEnabled({
		timeout: 30000,
	});
	await expect(preview).toBeVisible();
	await expect(page.getByRole("radio", { name: /768P.*181 credits/ })).toBeChecked();
	await expect(page).toHaveURL((url) => !url.searchParams.has("videoResume"));
	// A copied login return URL must not restore the previously consumed photo again.
	await page.goto(target.href);
	await expect(page).toHaveURL((url) => !url.searchParams.has("videoResume"));
	await expect(page.getByRole("button", { name: "Choose a photo to start" })).toBeEnabled();
	await expect(preview).toHaveCount(0);
	expect(state.uploads).toBe(0);
	expect(state.received).toEqual([]);
	expect(state.errors).toEqual([]);
});

test("cat rejects generation when disabled and requires permission to upload after recovery", async ({
	page,
}) => {
	const state = await happyWanSandbox(page, true, "hungry-cat");
	state.balance = "8";
	const catalog = "**/api/rpc/videoV1/catalog**";
	await page.route(catalog, (r) =>
		r.fulfill({
			json: {
				json: {
					available: false,
					accessAllowed: false,
					maxInputBytes: 10_000_000,
					models: [],
					reasons: ["DISABLED"],
				},
			},
		}),
	);
	await page.goto(route);
	const retry = page.getByRole("button", { name: "Check again", exact: true });
	await expect(retry).toBeVisible({ timeout: 30000 });
	await file(page).setInputFiles(photo);
	await expect(page.getByText("Local preview", { exact: true })).toBeVisible();
	await expect(create(page)).toHaveCount(0);
	await page.unroute(catalog);
	await retry.click();
	const use = page.getByRole("button", { name: "Use this photo" });
	await expect(use).toBeVisible();
	expect(state.uploads).toBe(0);
	await use.click();
	const shortfall = page.locator('[data-test="hungry-cat-shortfall"]');
	await expect(shortfall).toContainText("173");
	await page.getByRole("radio", { name: /2K/ }).check();
	await expect(shortfall).toContainText("503");
	await expect(shortfall.getByRole("button", { name: /Switch to/ })).toHaveCount(0);
	expect(state.uploads).toBe(1);
	expect(state.received).toEqual([]);
	expect(state.errors).toEqual([]);
});

test("cat rejects bad files, avoids shorter clips and reuses one photo on price change", async ({
	page,
}) => {
	const state = await happyWanSandbox(page, true, "hungry-cat");
	const events = await portraitObservations(page);
	state.balance = "200";
	await page.goto(route);
	await expect(file(page)).toBeEnabled({ timeout: 30000 });
	await expect(price(page)).toHaveText(/vertical181 credits/);
	await file(page).setInputFiles({
		name: "bad.png",
		mimeType: "image/png",
		buffer: Buffer.from("invalid"),
	});
	await expect(page.locator("#video-editor [role=alert]")).toBeVisible();
	const tiny = await page.evaluate(
		() => document.createElement("canvas").toDataURL().split(",")[1]!,
	);
	await file(page).setInputFiles({
		name: "tiny.png",
		mimeType: "image/png",
		buffer: Buffer.from(tiny, "base64"),
	});
	await expect(page.getByRole("alert").filter({ hasText: "256" })).toBeVisible();
	expect(state.uploads).toBe(0);
	await file(page).setInputFiles(photo);
	await expect(create(page)).toBeEnabled();
	await page.getByRole("radio", { name: /2K/ }).check();
	await expect(page.locator('[data-test="hungry-cat-shortfall"]')).toContainText("311");
	await expect(page.locator('[data-test="hungry-cat-shortfall"] button')).toHaveCount(2);
	await capture(page, "shortfall");
	await page.getByRole("button", { name: "Switch to 768P · 181 credits" }).click();
	await expect(page.getByRole("radio", { name: /768P/ })).toBeChecked();
	expect(state.received).toHaveLength(0);
	await expect(create(page)).toHaveText("Make my cat video");
	await create(page).click();
	state.annual = true;
	await page
		.locator("dialog[open]")
		.getByRole("button", { name: /credits/i })
		.click();
	await expect(price(page)).toContainText("132 credits");
	expect(state.received).toHaveLength(1);
	await create(page).click();
	await expect(page.locator("dialog[open]")).toContainText("132");
	await page
		.locator("dialog[open]")
		.getByRole("button", { name: /credits/i })
		.click();
	await expect(page).toHaveURL(/videoJob=hungry-cat-accepted/);
	await expect
		.poll(() => events)
		.toEqual([
			route + " hungry-cat photo_selected",
			route + " quote",
			route + " confirm",
			route + " quote",
			route + " confirm",
		]);
	expect(state.received[1]).toMatchObject({
		quoteId: "updated",
		request: state.received[0]!.request,
	});
	expect(state.uploads).toBe(1);
	await file(page).setInputFiles({
		name: "broken.png",
		mimeType: "image/png",
		buffer: Buffer.from("invalid"),
	});
	await expect(page.locator("#video-editor [role=alert]")).toBeVisible();
	await expect(page.getByRole("img", { name: "Your selected cat" })).toHaveCount(0);
	await expect(create(page)).toHaveCount(0);
	await file(page).setInputFiles(photo);
	await expect(create(page)).toBeEnabled();
	await page.getByRole("button", { name: "Remove photo" }).click();
	await expect(create(page)).toHaveCount(0);
	expect(state.errors).toEqual([]);
});
