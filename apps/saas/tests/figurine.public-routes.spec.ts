import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
	expect,
	test,
	type Locator,
	type Page,
	type Request,
	type TestInfo,
} from "@playwright/test";

import { getPublicProductCatalog } from "../../../packages/ai/media/catalog/public";
import { buildFigurinePrompt } from "../modules/figurine/lib/presets";

const toolPath = "/photo-to-figurine";
const intentPath = "/api/media/guest-drafts/upload-intents";
const sealPath = "/api/media/guest-drafts/upload-preparations";
const completionPath = "/api/media/guest-drafts/upload-completions";
const submitPath = "/draft/continue/rpc/media/submitGuestGeneration";
const uploadPath = "/__figurine-test-upload";
const revision = "a".repeat(64);
const ownPhoto = resolve(__dirname, "../public/images/coloring/dog-photo.webp");

test.setTimeout(150_000);
test.use({
	contextOptions: { reducedMotion: "reduce" },
	serviceWorkers: "block",
	storageState: { cookies: [], origins: [] },
});

async function mockCapability(page: Page, reason: "REGION_EXCLUDED" | null = null) {
	await page.route("**/api/media/guest-capability", (route) =>
		route.fulfill({
			json: {
				version: "figurine-local-test",
				enabled: true,
				reason:
					reason ??
					(route.request().headers()["x-ezpic-check-trial"] === "1" ? "TRIAL_AVAILABLE" : null),
				upload: {
					mimeTypes: ["image/jpeg", "image/png", "image/webp"],
					maximumBytes: 10 * 1024 * 1024,
				},
				catalogRevision: revision,
				queueEstimate: { kind: "capacity" },
			},
		}),
	);
}

test.beforeEach(async ({ page, context, baseURL }) => {
	const origin = new URL(baseURL!).origin;
	expect(["localhost", "127.0.0.1", "[::1]"]).toContain(new URL(origin).hostname);
	await context.addCookies([
		{ name: "consent", value: "false", url: origin },
		{ name: "consent_version", value: "2", url: origin },
	]);
	// Allow the local page and its artwork to load. All API calls and writes need explicit fixtures.
	await page.route("**/*", (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin !== origin) return route.abort();
		if (
			url.pathname.startsWith("/api/") ||
			url.pathname.startsWith("/draft/continue") ||
			!["GET", "HEAD"].includes(request.method())
		) {
			return route.fulfill({ status: 404, json: null });
		}
		return route.continue();
	});
	await page.route("**/api/auth/get-session**", (route) => route.fulfill({ json: null }));
	await page.route("**/api/rpc/payments/getImagePassOffer**", (route) =>
		route.fulfill({ json: { json: { available: false } } }),
	);
	await page.route("**/api/analytics/policy", (route) =>
		route.fulfill({ json: { requiresOptIn: true, privacySignal: false } }),
	);
	const catalog = getPublicProductCatalog({
		enabledProviders: new Set(["kie"]),
		generationEnabled: true,
		disabledProductKeys: new Set(),
	});
	await page.route("**/api/rpc/media/getPublicCatalog**", (route) =>
		route.fulfill({ json: { json: { ...catalog, revision } } }),
	);
	await mockCapability(page);
});

function watchMediaRequests(page: Page) {
	const calls: Request[] = [];
	page.on("request", (request) => {
		const { pathname } = new URL(request.url());
		if (
			pathname === "/api/rpc/media/getPublicCatalog" ||
			pathname === "/api/media/guest-capability"
		)
			return;
		if (
			pathname === uploadPath ||
			/^\/(?:api\/(?:media|rpc\/media)\/|draft\/continue(?:\/|$))/.test(pathname)
		)
			calls.push(request);
	});
	return calls;
}

async function photograph(studio: Locator, testInfo: TestInfo, name: string) {
	await studio.scrollIntoViewIfNeeded();
	await expect
		.poll(() =>
			studio
				.locator("img")
				.evaluateAll(
					(images) =>
						images.length > 0 &&
						images.every((image) => (image as HTMLImageElement).naturalWidth > 0),
				),
		)
		.toBe(true);
	const path = testInfo.outputPath(`${name}.png`);
	await studio.screenshot({
		path,
		animations: "disabled",
		style: "nextjs-portal { display: none !important }",
	});
	await testInfo.attach(name, { path, contentType: "image/png" });
}

test("opens and repacks the free homepage sample by keyboard without changing the main editor draft", async ({
	page,
}, testInfo) => {
	await page.setViewportSize({ width: 1440, height: 1000 });
	const calls = watchMediaRequests(page);
	await page.goto("/");
	await page.getByRole("dialog").getByRole("button", { name: "Close previews" }).click();
	const mainPrompt = page
		.locator("#image-editor")
		.getByRole("textbox", { name: /image prompt|edit instruction/i });
	await mainPrompt.fill("Keep my separate landscape draft");
	const studio = page.getByRole("region", { name: /Unbox your mini/i });
	const pull = studio.getByRole("button", { name: "Pull to reveal" });
	await expect(pull).toHaveAttribute("aria-expanded", "false");
	await pull.scrollIntoViewIfNeeded();
	await expect(page.locator('[data-test="floating-editor-dock"]')).toBeHidden();
	await photograph(studio, testInfo, "homepage-desktop-box");
	await pull.press("Enter");
	const repack = studio.getByRole("button", { name: "Pack it up" });
	await expect(repack).toHaveAttribute("aria-expanded", "true");
	const cameraArt = studio.getByRole("img", { name: /figurine with a miniature camera/i });
	await expect(cameraArt).toBeVisible();
	const cameraSrc = await cameraArt.evaluate((image: HTMLImageElement) => image.currentSrc);
	await repack.press("Space");
	await expect(pull).toHaveAttribute("aria-expanded", "false");
	await studio.getByRole("radio", { name: "Camera" }).press("ArrowRight");
	await expect(studio.getByRole("radio", { name: "Guitar" })).toBeChecked();
	await expect(repack).toHaveAttribute("aria-expanded", "true");
	const guitarArt = studio.getByRole("img", { name: /figurine with a miniature guitar/i });
	await expect(guitarArt).toBeVisible();
	await photograph(studio, testInfo, "homepage-desktop-guitar");
	expect(await guitarArt.evaluate((image: HTMLImageElement) => image.currentSrc)).not.toBe(
		cameraSrc,
	);
	await expect(mainPrompt).toHaveValue("Keep my separate landscape draft");
	await expect(page).toHaveURL((url) => url.pathname === "/" && !url.searchParams.has("look"));
	await expect(studio.getByRole("link", { name: "Use my photo" })).toHaveAttribute(
		"href",
		`${toolPath}?look=guitar#image-editor`,
	);
	expect(calls.map((request) => request.url())).toEqual([]);
});

test.describe("390px touch screen", () => {
	test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

	test("tears open the French homepage box by touch and takes the selected look into the French editor", async ({
		page,
	}, testInfo) => {
		const calls = watchMediaRequests(page);
		await page.goto("/?lang=fr");
		const studio = page.getByRole("region", { name: /Déballez votre figurine/i });
		const touch = await page.context().newCDPSession(page);
		const send = (
			type: "touchStart" | "touchMove" | "touchEnd",
			point?: { x: number; y: number },
		) => touch.send("Input.dispatchTouchEvent", { type, touchPoints: point ? [point] : [] });
		async function center(control: Locator) {
			await control.scrollIntoViewIfNeeded();
			const box = (await control.boundingBox())!;
			return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
		}
		async function tap(control: Locator) {
			const point = await center(control);
			await expect
				.poll(() =>
					control.evaluate(
						(element, at) => element.contains(document.elementFromPoint(at.x, at.y)),
						point,
					),
				)
				.toBe(true);
			await send("touchStart", point);
			// Give the simulated finger a physical press duration.
			await new Promise<void>((release) => setTimeout(release, 80));
			await send("touchEnd");
		}
		// Keep the drag and following taps on one input device so Chromium supplies native clicks.
		try {
			await tap(page.getByRole("dialog").getByRole("button", { name: "Fermer les aperçus" }));
			await expect(page.getByRole("dialog")).toBeHidden();
			const pull = studio.getByRole("button", { name: "Tirez pour ouvrir" });
			await expect(pull).toHaveAttribute("aria-expanded", "false");
			await photograph(studio, testInfo, "homepage-mobile-box");
			const start = await center(pull);
			await send("touchStart", start);
			for (const offset of [10, 24, 42, 60]) {
				await send("touchMove", { x: start.x + offset, y: start.y });
			}
			await send("touchEnd");
			await expect(studio.getByRole("button", { name: "Refermer la boîte" })).toHaveAttribute(
				"aria-expanded",
				"true",
			);
			const cafe = studio.getByRole("radio", { name: "Carte postale au café" });
			await tap(cafe);
			await expect(cafe).toBeChecked();
			await expect(
				studio.getByRole("img", { name: /figurine de démonstration sur une carte postale/i }),
			).toBeVisible();
			await photograph(studio, testInfo, "homepage-mobile-cafe");
			expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
				390,
			);
			await expect(page).toHaveURL(
				(url) => url.pathname === "/" && url.searchParams.get("lang") === "fr",
			);
			const guitar = studio.getByRole("radio", { name: "Guitare" });
			const scrollStart = await center(guitar);
			const scrollBefore = await page.evaluate(() => window.scrollY);
			const swipe = await page.evaluateHandle(() => {
				const state = { ended: false };
				document.addEventListener(
					"scrollend",
					() => {
						state.ended = true;
					},
					{ once: true },
				);
				return state;
			});
			await send("touchStart", scrollStart);
			for (const offset of [12, 29, 51, 72]) {
				await send("touchMove", { x: scrollStart.x, y: scrollStart.y - offset });
			}
			await send("touchEnd");
			await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(scrollBefore);
			// A touch on the non-interactive legend ends any native inertial scroll.
			await tap(studio.getByText("Choisissez un style", { exact: true }));
			await expect.poll(() => swipe.evaluate((state) => state.ended)).toBe(true);
			await swipe.dispose();
			await expect(guitar).not.toBeChecked();
			await expect(cafe).toBeChecked();
			await tap(studio.getByRole("link", { name: "Utiliser ma photo" }));
			await expect(page).toHaveURL(
				(url) =>
					url.pathname === toolPath &&
					url.searchParams.get("lang") === "fr" &&
					url.searchParams.get("look") === "postcard" &&
					url.hash === "#image-editor",
				{ timeout: 30_000 },
			);
		} finally {
			await touch.detach();
		}
		await expect(page.getByRole("radio", { name: "Carte postale au café" })).toBeChecked();
		const editor = page.getByRole("region", { name: "Créez votre figurine" });
		await expect(editor.locator("button[data-reference-upload]")).toBeEnabled();
		await expect(editor.getByRole("textbox")).toHaveCount(0);
		await photograph(editor, testInfo, "tool-mobile-selected-look");
		expect(calls.map((request) => request.url())).toEqual([]);
	});
});

test("uses the uploaded image and final built-in look in exactly one guest submission after Generate", async ({
	page,
	baseURL,
}, testInfo) => {
	const calls = watchMediaRequests(page);
	const sourceAsset = "figurine-user-upload";
	const uploadLocation = new URL(uploadPath, baseURL).href;
	await page.route(`**${intentPath}`, (route) =>
		route.fulfill({
			json: {
				sessionId: "figurine-upload-session",
				assetId: sourceAsset,
				uploadUrl: uploadLocation,
				completionToken: "c".repeat(43),
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			},
		}),
	);
	await page.route(uploadLocation, (route) => route.fulfill({ status: 200, body: "" }));
	await page.route(`**${sealPath}`, (route) => route.fulfill({ json: { status: "SEALED" } }));
	await page.route(`**${completionPath}`, (route) =>
		route.fulfill({
			json: {
				status: "READY",
				claimToken: "d".repeat(43),
				continueUrl: "/draft/continue",
				accessHint: "guest-trial",
				productKey: "image-gpt-image-2",
				skuKey: "gpt-image-2-1k",
			},
		}),
	);
	await page.route("**/draft/continue", (route) =>
		route.fulfill({ json: { status: "SESSION_READY", claimOnSubmit: true } }),
	);
	const expires = new Date(Date.now() + 60 * 60_000).toISOString();
	const snapshot = {
		jobId: "local-figurine-job",
		stage: "EDITING",
		projectedDispatchAt: new Date().toISOString(),
		estimateExpiresAt: expires,
		resultExpiresAt: expires,
		resultAssetId: null,
		watermarked: true,
		trialConsumed: false,
		linkReady: false,
	};
	await page.route(`**${submitPath}`, (route) => route.fulfill({ json: { json: snapshot } }));
	await page.route("**/api/rpc/media/getGuestJob**", (route) =>
		route.fulfill({ json: { json: snapshot } }),
	);
	await page.goto(`${toolPath}?look=guitar`);
	const studio = page.getByRole("region", { name: /Unbox your mini/i });
	const editor = studio.getByRole("region", { name: "Make your figurine" });
	await expect(studio.getByRole("radio", { name: "Guitar" })).toBeChecked();
	await expect(editor.getByRole("textbox")).toHaveCount(0);
	await expect(
		editor.getByRole("button", { name: /try an instruction|prompt ideas/i }),
	).toHaveCount(0);
	await expect(editor.getByRole("img", { name: /preview of/i })).toHaveCount(0);
	const upload = editor.locator("button[data-reference-upload]");
	await expect(upload).toHaveAccessibleName(/reference image.*required/i);
	const chooser = page.waitForEvent("filechooser");
	await upload.click();
	await (await chooser).setFiles(ownPhoto);
	const ownPreview = editor.getByRole("img", { name: /preview of dog-photo\.webp/i });
	await expect(ownPreview).toHaveAttribute("src", /^blob:/);
	const previewUrl = await ownPreview.getAttribute("src");
	const cafe = studio.getByRole("radio", { name: "Café postcard" });
	await cafe.check();
	await expect(cafe).toBeChecked();
	await expect(studio.getByRole("img", { name: /sample figurine in a café/i })).toBeVisible();
	await expect(ownPreview).toHaveAttribute("src", previewUrl!);
	const generate = editor.getByRole("button", { name: "Try one free edit" });
	await expect(generate).toBeEnabled();
	await expect(editor.locator("#landing-stage-status")).not.toContainText("describe an image");
	await photograph(editor, testInfo, "tool-user-image-and-selected-look");
	const requestsFor = (path: string) =>
		calls.filter((request) => new URL(request.url()).pathname === path);
	await expect
		.poll(() => calls.map((req) => new URL(req.url()).pathname))
		.toEqual([intentPath, uploadPath, sealPath]);
	await generate.click();
	await expect
		.poll(() => calls.map((req) => new URL(req.url()).pathname), { timeout: 20_000 })
		.toContain(submitPath);
	await expect(editor.getByRole("button", { name: "View status" })).toBeVisible({
		timeout: 30_000,
	});
	await expect(editor.getByRole("textbox")).toHaveCount(0);
	const paths = calls.map((req) => new URL(req.url()).pathname);
	expect(paths.filter((path) => path !== "/api/rpc/media/getGuestJob")).toEqual([
		intentPath,
		uploadPath,
		sealPath,
		completionPath,
		"/draft/continue",
		submitPath,
	]);
	expect(requestsFor(uploadPath)[0]!.method()).toBe("PUT");
	expect(requestsFor(uploadPath)[0]!.headers()["content-type"]).toBe("image/webp");
	const photo = readFileSync(ownPhoto);
	const sha256 = createHash("sha256").update(photo).digest("hex");
	expect(requestsFor(intentPath).map((req) => req.postDataJSON())).toEqual([
		expect.objectContaining({ contentType: "image/webp", bytes: photo.length, sha256 }),
	]);
	const preset = {
		prompt: buildFigurinePrompt("postcard"),
		aspectRatio: "1:1",
		productKey: "image-gpt-image-2",
		skuKey: "gpt-image-2-1k",
	};
	expect(requestsFor(completionPath).map((req) => req.postDataJSON())).toEqual([
		expect.objectContaining({ ...preset, sha256, sessionId: "figurine-upload-session" }),
	]);
	const handoff = new URLSearchParams(requestsFor("/draft/continue")[0]!.postData() ?? "");
	expect(handoff.get("returnTo")).toBe(`${toolPath}?look=postcard`);
	expect(handoff.get("claimOnSubmit")).toBe("1");
	expect(requestsFor(submitPath).map((req) => req.postDataJSON().json)).toEqual([
		expect.objectContaining({
			...preset,
			sourceAssetId: sourceAsset,
			claimDraft: expect.any(Object),
			idempotencyKey: expect.any(String),
		}),
	]);
});

test("restores the photo and selected look when a visitor returns from sign-in", async ({
	page,
	baseURL,
}) => {
	await mockCapability(page, "REGION_EXCLUDED");
	const calls = watchMediaRequests(page);
	await page.goto(`${toolPath}?lang=fr&look=guitar`);
	const editor = page.getByRole("region", { name: "Créez votre figurine" });
	const chooser = page.waitForEvent("filechooser");
	await editor.locator("button[data-reference-upload]").click();
	await (await chooser).setFiles(ownPhoto);
	await editor
		.getByRole("button", { name: "Se connecter pour continuer avec cette photo" })
		.click();
	await page.waitForURL((url) => url.pathname === "/login", {
		waitUntil: "domcontentloaded",
		timeout: 30_000,
	});
	const destination = new URL(new URL(page.url()).searchParams.get("redirectTo")!, baseURL);
	expect(destination.pathname).toBe(toolPath);
	expect(destination.searchParams.get("lang")).toBe("fr");
	expect(destination.searchParams.get("look")).toBe("guitar");
	expect(destination.searchParams.get("authDraft")).toBeTruthy();
	await page.goBack();
	await expect(page.getByRole("radio", { name: "Guitare" })).toBeChecked();
	await expect(editor.getByRole("img", { name: /dog-photo\.webp/i })).toBeVisible();
	await expect(editor.getByRole("textbox")).toHaveCount(0);
	expect(calls.map((request) => request.url())).toEqual([]);
});
