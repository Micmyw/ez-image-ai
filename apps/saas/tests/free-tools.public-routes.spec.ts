import { readFile } from "node:fs/promises";
import path from "node:path";

import { expect, type Page, test } from "@playwright/test";
import { unzipSync } from "fflate";
import sharp from "sharp";

import { freeImageTools } from "../modules/free-tools/catalog";
import { screenshotUrl, toolContent } from "../modules/free-tools/content";

test.describe.configure({ timeout: 120_000 });
test.beforeEach(async ({ context, baseURL }) => {
	await context.addCookies([
		{ name: "consent", value: "false", url: baseURL! },
		{ name: "consent_version", value: "2", url: baseURL! },
	]);
});

const sample = (name: string) => path.resolve("public/images/image-tools", name);
const btn = (page: Page, name: string) =>
	page.locator("#tool").getByRole("button", { name, exact: true });
const picker = (page: Page) => page.locator("#tool input[type=file]");

async function download(page: Page, name: string) {
	const target = btn(page, name);
	await expect(target).toBeEnabled({ timeout: 30000 });
	const [file] = await Promise.all([page.waitForEvent("download"), target.click()]);
	expect(await file.failure()).toBeNull();
	return { name: file.suggestedFilename(), data: await readFile(await file.path()) };
}
async function noOverflow(page: Page) {
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}
async function toolReady(page: Page, route: string) {
	await page.goto(route, { waitUntil: "domcontentloaded" });
	await expect(btn(page, "Try this photo")).toBeVisible();
	// Keyboard interaction also verifies hydration before the file-input event.
	const split = page.getByRole("slider", { name: "Compare before and after" });
	await expect(split).toBeEnabled({ timeout: 30000 });
	await split.press("End");
	await expect(split).toHaveAttribute("aria-valuetext", "100% original, 0% result");
}

test("the English homepage groups image tools before models with working menus at both sizes", async ({
	page,
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.goto("/", { waitUntil: "domcontentloaded" });
	await page
		.getByRole("button", { name: "Close previews", exact: true })
		.click({ timeout: 8000 })
		.catch(() => {});
	await expect(
		page.locator("#image-editor + [data-image-discovery] #image-tools + #models + #editing-ideas"),
	).toBeVisible();
	const tiles = page.locator("#image-tool-list a");
	await expect(tiles).toHaveCount(14);
	await expect(tiles.nth(3)).toHaveAttribute("href", "/reference-image-editor");
	await expect(tiles.nth(3).locator("img")).toHaveCount(2);
	const destinations = await page
		.locator("[data-image-discovery] a[href]")
		.evaluateAll((links) => links.map((link) => link.getAttribute("href")));
	expect(destinations.filter((href) => !href?.startsWith("/") || href.startsWith("//"))).toEqual([
		"#examples",
	]);
	expect(
		(await tiles.evaluateAll((list) => list.map((a) => a.getAttribute("href")))).slice(0, 3),
	).toEqual(freeImageTools.map((item) => item.href));
	await expect(page.locator("#featured-image-models li:visible")).toHaveCount(9);
	await expect(page.locator("#models [data-model-example]")).toHaveCount(0);
	const ideas = page.locator("#editing-ideas [data-editing-idea]:visible");
	await expect(ideas).toHaveCount(4);
	await page
		.locator("#image-tools")
		.evaluate((node) => node.scrollIntoView({ behavior: "instant" }));
	await expect(page.locator("[data-viewport-editor-dock]:visible")).toHaveCount(0);
	await page.getByRole("button", { name: "Next image tools" }).click();
	await expect
		.poll(() => page.locator("#image-tool-list").evaluate((node) => node.scrollLeft))
		.toBeGreaterThan(100);
	await page.getByRole("button", { name: "All tools", exact: true }).click();
	const gif = page.locator('#image-tool-list a[href="/ai-gif-generator"] img');
	await expect(gif).toHaveAttribute("src", /animation\.webp$/);
	await page.getByRole("button", { name: "Play GIF preview" }).click();
	await expect(gif).toHaveAttribute("src", /origami-hummingbird\.gif$/);
	await expect
		.poll(() => gif.evaluate((node) => (node as HTMLImageElement).naturalWidth))
		.toBeGreaterThan(0);
	await page.getByRole("button", { name: "Pause GIF preview" }).click();
	await expect(gif).toHaveAttribute("src", /animation\.webp$/);
	await expect(
		page.getByRole("button", { name: "Show less", exact: true }).first(),
	).toHaveAttribute("aria-expanded", "true");
	expect(
		await page
			.locator("#image-tool-list")
			.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
	).toBe(true);
	await page.locator('#image-tools button[aria-expanded="true"]').click();
	for (const width of [320, 390, 640, 641, 768, 1024, 1101, 1201, 1440]) {
		await page.setViewportSize({ width, height: 900 });
		await noOverflow(page);
		await expect(ideas).toHaveCount(width <= 640 ? 2 : 4);
		await expect(ideas.first()).toHaveCSS("cursor", "pointer");
		const positions = await ideas.evaluateAll((cards) =>
			cards.map((card) => Math.round(card.getBoundingClientRect().top)),
		);
		expect(new Set(positions).size).toBe(1);
	}
	const image = page.locator('[data-test="studio-image-menu"]');
	await image.press("Enter");
	await expect(page.locator(".studio-navigation-popover .studio-image-categories a")).toHaveCount(
		10,
	);
	await page.keyboard.press("Escape");
	await expect(image).toBeFocused();
	await page.locator('[data-test="studio-free-menu"]').press("Enter");
	for (const { href } of freeImageTools) {
		await expect(page.locator('.studio-navigation-popover a[href="' + href + '"]')).toBeVisible();
		await expect(page.locator('[data-footer-group="free"] a[href="' + href + '"]')).toHaveCount(1);
	}
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(page.locator(".studio-navigation-popover:visible")).toHaveCount(0);
	await expect(page.locator("#featured-image-models li:visible")).toHaveCount(3);
	await page.getByRole("button", { name: "Show more models" }).click();
	await expect(page.locator("#featured-image-models li:visible")).toHaveCount(9);
	await noOverflow(page);
	await page.getByRole("button", { name: "Show fewer models" }).click();
	await page.locator("#editing-ideas").scrollIntoViewIfNeeded();
	await expect(page.locator("[data-viewport-editor-dock]:visible")).toHaveCount(0);
	const allIdeas = page.getByRole("link", { name: "View all 13", exact: true });
	await expect(allIdeas).toHaveAttribute("href", "#examples");
	await allIdeas.click();
	await expect(page.locator("#examples-title")).toBeInViewport();
	await page.locator("#examples").getByRole("button", { name: "Portraits", exact: true }).click();
	await expect(page.locator("#prompt-gallery article:visible")).toHaveCount(3);
	await allIdeas.press("Enter");
	await expect(page.locator("#examples-title")).toBeInViewport();
	await expect(page.locator("#prompt-gallery article:visible")).toHaveCount(13);
	await expect(page.locator("#show-all-examples")).toHaveAttribute("aria-pressed", "true");
	const birthday = page.locator('#prompt-gallery [data-example="birthdayPortrait"]');
	const art = await birthday.locator("img").boundingBox();
	const tag = await birthday.locator(".showcase-tag").boundingBox();
	expect(tag!.x - art!.x).toBeGreaterThanOrEqual(art!.width * 0.39);
	await page.locator('[data-test="header-navigation-trigger"]').click();
	const group = page.locator(
		'[data-test="header-navigation-drawer"] [data-navigation-group="free"]',
	);
	await group.locator("summary").click();
	await expect(group.locator("a:visible")).toHaveCount(3);
	await group.locator('a[href="/compress-image"]').click();
	await expect(page).toHaveURL(/\/compress-image$/, { timeout: 30_000 });
	await expect(page.locator("h1")).toHaveText("Compress Image");
});

test("the three public pages use local images and URLs and have no translated duplicates", async ({
	page,
	request,
	baseURL,
}) => {
	const sitemap = await (await request.get("/sitemap.xml")).text();
	for (const { href, englishLabel } of freeImageTools) {
		const response = await page.goto(href);
		expect(response?.status()).toBe(200);
		expect(response?.headers()["content-security-policy"]).not.toContain("wasm-unsafe-eval");
		const canonical = new URL(href, baseURL).href;
		await expect(page.locator("h1")).toHaveText(englishLabel);
		await expect(page.locator('link[rel="canonical"]')).toHaveAttribute("href", canonical);
		await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /^index, follow/);
		expect(sitemap.split("<loc>" + canonical + "</loc>")).toHaveLength(2);
		expect(sitemap).not.toContain(href + "?lang=");
		expect(
			await page.locator("main a[href],main img[src]").evaluateAll((nodes) =>
				nodes.every((node) => {
					const value = node.getAttribute("href") ?? node.getAttribute("src")!;
					return new URL(value, location.href).origin === location.origin;
				}),
			),
		).toBe(true);
		await expect
			.poll(() =>
				page
					.locator("#tool figure img")
					.evaluateAll(
						(images) => images.filter((node) => (node as HTMLImageElement).naturalWidth > 0).length,
					),
			)
			.toBe(2);
		for (const width of [320, 390, 768, 1024, 1201, 1440]) {
			await page.setViewportSize({ width, height: 844 });
			await noOverflow(page);
		}
		const fallback = await request.get(href + "?lang=fr");
		expect(fallback.headers()["x-robots-tag"]).toBe("noindex, follow");
		expect((await request.get(href + "?job=private")).headers()["x-robots-tag"]).toBe(
			"noindex, nofollow",
		);
	}
});

test("preparation guides link directly to the matching browser tools without JavaScript", async ({
	request,
}) => {
	for (const [guide, tools] of [
		["/docs/quick-start", ["/heic-to-jpg", "/compress-image"]],
		["/blog/private-image-editing-workflow", ["/blur-image"]],
	] as const) {
		const response = await request.get(guide);
		expect(response.status()).toBe(200);
		const html = (await response.text()).replace(/<script[\s\S]*?<\/script>/g, "");
		const article = html.match(/<article\b[\s\S]*?<\/article>/)?.[0];
		for (const href of tools) expect(article).toContain(`href="${href}"`);
	}
});

test("guides show real tool screenshots, support keyboard enlargement and keep edits during section jumps", async ({
	page,
}) => {
	for (const { id, href } of freeImageTools) {
		await page.setViewportSize({ width: 1440, height: 900 });
		await toolReady(page, href);
		const guide = page.locator("[data-tool-guide]");
		const sections = toolContent[id].guide;
		const jumps = page.getByRole("navigation", { name: "Guide sections" });
		await expect(guide.locator("figure")).toHaveCount(sections.length);
		const first = await guide.innerText();
		for (const [i, chapter] of sections.entries()) {
			await page.setViewportSize({ width: [1440, 390, 320, 375][i]!, height: 844 });
			await jumps.getByRole("link", { name: chapter.link, exact: true }).click();
			const section = guide.locator("#" + chapter.id);
			await expect(section.getByRole("heading", { name: chapter.heading })).toBeInViewport();
			await expect(jumps.getByRole("link", { name: chapter.link, exact: true })).toHaveAttribute(
				"aria-current",
				"location",
			);
			const image = section.locator("figure img");
			await expect(image).toHaveAttribute("src", screenshotUrl(chapter.shot));
			const dimensions = await image.evaluate(async (element) => {
				const photo = element as HTMLImageElement;
				await photo.decode();
				return [photo.naturalWidth, photo.naturalHeight];
			});
			expect(dimensions).toEqual([chapter.shot.width, chapter.shot.height]);
			const zoom = section.getByRole("button", { name: /Enlarge screenshot/ });
			await zoom.press("Enter");
			const dialog = page.getByRole("dialog", { name: chapter.heading });
			await expect(dialog).toBeVisible();
			await expect(dialog.locator("img")).toHaveAttribute("src", screenshotUrl(chapter.shot));
			const frame = dialog.getByRole("region", { name: "Enlarged screenshot" });
			expect(await frame.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
			await dialog.getByRole("button", { name: "Zoom in" }).click();
			expect(
				await frame.evaluate((node) => {
					const image = node.querySelector("img")!;
					return (
						image.clientWidth === image.naturalWidth &&
						node.clientHeight <= window.innerHeight &&
						node.scrollHeight >= image.clientHeight
					);
				}),
			).toBe(true);
			await dialog.getByRole("button", { name: "Fit screenshot" }).click();
			await noOverflow(page);
			await page.keyboard.press("Escape");
			await expect(dialog).toBeHidden();
			await expect(zoom).toBeFocused();
		}
		expect((await guide.innerText()).replace(/\s+/g, " ")).toBe(first.replace(/\s+/g, " "));
		await jumps.getByRole("link", { name: "Back to tool" }).click();
		await btn(page, "Try this photo").click();
		const save = btn(
			page,
			id === "heic" ? "Download JPG" : id === "blur" ? "Download PNG" : "Download image",
		);
		await expect(save).toBeEnabled({ timeout: 30000 });
		await jumps.getByRole("link", { name: "FAQ" }).click();
		await expect(page.locator("#questions h2")).toBeInViewport();
		await jumps.getByRole("link", { name: "Back to tool" }).click();
		await expect(page.locator("#tool")).toBeInViewport();
		await expect(save).toBeEnabled();
	}
});

test("compresses to a target, protects originals and packs only successful files with distinct names", async ({
	page,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await toolReady(page, "/compress-image");
	await btn(page, "Try this photo").click();
	const jpeg = await download(page, "Download image");
	expect(await sharp(jpeg.data).metadata()).toMatchObject({
		format: "jpeg",
		width: 1440,
		height: 960,
	});
	const source = await readFile(sample("kingfisher.jpg"));
	expect(jpeg.data.length).toBeLessThan(source.length);
	await expect(
		page.locator("#tool").getByRole("link", { name: "AI image editor" }),
	).toHaveAttribute("href", "/");
	await btn(page, "Target size").click();
	const target = page.getByRole("spinbutton", { name: "Target per image (KB)" });
	await target.fill("1.5");
	await expect(page.getByText(/Choose a whole number/)).toBeVisible();
	await expect(btn(page, "Download image")).toBeDisabled();
	await target.fill("100");
	const smaller = await download(page, "Download image");
	expect(smaller.data.byteLength).toBeLessThanOrEqual(100_000);
	await target.fill("1");
	await expect(page.getByText(/Above target/)).toBeVisible();
	await target.fill("900");
	const kept = await download(page, "Download original");
	expect(kept.data.equals(source)).toBe(true);
	await btn(page, "Clear").click();
	await expect(btn(page, "Choose images")).toBeFocused();
	const file = { name: "private-image-fixture.jpg", mimeType: "image/jpeg", buffer: source };
	const bad = { ...file, buffer: Buffer.from("not a photo") };
	const posts: string[] = [];
	page.on("request", (r) => {
		if (r.method() === "POST" || r.url().includes(file.name)) posts.push(r.url());
	});
	await picker(page).setInputFiles([file, file, bad]);
	const zip = await download(page, "Download ZIP (2)");
	const entries = unzipSync(zip.data);
	expect(Object.keys(entries)).toEqual([
		"private-image-fixture-compressed.jpg",
		"private-image-fixture-compressed (2).jpg",
	]);
	for (const image of Object.values(entries))
		expect((await sharp(image).metadata()).width).toBe(1440);
	await page.locator("#tool li").last().getByRole("button").first().click();
	await expect(page.locator('#tool [role="alert"]')).toHaveText(/still JPG/);
	await btn(page, "Remove photo 3").click();
	await expect(btn(page, "Download ZIP (2)")).toBeEnabled();
	await noOverflow(page);
	expect(posts).toEqual([]);
});

test("accepts a drop or paste and keeps a valid batch when adding too many files", async ({
	page,
}) => {
	await toolReady(page, "/compress-image");
	const drop = page.getByRole("group", { name: "Choose a photo or try the example" });
	const files = await page.evaluateHandle(async () => {
		const blob = await (await fetch("/images/image-tools/kingfisher.jpg")).blob();
		const data = new DataTransfer();
		data.items.add(new File([blob], "pasted.jpg", { type: "image/jpeg" }));
		return data;
	});
	await drop.dispatchEvent("drop", { dataTransfer: files });
	const first = await download(page, "Download image");
	await picker(page).setInputFiles(Array(10).fill(sample("street.jpg")));
	await expect(page.locator('#tool [role="alert"]')).toHaveText(/up to 10 images/);
	await expect(btn(page, "Download image")).toBeEnabled();
	await btn(page, "Clear").click();
	await page.evaluate(
		(data) =>
			document.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true })),
		files,
	);
	const pasted = await download(page, "Download image");
	expect(pasted.data.equals(first.data)).toBe(true);
	expect(pasted.name).toBe("pasted-compressed.jpg");
	await files.dispose();
});

test("preserves PNG alpha, flattens to white for JPG and holds a small original when needed", async ({
	page,
}) => {
	await toolReady(page, "/compress-image");
	const buffer = await sharp({
		create: { width: 192, height: 96, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
	})
		.composite([
			{
				input: {
					create: {
						width: 96,
						height: 96,
						channels: 4,
						background: { r: 215, g: 95, b: 27, alpha: 1 },
					},
				},
				left: 96,
				top: 0,
			},
		])
		.png({ palette: true })
		.toBuffer();
	await picker(page).setInputFiles({ name: "logo.png", mimeType: "image/png", buffer });
	const unchanged = await download(page, "Download original");
	expect(unchanged.data.equals(buffer)).toBe(true);
	await page.getByLabel("Output format").selectOption("image/jpeg");
	const jpg = await download(page, "Download image");
	const layers = page.locator("#tool img");
	await expect(layers).toHaveCount(2);
	for (const layer of await layers.all()) await expect(layer).not.toHaveCSS("clip-path", "none");
	const rgb = await sharp(jpg.data).raw().toBuffer();
	expect(Math.min(...rgb.subarray(0, 3))).toBeGreaterThan(245);
	await page.getByLabel("Output format").selectOption("image/webp");
	const webp = await download(page, "Download image");
	expect(await sharp(webp.data).metadata()).toMatchObject({ format: "webp", hasAlpha: true });
	expect((await sharp(webp.data).raw().toBuffer())[3]).toBe(0);
	await btn(page, "Clear").click();
	const raw = await sharp(await readFile(sample("blur.webp")))
		.ensureAlpha()
		.raw()
		.toBuffer();
	for (let i = 3; i < raw.length; i += 4) raw[i] = i < 440 * 4 ? 0 : 128;
	const png = await sharp(raw, { raw: { width: 440, height: 330, channels: 4 } })
		.png({ compressionLevel: 0 })
		.toBuffer();
	await picker(page).setInputFiles({ name: "portrait.png", mimeType: "image/png", buffer: png });
	const reduced = await download(page, "Download image");
	expect(reduced.data.length).toBeLessThan(png.length);
	const pixels = await sharp(reduced.data).raw().toBuffer();
	expect(pixels[3]).toBe(0);
	expect(pixels[441 * 4 + 3]).toBe(128);
	await btn(page, "Clear").click();
	const portrait = await sharp(sample("kingfisher.jpg"))
		.resize(400, 800)
		.jpeg({ quality: 98 })
		.toBuffer();
	await picker(page).setInputFiles({
		name: "portrait.jpg",
		mimeType: "image/jpeg",
		buffer: portrait,
	});
	await expect(btn(page, "Download image")).toBeEnabled();
	const bounds = (await page
		.getByRole("slider", { name: "Compare before and after" })
		.boundingBox())!;
	expect(bounds.width / bounds.height).toBeCloseTo(0.5, 2);
});

async function stroke(page: Page, x: number, y: number, right: number, bottom: number) {
	const canvas = page.getByLabel("Photo editing canvas");
	await canvas.scrollIntoViewIfNeeded();
	const box = (await canvas.boundingBox())!;
	await page.mouse.move(box.x + x * box.width, box.y + y * box.height);
	await page.mouse.down();
	await page.mouse.move(box.x + right * box.width, box.y + bottom * box.height, { steps: 8 });
	await page.mouse.up();
}

test("draws local effects with undo, protects covers and exports the original resolution", async ({
	page,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await toolReady(page, "/blur-image");
	const photo = await sharp(sample("street.jpg")).resize(1400, 1800).png().toBuffer();
	await picker(page).setInputFiles({ name: "portrait.png", mimeType: "image/png", buffer: photo });
	const canvas = page.getByLabel("Photo editing canvas");
	await expect(canvas).toBeVisible();
	const bounds = (await canvas.boundingBox())!;
	expect(bounds.width / bounds.height).toBeCloseTo(1400 / 1800, 2);
	await expect(btn(page, "Download PNG")).toBeDisabled();
	await btn(page, "Cover").click();
	await btn(page, "Rectangle").click();
	await stroke(page, 0.1, 0.15, 0.4, 0.45);
	const pixel = () =>
		canvas.evaluate((node) => {
			const canvas = node as HTMLCanvasElement;
			return [
				...canvas.getContext("2d")!.getImageData(canvas.width * 0.25, canvas.height * 0.3, 1, 1)
					.data,
			];
		});
	const solid = [18, 18, 26, 255];
	await expect.poll(pixel).toEqual(solid);
	await btn(page, "Original").click();
	await expect.poll(pixel).not.toEqual(solid);
	await btn(page, "Show edits").click();
	await btn(page, "Undo").click();
	await expect(btn(page, "Download PNG")).toBeDisabled();
	await btn(page, "Redo").click();
	await expect.poll(pixel).toEqual(solid);
	await btn(page, "Pixelate").click();
	await btn(page, "Ellipse").click();
	await stroke(page, 0.8, 0.8, 0.48, 0.48);
	await btn(page, "Blur").click();
	await btn(page, "Brush").click();
	await stroke(page, 0.7, 0.15, 0.84, 0.35);
	await noOverflow(page);
	const partial = await download(page, "Download PNG");
	expect(await sharp(partial.data).metadata()).toMatchObject({
		format: "png",
		width: 1400,
		height: 1800,
	});
	const at = async (file: Buffer, left: number, top: number) => [
		...(await sharp(file)
			.ensureAlpha()
			.extract({ left, top, width: 1, height: 1 })
			.raw()
			.toBuffer()),
	];
	expect(await at(partial.data, 350, 540)).toEqual(solid);
	expect(await at(partial.data, 5, 5)).toEqual(await at(photo, 5, 5));
	expect(await at(partial.data, 896, 1152)).not.toEqual(await at(photo, 896, 1152));
	expect(await at(partial.data, 1078, 450)).not.toEqual(await at(photo, 1078, 450));
	await btn(page, "Apply to whole image").click();
	const whole = await download(page, "Download PNG");
	expect(await at(whole.data, 350, 540)).toEqual(solid);
	expect(await at(whole.data, 5, 5)).not.toEqual(await at(photo, 5, 5));
	await btn(page, "Change photo").click();
	await btn(page, "Try this photo").click();
	await expect(btn(page, "Undo")).toBeEnabled();
	await btn(page, "Undo").click();
	await btn(page, "Brush").click();
	await canvas.press("Enter");
	await canvas.press("Shift+ArrowRight");
	await canvas.press("Enter");
	await expect(btn(page, "Download PNG")).toBeEnabled();
	await expect(btn(page, "Redo")).toBeDisabled();
});

test("blurs the whole image without Canvas filter support and keeps opaque edges", async ({
	page,
}) => {
	await page.addInitScript(() => {
		Reflect.deleteProperty(CanvasRenderingContext2D.prototype, "filter");
	});
	await toolReady(page, "/blur-image");
	const pattern = Buffer.alloc(96 * 128 * 3);
	for (let i = 0; i < pattern.length; i += 3) pattern.fill(i % 2 === 0 ? 255 : 0, i, i + 3);
	const file = await sharp(pattern, { raw: { width: 128, height: 96, channels: 3 } })
		.png()
		.toBuffer();
	await picker(page).setInputFiles({ name: "stripes.png", mimeType: "image/png", buffer: file });
	await btn(page, "Apply to whole image").click();
	const blurred = await download(page, "Download PNG");
	const pixels = await sharp(blurred.data).ensureAlpha().raw().toBuffer();
	expect(pixels[0]).toBeLessThan(250);
	expect(pixels[64 * 4]).toBeLessThan(155);
	expect(pixels[64 * 4]).toBeGreaterThan(100);
	expect(pixels[3]).toBe(255);
	expect(pixels.at(-1)).toBe(255);
});

test("loads the HEIC worker only on demand and exports a valid still JPG without uploading", async ({
	page,
}) => {
	const workers: string[] = [];
	const posts: string[] = [];
	page.on("worker", (worker) => workers.push(worker.url()));
	await toolReady(page, "/heic-to-jpg");
	expect(workers).toHaveLength(0);
	page.on("request", (r) => {
		if (r.method() === "POST" || r.url().includes("private-camera")) posts.push(r.url());
	});
	await picker(page).setInputFiles({
		name: "private-camera.HEIC",
		mimeType: "",
		buffer: await readFile(sample("railway.heic")),
	});
	const jpg = await download(page, "Download JPG");
	expect(jpg.name).toBe("private-camera.jpg");
	expect(await sharp(jpg.data).metadata()).toMatchObject({
		format: "jpeg",
		width: 960,
		height: 540,
	});
	expect(workers.some((url) => url.startsWith("blob:"))).toBe(true);
	const decoder = page.workers().find((worker) => worker.url().startsWith("blob:"))!;
	await decoder.evaluate(() => {
		Reflect.set(globalThis, "photoReads", 0);
		globalThis.addEventListener("message", () => {
			Reflect.set(globalThis, "photoReads", Reflect.get(globalThis, "photoReads") + 1);
		});
	});
	await page.getByRole("slider", { name: "Quality" }).press("Home");
	const smaller = await download(page, "Download JPG");
	expect(smaller.data.length).toBeLessThan(jpg.data.length);
	const reads = () => decoder.evaluate(() => Reflect.get(globalThis, "photoReads"));
	expect(await reads()).toBe(0);
	await picker(page).setInputFiles(sample("railway.heic"));
	await expect(btn(page, "Download ZIP (2)")).toBeEnabled({ timeout: 30_000 });
	expect(await reads()).toBe(1);
	await btn(page, "Remove photo 2").click();
	await expect(btn(page, "Download JPG")).toBeEnabled();
	expect(await reads()).toBe(1);
	await btn(page, "Clear").click();
	await picker(page).setInputFiles(sample("street.jpg"));
	await expect(page.locator('#tool [role="alert"]')).toHaveText(/HEIC or HEIF/);
	await expect(btn(page, "Download JPG")).toBeDisabled();
	expect(posts).toEqual([]);
});

test("the magnifier follows the pointer and keyboard without changing the comparison or the file", async ({
	page,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await toolReady(page, "/compress-image");
	const split = page.getByRole("slider", { name: "Compare before and after" });
	await split.press("ArrowLeft");
	const button = btn(page, "Inspect details");
	const panel = page.locator("#tool [data-inspect]");
	const bounds = (await panel.boundingBox())!;
	const lens = panel.locator("div[aria-hidden] > span");
	await button.press("Enter");
	await expect(button).toHaveAttribute("aria-pressed", "true");
	await expect(split).toBeHidden();
	await expect(panel.locator('input[type="range"]')).toBeDisabled();
	await expect(lens).toBeVisible();
	const detail = (await lens.locator("img").first().boundingBox())!;
	expect(detail.width / bounds.width).toBeCloseTo(2.5, 2);
	const initial = (await lens.boundingBox())!;
	await button.press("Shift+ArrowRight");
	await expect
		.poll(async () => (await lens.boundingBox())!.x - initial.x)
		.toBeCloseTo(bounds.width / 10, 1);
	const x = bounds.x + bounds.width * 0.6;
	await page.mouse.move(x, bounds.y + bounds.height * 0.5);
	await expect
		.poll(async () => {
			const box = (await lens.boundingBox())!;
			return Math.abs(box.x + box.width / 2 - x);
		})
		.toBeLessThan(2);
	await button.press("Escape");
	await expect(lens).toHaveCount(0);
	await expect(split).toBeEnabled();
	await expect(split).toHaveValue("99");
	await btn(page, "Try this photo").click();
	await expect(btn(page, "Download image")).toBeEnabled();
	const before = await download(page, "Download image");
	await button.click();
	await expect(lens).toBeVisible();
	expect((await download(page, "Download image")).data.equals(before.data)).toBe(true);
	await noOverflow(page);
});

test("file limits and quality presets update the saved photo and the batch warnings", async ({
	page,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await toolReady(page, "/compress-image");
	await btn(page, "Try this photo").click();
	await btn(page, "Target size").click();
	const target = page.getByRole("spinbutton", { name: "Target per image (KB)" });
	for (const kb of [50, 100, 200]) {
		const preset = btn(page, kb + " KB");
		await preset.click();
		await expect(preset).toHaveAttribute("aria-pressed", "true");
		await expect(target).toHaveValue(String(kb));
		await expect(page.getByText("Within the " + kb + " KB limit")).toBeVisible();
		await expect(btn(page, "Download image")).toBeInViewport({ ratio: 1 });
		const photo = await download(page, "Download image");
		expect(photo.data.length).toBeLessThanOrEqual(kb * 1000);
	}
	await picker(page).setInputFiles(sample("street.jpg"));
	await target.fill("1");
	await expect(page.locator("#tool li").getByText("Above target", { exact: false })).toHaveCount(2);
	await expect(btn(page, "Download ZIP (2)")).toBeEnabled();
	await btn(page, "200 KB").click();
	await expect(btn(page, "Download ZIP (2)")).toBeEnabled();
	await expect(page.locator("#tool li").getByText("Above target", { exact: false })).toHaveCount(0);
	await btn(page, "Quality").click();
	await page.getByRole("button", { name: /Detail\s*92%/ }).click();
	await expect(page.getByRole("slider", { name: "Quality", exact: true })).toHaveValue("92");
	await noOverflow(page);

	await toolReady(page, "/heic-to-jpg");
	await btn(page, "Try this photo").click();
	let previous = 0;
	for (const q of [70, 80, 90]) {
		const preset = page
			.getByRole("group", { name: "Quality presets" })
			.getByRole("button", { name: new RegExp(q + "%") });
		await preset.click();
		await expect(preset).toHaveAttribute("aria-pressed", "true");
		await expect(page.getByRole("slider", { name: "Quality", exact: true })).toHaveValue(String(q));
		const photo = await download(page, "Download JPG");
		expect(photo.data.length).toBeGreaterThan(previous);
		previous = photo.data.length;
	}
	await btn(page, "Inspect details").click();
	await expect(page.locator("#tool [data-inspect=true] img")).toHaveCount(2);
	await noOverflow(page);
});

test("the brush matches the shorter edge and undo shortcuts keep selection outlines out of the PNG", async ({
	page,
}) => {
	await toolReady(page, "/blur-image");
	await btn(page, "Try this photo").click();
	await btn(page, "Undo").click();
	await btn(page, "Brush").click();
	const canvas = page.getByLabel("Photo editing canvas");
	await canvas.hover();
	const bounds = (await canvas.boundingBox())!;
	const cursor = page.locator("#tool canvas + span");
	await expect(cursor).toBeVisible();
	const diameter = Math.min(bounds.width, bounds.height);
	expect((await cursor.boundingBox())!.width).toBeCloseTo(diameter * 0.12, 1);
	await page.getByRole("slider", { name: "Brush size" }).press("End");
	await canvas.hover();
	expect((await cursor.boundingBox())!.width).toBeCloseTo(diameter * 0.55, 1);
	await btn(page, "Rectangle").click();
	await btn(page, "Cover").click();
	await canvas.hover({ position: { x: bounds.width * 0.24, y: bounds.height * 0.21 } });
	await page.mouse.down();
	await page.mouse.move(bounds.x + bounds.width * 0.79, bounds.y + bounds.height * 0.69, {
		steps: 4,
	});
	await expect(cursor).toBeVisible();
	await page.mouse.up();
	await expect(cursor).toHaveCount(0);
	await canvas.press("Control+z");
	await expect(btn(page, "Download PNG")).toBeDisabled();
	await canvas.press("Control+Shift+z");
	await expect(btn(page, "Download PNG")).toBeEnabled();
	await canvas.press("Meta+z");
	await expect(btn(page, "Download PNG")).toBeDisabled();
	await canvas.press("Control+y");
	const png = await download(page, "Download PNG");
	const center = await sharp(png.data)
		.ensureAlpha()
		.extract({ left: 512, top: 384, width: 1, height: 1 })
		.raw()
		.toBuffer();
	expect([...center]).toEqual([18, 18, 26, 255]);
});
