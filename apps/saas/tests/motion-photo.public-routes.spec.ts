import path from "node:path";

import { expect, test } from "@playwright/test";

import { addSessionCookieHint } from "./helpers/session-cookie";

test.beforeEach(async ({ baseURL, context, page }) => {
	test.setTimeout(90_000);
	await context.addCookies([{ name: "consent", value: "false", url: new URL("/", baseURL).href }]);
	await page.route("**/api/analytics/traffic", (route) => route.fulfill({ status: 204 }));
});

for (const action of ["See layers", "Try sample", "Use my photo"] as const) {
	test(`a first mobile tap on ${action} survives delayed hydration`, async ({ page }) => {
		await page.setViewportSize({ width: 360, height: 800 });
		await page.emulateMedia({ reducedMotion: "reduce" });
		const scripts = Promise.withResolvers<void>();
		await page.route(/\/_next\/static\/[^?]+\.js(?:\?.*)?$/, async (route) => {
			await scripts.promise;
			await route.continue();
		});
		const preview = page.locator("#motion-photo");
		try {
			await page.goto("/#motion-photo", { waitUntil: "commit" });
			await preview.getByRole("button", { name: action, exact: true }).click();
			await expect(preview.locator("img[src]")).toHaveCount(0);
		} finally {
			scripts.resolve();
		}
		if (action === "See layers") {
			await expect(preview.getByRole("slider", { name: "Layer spacing" })).toBeVisible();
			await expect(preview.locator(".motion-labels span")).toHaveCount(4);
			await preview.getByRole("button", { name: "See photo", exact: true }).click();
			await expect(preview.getByRole("slider", { name: "Preview position" })).toBeVisible();
		} else {
			const dialog = page.getByRole("dialog", { name: "Animate a photo" });
			await expect(dialog).toBeVisible();
			await expect(
				dialog.locator(action === "Try sample" ? "canvas" : ".motion-drop"),
			).toBeVisible();
		}
	});
}

test("homepage samples load on demand, scrub, separate and pause off screen", async ({
	page,
}, testInfo) => {
	await page.goto("/#image-editor");
	const preview = page.locator("#motion-photo");
	await expect(preview.locator("canvas,video")).toHaveCount(0);
	await expect(preview.locator("img[src]")).toHaveCount(0);
	await preview.scrollIntoViewIfNeeded();
	const button = (name: string) => preview.getByRole("button", { name, exact: true });
	await expect(button("Paper balloons")).toHaveAttribute("aria-pressed", "true");
	await expect(button("Pause preview")).toBeVisible();
	const canvas = preview.locator("canvas");
	await expect(canvas).toBeVisible();
	// The introduction opens the actual masks once, then shows the exported motion.
	await expect(preview.locator(".motion-labels span")).toHaveCount(4);
	await expect(preview.locator(".motion-surface")).toHaveCount(0, { timeout: 6_000 });
	const range = preview.getByRole("slider", { name: "Preview position" });
	await expect.poll(() => range.inputValue()).not.toBe("0");
	await button("Pause preview").click();
	await range.press("Home");
	const frame = () =>
		canvas.evaluate((element) => (element as HTMLCanvasElement).toDataURL("image/webp", 0.4));
	const still = await frame();
	await range.press("End");
	expect((await frame()) === still).toBe(true);
	await range.press("Home");
	await range.press("PageUp");
	expect((await frame()) !== still).toBe(true);
	await button("See layers").click();
	await expect(preview.getByText("Foreground")).toBeVisible();
	const spacing = preview.getByRole("slider", { name: "Layer spacing" });
	await spacing.press("Home");
	await expect(spacing).toHaveValue("0");
	await expect(preview.locator(".motion-labels")).toHaveCSS("opacity", "0");
	await spacing.press("End");
	await expect(spacing).toHaveValue("1000");
	await expect(preview.locator(".motion-labels")).toHaveCSS("opacity", "1");
	await preview.screenshot({ path: testInfo.outputPath("layers.png") });
	for (const label of ["Hummingbird", "Lighthouse", "Paper balloons"]) {
		await button(label).click();
		await expect(canvas).toBeVisible();
		await button("See layers").click();
		await expect(preview.locator(".motion-labels span")).toHaveCount(
			label === "Paper balloons" ? 4 : 3,
		);
		await button("See photo").click();
	}
	await button("Play preview").click();
	await expect(button("Paper balloons")).toHaveAttribute("aria-pressed", "true");
	await expect(canvas).toBeVisible();
	await expect(button("Pause preview")).toBeVisible();
	await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
	await expect(button("Play preview")).toBeVisible();
});

test("mobile photo loop stays local, respects reduced motion and downloads a clean vertical video", async ({
	page,
}, testInfo) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto("/#quick-start");
	const preview = page.locator("#motion-photo");
	const open = preview.getByRole("button", { name: "Use my photo" });
	await preview.getByRole("button", { name: "Hummingbird" }).click();
	await expect(preview.getByRole("button", { name: "Play preview", exact: true })).toBeVisible();
	await expect(preview.locator("canvas")).toHaveCount(0);
	const writes: string[] = [];
	page.on("request", (request) => {
		if (request.method() === "POST" && /\/api\/(media|rpc\/media)/.test(request.url()))
			writes.push(request.url());
	});
	await open.click();
	const dialog = page.getByRole("dialog", { name: "Animate a photo" });
	const input = dialog.locator('input[type="file"]');
	await input.setInputFiles({
		name: "invalid.jpg",
		mimeType: "image/jpeg",
		buffer: Buffer.from("invalid image"),
	});
	await expect(dialog.getByRole("alert")).toContainText("Couldn’t open");
	await input.setInputFiles(path.resolve("public/images/models/nano-2-moon-tram.webp"));
	await dialog.getByRole("button", { name: "Lock screen" }).click();
	await dialog.getByRole("button", { name: "Float" }).click();
	await expect(dialog.getByRole("button", { name: "Play camera move" })).toBeVisible();
	const canvas = dialog.locator("canvas");
	await canvas.press("ArrowRight");
	await expect(canvas).toHaveAttribute("width", "512");
	await expect(canvas).toHaveAttribute("height", "1024");
	expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
	await dialog.screenshot({ path: testInfo.outputPath("lock.png") });
	const file = page.waitForEvent("download");
	await dialog.getByRole("button", { name: "Save loop" }).click();
	const movie = await file;
	expect(movie.suggestedFilename()).toMatch(/^photo-motion\.(mp4|webm)$/);
	await movie.saveAs(testInfo.outputPath(movie.suggestedFilename()));
	const download = dialog.getByRole("link", { name: "Download again" });
	await expect(download).toHaveAttribute("href", /^blob:/);
	const dimensions = await download.evaluate(async (element) => {
		const video = document.createElement("video");
		video.muted = true;
		video.src = (element as HTMLAnchorElement).href;
		await video.play();
		video.pause();
		return [video.videoWidth, video.videoHeight];
	});
	expect(dimensions).toEqual([512, 1024]);
	await input.setInputFiles({
		name: "bad-replacement.png",
		mimeType: "image/png",
		buffer: Buffer.from("truncated"),
	});
	await expect(dialog.getByRole("alert")).toContainText("Couldn’t open");
	await expect(download).toBeVisible();
	await input.setInputFiles(path.resolve("public/images/models/seedream-lite-kingfisher.webp"));
	await dialog.getByRole("button", { name: "Lock screen" }).click();
	await expect(canvas).toHaveAttribute("width", "512");
	await expect(dialog.getByRole("button", { name: "Lock screen" })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(download).toHaveCount(0);
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(open).toBeFocused();
	expect(writes).toEqual([]);
});

test("an uploaded photo splits locally and the downloaded video keeps independent motion", async ({
	page,
}, testInfo) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto("/#motion-photo");
	await page.locator("#motion-photo").getByRole("button", { name: "Use my photo" }).click();
	const dialog = page.getByRole("dialog", { name: "Animate a photo" });
	// A new photo, without any preset metadata. The circles are equally high.
	const png = await page.evaluate(() => {
		const c = document.createElement("canvas");
		c.width = 640;
		c.height = 420;
		const ctx = c.getContext("2d")!;
		ctx.fillStyle = "white";
		ctx.fillRect(0, 0, 640, 420);
		for (const [x, r, color] of [
			[120, 35, "blue"],
			[320, 48, "green"],
			[520, 72, "red"],
		] as const) {
			ctx.fillStyle = color;
			ctx.beginPath();
			ctx.arc(x, 200, r, 0, Math.PI * 2);
			ctx.fill();
		}
		return c.toDataURL().split(",")[1]!;
	});
	await dialog.locator("input[type=file]").setInputFiles({
		name: "circles.png",
		mimeType: "image/png",
		buffer: Buffer.from(png, "base64"),
	});
	const button = (name: string) => dialog.getByRole("button", { name, exact: true });
	await expect(button("Depth")).toHaveAttribute("aria-pressed", "true");
	await expect(button("Edit layers · 4")).toBeVisible();
	await dialog.getByRole("slider", { name: "Strength" }).fill("130");
	const file = page.waitForEvent("download");
	await button("Save loop").click();
	const download = await file;
	await download.saveAs(testInfo.outputPath(download.suggestedFilename()));
	const distance = await dialog
		.getByRole("link", { name: "Download again" })
		.evaluate(async (el) => {
			const video = document.createElement("video");
			video.muted = true;
			video.src = (el as HTMLAnchorElement).href;
			await video.play();
			video.pause();
			const c = document.createElement("canvas");
			c.width = video.videoWidth;
			c.height = video.videoHeight;
			const ctx = c.getContext("2d")!;
			async function separation(time: number) {
				const ready = new Promise((resolve) => (video.onseeked = resolve));
				video.currentTime = time;
				await ready;
				ctx.drawImage(video, 0, 0);
				const row = ctx.getImageData(0, 200, c.width, 1).data;
				let red = 0,
					blue = 0,
					nr = 0,
					nb = 0;
				for (let x = 0; x < c.width; x++) {
					const diff = row[x * 4]! - row[x * 4 + 2]!;
					if (diff > 128) {
						red += x;
						nr++;
					}
					if (diff < -128) {
						blue += x;
						nb++;
					}
				}
				return red / nr - blue / nb;
			}
			return (await separation(0.5)) - (await separation(1.5));
		});
	// A rigid translation would preserve the distance between the centers.
	expect(distance).toBeGreaterThan(20);
	await button("Edit layers · 4").click();
	await expect(dialog.locator(".motion-labels span")).toHaveCount(4);
	await button("Remove object 1").click();
	await expect(dialog.locator(".motion-labels span")).toHaveCount(3);
	await button("Trace an object").click();
	const box = (await dialog.getByLabel("Trace an object").boundingBox())!;
	const at = (x: number, y: number) =>
		page.mouse.move(box.x + x * box.width, box.y + y * box.height);
	await at(0.1, 0.33);
	await page.mouse.down();
	await at(0.26, 0.33);
	await at(0.26, 0.62);
	await at(0.1, 0.62);
	await page.mouse.up();
	await expect(button("Remove object 3")).toBeVisible();
	await button("Apply layers").click();
	await expect(button("Edit layers · 4")).toBeVisible();
	await expect(dialog.getByRole("link", { name: "Download again" })).toHaveCount(0);
});

test("a photo without a distinct subject offers tracing and never claims automatic depth", async ({
	page,
}) => {
	await page.goto("/#motion-photo");
	await page.locator("#motion-photo").getByRole("button", { name: "Use my photo" }).click();
	const dialog = page.getByRole("dialog", { name: "Animate a photo" });
	const buffer = await page.evaluate(() => {
		const canvas = document.createElement("canvas");
		canvas.getContext("2d")!.fillRect(0, 0, 300, 150);
		return canvas.toDataURL().split(",")[1]!;
	});
	await dialog.locator("input[type=file]").setInputFiles({
		name: "plain.png",
		mimeType: "image/png",
		buffer: Buffer.from(buffer, "base64"),
	});
	await expect(dialog.getByText("No clear outline found.", { exact: false })).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Depth" })).toHaveAttribute(
		"aria-pressed",
		"false",
	);
	await dialog.getByRole("button", { name: "Trace an object" }).click();
	await dialog.locator("canvas").click();
	await expect(dialog.getByRole("alert")).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Apply layers" })).toBeDisabled();
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog.getByRole("button", { name: "Change photo" })).toBeVisible();
});

test("the GTA tile opens the same car portrait preset at both sizes", async ({
	page,
}, testInfo) => {
	await page.goto("/#motion-photo");
	await page.addStyleTag({ content: "nextjs-portal { visibility:hidden; }" });
	const ideas = page.locator("#quick-start");
	const card = page.locator('[data-quick-start="gta-6-wallpaper"]');
	await ideas.getByRole("button", { name: "See layers", exact: true }).click();
	await expect(ideas.locator(".motion-labels")).toHaveCSS("opacity", "1");
	await expect(ideas.locator(".quick-start-grid .quick-start-card")).toHaveCount(4);
	await expect(ideas.locator('[data-quick-start="birthday-card"]')).toHaveCount(0);
	for (const width of [1440, 360]) {
		await page.setViewportSize({ width, height: 970 });
		await card.scrollIntoViewIfNeeded();
		await expect
			.poll(() =>
				card
					.locator("img")
					.first()
					.evaluate((img: HTMLImageElement) => img.naturalWidth),
			)
			.toBeGreaterThan(0);
		await expect(card).toHaveAttribute(
			"href",
			"/gta-6-wallpaper#scene=sports-car&format=phone&mode=photo",
		);
		await ideas
			.locator(".quick-start-grid")
			.screenshot({ path: testInfo.outputPath("gta-" + width + ".png") });
		await ideas.screenshot({ path: testInfo.outputPath("homepage-" + width + ".png") });
	}
	await card.click();
	await expect(page).toHaveURL(/\/gta-6-wallpaper#scene=sports-car/, { timeout: 30000 });
	await expect(page.getByRole("button", { name: "Use Sports Car scene" })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(page.locator(".gta-workbench")).toHaveAttribute("data-input-mode", "photo");
	await expect(page.locator(".gta-screen-options button").first()).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await expect(
		page.locator('.gta-workbench img[src*="wallpaper-car-photo"]').first(),
	).toBeVisible();
	await page
		.locator(".gta-workbench [data-wallpaper-source]")
		.screenshot({ path: testInfo.outputPath("gta-destination.png") });
});

test("fine layers keep a guest photo local until sign-in and confirmation", async ({
	page,
}, testInfo) => {
	await page.setViewportSize({ width: 320, height: 680 });
	const posts: string[] = [];
	await page.route("**/api/auth/get-session**", (route) => route.fulfill({ json: null }));
	await page.route(/\/api\/(media\/temporary-references|rpc\/media\/submitGeneration)/, (route) => {
		posts.push(route.request().method());
		return route.abort();
	});
	await page.goto("/#motion-photo");
	await page.addStyleTag({ content: "nextjs-portal {visibility:hidden;}" });
	await page
		.locator("#motion-photo")
		.getByRole("button", { name: "Try sample", exact: true })
		.click();
	const dialog = page.getByRole("dialog", { name: "Animate a photo" });
	await dialog.getByRole("button", { name: /Banana 3/ }).click();
	await expect(dialog.getByRole("link", { name: "Sign in to continue" })).toHaveAttribute(
		"href",
		"/login",
	);
	await expect(dialog).toContainText("Reserve 36 credits");
	await expect(dialog).toContainText("charge 27 credits and return 9");
	expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
	await dialog.screenshot({ path: testInfo.outputPath("fine-guest.png") });
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await expect(dialog.getByRole("button", { name: "Save loop" })).toBeVisible();
	expect(posts).toEqual([]);
});

for (const [locale, sample, quote] of [
	["de", "Beispiel testen", "27 Credits und geben 9 wieder frei"],
	["es", "Probar ejemplo", "27 créditos y devolvemos 9"],
	["fr", "Essayer l’exemple", "27 crédits et vous en rendons 9"],
] as const) {
	test(`fine layers explain the credit hold in ${locale}`, async ({ page }, testInfo) => {
		await page.setViewportSize({ width: 320, height: 680 });
		await page.route("**/api/auth/get-session**", (route) => route.fulfill({ json: null }));
		await page.goto(`/?lang=${locale}#motion-photo`);
		await page.locator("#motion-photo").getByRole("button", { name: sample, exact: true }).click();
		const dialog = page.getByRole("dialog");
		await dialog.getByRole("button", { name: /Banana 3/ }).click();
		await expect(dialog).toContainText(quote);
		await expect(dialog).toContainText("36");
		expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
		await dialog.screenshot({ path: testInfo.outputPath(`fine-quote-${locale}.png`) });
	});
}

for (const [count, charged, released] of [
	[4, "36", "0"],
	[3, "27", "9"],
	[0, "0", "36"],
] as const) {
	test(`fine layers wait for consent, recover one request and settle ${count} layers`, async ({
		page,
	}, testInfo) => {
		test.setTimeout(100000);
		await addSessionCookieHint(page);
		await page.setViewportSize({ width: 360, height: 820 });
		const assetId = "aa3391af-1536-4569-b703-74af4af958b7";
		const userId = "bb3391af-1536-4569-b703-74af4af958b8";
		const jobId = "cc3391af-1536-4569-b703-74af4af958b9";
		const productKey = "image-nano-banana-3",
			skuKey = "nano-banana-3-layers-1k";
		const submitted: unknown[] = [];
		let catalogReads = 0;
		let uploads = 0;
		let layers: string[] = [];
		let approved = false;
		let expire = true;
		let revoked = false;
		let downloadedLayers = 0;
		let balanceReads = 0;
		let statusReads = 0;
		await page.route("**/*", async (route) => {
			const req = route.request(),
				url = new URL(req.url());
			const path = url.pathname;
			if (!["127.0.0.1", "localhost"].includes(url.hostname)) return route.abort();
			const reply = (json: unknown) => route.fulfill({ json: { json } });
			if (path === "/api/auth/get-session")
				return route.fulfill({
					json: {
						session: {
							id: "ui",
							userId,
							token: "ui-only",
							expiresAt: new Date(Date.now() + 3600000).toISOString(),
						},
						user: {
							id: userId,
							email: "test@localhost",
							name: "UI Test",
							emailVerified: true,
							isAnonymous: false,
							onboardingComplete: true,
							role: "user",
							image: null,
						},
					},
				});
			if (path === "/api/media/temporary-references") {
				uploads++;
				expect(req.headers()["content-type"]).toBe("image/png");
				expect(req.postDataBuffer()?.subarray(1, 4).toString()).toBe("PNG");
				return route.fulfill({
					json: {
						assetId,
						token: "test-token",
						expiresAt: new Date(Date.now() + 600000).toISOString(),
					},
				});
			}
			if (path === "/api/rpc/media/getCreditAccount") {
				balanceReads++;
				return reply({
					hasPaidImageAccess: true,
					spendableCredits: "100",
					creditDebt: "0",
					reservedCredits: "0",
					adminTestSkuKeys: [],
				});
			}
			if (path === "/api/rpc/media/getPublicCatalog" || path === "/api/media/catalog") {
				catalogReads++;
				return route.abort();
			}
			if (path === "/api/rpc/media/submitGeneration") {
				submitted.push(req.postDataJSON().json);
				if (submitted.length === 1) return route.abort();
				return reply({ job: { id: jobId, status: "RESERVED" } });
			}
			if (path === "/api/rpc/media/getJob") {
				statusReads++;
				const version = approved ? 2 : 1;
				return reply({
					id: jobId,
					version,
					productKey,
					skuKey,
					input: { sourceAssetId: assetId },
					status: !approved ? "FINALIZING" : count ? "SUCCEEDED" : "FAILED",
					creditsReserved: "36",
					creditsCharged: approved ? charged : "0",
					creditsReleased: approved ? released : "0",
					assets:
						approved && !revoked
							? layers.slice(0, count).map((_, i) => ({
									id: "out-" + i,
									contentVersion: "fixture-version-" + i,
									visibleUntil: new Date(Date.now() + 600_000).toISOString(),
									preview: { url: "/mock-layer/" + i + "?signed=" + (expire ? 1 : 2) },
								}))
							: [],
				});
			}
			if (path.startsWith("/mock-layer/")) {
				if (url.search === "?signed=1") return route.fulfill({ status: 403 });
				downloadedLayers++;
				return route.fulfill({
					body: Buffer.from(layers[Number(path.slice(-1))]!, "base64"),
					contentType: "image/png",
				});
			}
			if (path.startsWith("/api/")) return route.fulfill({ status: 503 });
			return route.continue();
		});
		await page.goto("/#motion-photo");
		await page.addStyleTag({ content: "nextjs-portal {visibility:hidden;}" });
		layers = await page.evaluate(() =>
			Array.from({ length: 4 }, (_, index) => {
				const c = document.createElement("canvas");
				c.width = 512;
				c.height = 360;
				const ctx = c.getContext("2d")!;
				ctx.fillStyle = ["#123456", "#24ace2", "#ffee87", "#e73540"][index]!;
				if (index === 0) ctx.fillRect(0, 0, c.width, c.height);
				else {
					ctx.beginPath();
					ctx.arc(130 * index, 200, 46, 0, Math.PI * 2);
					ctx.fill();
				}
				return c.toDataURL().split(",")[1]!;
			}),
		);
		const dialog = page.getByRole("dialog", { name: "Animate a photo" });
		const button = (name: string) => dialog.getByRole("button", { name, exact: true });
		const open = async () => {
			await page
				.locator("#motion-photo")
				.getByRole("button", { name: "Try sample", exact: true })
				.click();
			await button("Banana 3 · Fine layers 1K · PNG").click();
		};
		await open();
		await expect(button("Upload and separate")).toBeEnabled();
		await expect(dialog).toContainText("Reserve 36 credits");
		await expect(dialog).toContainText("9 per layer");
		await expect(dialog).toContainText("charge 27 credits and return 9");
		expect(uploads).toBe(0);
		expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
		await dialog.screenshot({ path: testInfo.outputPath("fine-confirm.png") });
		await button("Upload and separate").click();
		await expect(dialog.getByRole("alert")).toContainText("Couldn’t confirm");
		await button("Close").click();
		await open();
		await button("Check request").click();
		await expect(dialog.getByRole("status")).toContainText("Separating");
		await expect(dialog).toContainText("36 credits on hold");
		await expect(dialog).not.toContainText("credits charged");
		expect(submitted).toHaveLength(2);
		expect(submitted[0]).toEqual(submitted[1]);
		expect(submitted[0]).toMatchObject({
			expectedCredits: "36",
			productKey,
			fundingSource: "CREDITS",
			confirmDuplicate: true,
			input: { kind: "image-to-image", skuKey, sourceAssetId: assetId },
		});
		expect(uploads).toBe(1);
		expect(catalogReads).toBe(0);
		await expect(button("Apply layers")).toHaveCount(0);
		approved = true;
		await expect(dialog).toContainText(charged + " credits charged", { timeout: 15000 });
		await expect(dialog).not.toContainText("credits on hold");
		if (released !== "0") await expect(dialog).toContainText(released + " credits returned");
		else await expect(dialog).not.toContainText("credits returned");
		if (!count) {
			await expect(dialog.getByRole("alert")).toContainText("No complete set");
			await expect(button("Apply layers")).toHaveCount(0);
			await dialog.screenshot({ path: testInfo.outputPath("fine-release.png") });
			await button("Review and try again").click();
			await expect(dialog).toContainText("Reserve 36 credits");
			expect(submitted).toHaveLength(2);
			return;
		}
		await expect(dialog.getByRole("alert")).toContainText("Couldn’t open", { timeout: 15000 });
		expire = false;
		await button("Check request").click();
		await expect(dialog.locator(".motion-labels span")).toHaveCount(count);
		await dialog.screenshot({ path: testInfo.outputPath(`fine-mock-${count}.png`) });
		if (count === 3) {
			await button("Apply layers").click();
			await button("See layers · 3").click();
			await expect(dialog).toContainText("27 credits charged");
			await expect(dialog).toContainText("9 credits returned");
			expect(submitted).toHaveLength(2);
			return;
		}
		const png = page.waitForEvent("download");
		await dialog.locator(".motion-parts button").last().click();
		const cutout = await png;
		expect(cutout.suggestedFilename()).toBe("layer-4.png");
		await cutout.saveAs(testInfo.outputPath("mock-layer-4.png"));
		await button("Apply layers").click();
		await expect(button("See layers · 4")).toBeVisible();
		const movie = page.waitForEvent("download");
		await button("Save loop").click();
		const download = await movie;
		await download.saveAs(testInfo.outputPath("mock-" + download.suggestedFilename()));
		await button("See layers · 4").click();
		await button("Use on-device layers").click();
		const priorBalance = balanceReads,
			priorStatus = statusReads;
		await expect(button("Edit layers · 4")).toBeVisible();
		await expect(dialog.getByRole("link", { name: "Download again" })).toHaveCount(0);
		await button("Banana 3 · Fine layers 1K · PNG").click();
		await expect(button("Apply layers")).toBeVisible();
		expect(statusReads).toBeGreaterThan(priorStatus);
		expect(balanceReads).toBe(priorBalance);
		expect(downloadedLayers).toBe(count);

		await button("Apply layers").click();
		await button("See layers · 4").click();
		await button("Use on-device layers").click();
		revoked = true;
		await button("Banana 3 · Fine layers 1K · PNG").click();
		await expect(dialog.getByRole("alert")).toContainText("Couldn’t open");
		await expect(button("Apply layers")).toHaveCount(0);
		expect(downloadedLayers).toBe(count);
		expect(submitted).toHaveLength(2);
		expect(uploads).toBe(1);
	});
}
