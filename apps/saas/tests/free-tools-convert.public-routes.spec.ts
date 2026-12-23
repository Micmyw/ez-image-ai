import { readFile } from "node:fs/promises";
import path from "node:path";

import { expect, type Page, test } from "@playwright/test";
import { unzipSync } from "fflate";
import sharp from "sharp";

test.use({ viewport: { width: 320, height: 844 }, hasTouch: true });
test.describe.configure({ timeout: 120_000 });
test.beforeEach(async ({ context, baseURL }) => {
	await context.addCookies([
		{ name: "consent", value: "false", url: baseURL! },
		{ name: "consent_version", value: "2", url: baseURL! },
	]);
});

const button = (page: Page, name: string) =>
	page.locator("#tool").getByRole("button", { name, exact: true });

async function open(page: Page, route: string) {
	await page.goto(route, { waitUntil: "domcontentloaded" });
	await expect(button(page, "Try this photo")).toBeEnabled({ timeout: 30_000 });
	const tool = page.locator("#tool");
	return {
		input: tool.getByLabel("Select local images"),
		format: tool.getByLabel("Output format"),
		width: tool.getByRole("spinbutton", { name: "Max width (px)" }),
		height: tool.getByRole("spinbutton", { name: "Max height (px)" }),
	};
}

async function save(page: Page, label: string, filename: string) {
	const action = button(page, label);
	await expect(action).toBeEnabled({ timeout: 30_000 });
	const [download] = await Promise.all([page.waitForEvent("download"), action.click()]);
	expect(download.suggestedFilename()).toBe(filename);
	return readFile(await download.path());
}

async function capturePng(page: Page) {
	const tool = page.locator("#tool");
	await expect(tool.getByRole("img")).toHaveJSProperty("naturalHeight", 480);
	await page.addStyleTag({ content: "nextjs-portal { visibility: hidden; }" });
	const viewport = page.viewportSize()!;
	const height = Math.ceil((await tool.boundingBox())!.height) + 320;
	await page.setViewportSize({ width: viewport.width, height });
	await tool.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
	const bounds = (await tool.boundingBox())!;
	await page.screenshot({
		path: test.info().outputPath("heic-png-320.png"),
		clip: {
			x: 0,
			y: Math.floor(bounds.y),
			width: viewport.width,
			height: Math.ceil(bounds.height),
		},
	});
	await page.setViewportSize(viewport);
}

test("HEIC export keeps the selected format and fits each rotated photo inside the size limits", async ({
	page,
}) => {
	const { input, format, width, height } = await open(page, "/heic-to-jpg");
	const file = path.resolve("public/images/image-tools/railway.heic");
	await format.selectOption("image/png");
	await input.setInputFiles(file);
	const first = await save(page, "Download PNG", "railway.png");
	expect(await sharp(first).metadata()).toMatchObject({ format: "png", width: 960, height: 540 });
	await button(page, "Rotate right").click();
	await button(page, "Resize").click();
	await width.fill("320");
	await height.fill("480");
	const portrait = { width: 270, height: 480 };
	const resized = await save(page, "Download PNG", "railway.png");
	expect(await sharp(resized).metadata()).toMatchObject({ format: "png", ...portrait });
	// A stretched or cropped landscape can have the right dimensions, too.
	const expected = await sharp(first).rotate(90).resize(18, 32).removeAlpha().raw().toBuffer();
	const actual = await sharp(resized).resize(18, 32).removeAlpha().raw().toBuffer();
	const error = expected.reduce((sum, v, i) => sum + Math.abs(v - actual[i]!), 0);
	expect(error / expected.length).toBeLessThan(6);
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
	await capturePng(page);

	await format.selectOption("image/jpeg");
	const jpg = await save(page, "Download JPG", "railway.jpg");
	expect(await sharp(jpg).metadata()).toMatchObject({ format: "jpeg", ...portrait });
	await format.selectOption("image/webp");
	const webp = await save(page, "Download WebP", "railway.webp");
	expect(await sharp(webp).metadata()).toMatchObject({ format: "webp", ...portrait });

	await input.setInputFiles(file);
	const archive = unzipSync(await save(page, "Download ZIP (2)", "converted-photos.zip"));
	expect(Object.keys(archive).sort()).toEqual(["railway (2).webp", "railway.webp"]);
	expect(await sharp(archive["railway.webp"]!).metadata()).toMatchObject({
		format: "webp",
		...portrait,
	});
	expect(await sharp(archive["railway (2).webp"]!).metadata()).toMatchObject({
		format: "webp",
		width: 320,
		height: 180,
	});
});

test("compression applies the white background only to JPG and never enlarges the source", async ({
	page,
}) => {
	const { input, format, width, height } = await open(page, "/compress-image");
	// The left half is transparent. The right half is solid blue.
	const size = { width: 80, height: 40 };
	const buffer = await sharp({
		create: { ...size, channels: 4, background: "transparent" },
	})
		.composite([
			{
				input: { create: { width: 40, height: 40, channels: 4, background: "blue" } },
				left: 40,
				top: 0,
			},
		])
		.png()
		.toBuffer();
	await input.setInputFiles({ name: "alpha.png", mimeType: "image/png", buffer });
	await format.selectOption("image/jpeg");
	await button(page, "Resize").click();
	await width.fill("160");
	await height.fill("120");
	const jpg = await save(page, "Download image", "alpha-compressed.jpg");
	expect(await sharp(jpg).metadata()).toMatchObject({ format: "jpeg", ...size });
	const rgb = await sharp(jpg).raw().toBuffer();
	const left = 20 * size.width + 20;
	const right = left + 40;
	expect(Math.min(...rgb.subarray(left * 3, left * 3 + 3))).toBeGreaterThan(245);
	expect(rgb[right * 3]).toBeLessThan(10);
	expect(rgb[right * 3 + 2]).toBeGreaterThan(245);

	await format.selectOption("image/webp");
	const webp = await save(page, "Download image", "alpha-compressed.webp");
	expect(await sharp(webp).metadata()).toMatchObject({ format: "webp", ...size });
	const alpha = await sharp(webp).extractChannel("alpha").raw().toBuffer();
	expect(alpha[left]).toBe(0);
	expect(alpha[right]).toBe(255);

	await height.fill("");
	await width.fill("40");
	await format.selectOption("image/png");
	const png = await save(page, "Download image", "alpha-compressed.png");
	expect(await sharp(png).metadata()).toMatchObject({
		format: "png",
		width: 40,
		height: 20,
		hasAlpha: true,
	});
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
