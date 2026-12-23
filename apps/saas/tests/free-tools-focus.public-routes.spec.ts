import path from "node:path";

import { expect, type Page, test } from "@playwright/test";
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

async function start(page: Page, buffer: Buffer) {
	await page.goto("/blur-image", { waitUntil: "domcontentloaded" });
	await expect(button(page, "Soften background")).toBeEnabled({ timeout: 30_000 });
	await button(page, "Soften background").click();
	await page.getByLabel("Select local images").setInputFiles({
		name: "portrait.png",
		mimeType: "image/png",
		buffer,
	});
	await expect(button(page, "Blur background")).toHaveAttribute("aria-pressed", "true");
	await expect(button(page, "Ellipse")).toHaveAttribute("aria-pressed", "true");
	const canvas = page.getByLabel("Photo editing canvas");
	await expect(canvas).toBeVisible();
	return canvas;
}

async function download(page: Page) {
	const [file] = await Promise.all([
		page.waitForEvent("download"),
		button(page, "Download PNG").click(),
	]);
	expect(file.suggestedFilename()).toBe("portrait-edited.png");
	return sharp(await file.path())
		.ensureAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true });
}

test("tap to protect a subject, resize the oval and restore it after moving the focus", async ({
	page,
}) => {
	// Use a photo larger than the editing preview and compare patches on the exported grid.
	const width = 1536,
		height = 1024;
	const input = await sharp(path.resolve("public/images/image-tools/street.jpg"))
		.resize(width, height)
		.png()
		.toBuffer();
	const original = await sharp(input).ensureAlpha().raw().toBuffer();
	const canvas = await start(page, input);
	const bounds = (await canvas.boundingBox())!;
	const tap = (x: number) =>
		canvas.tap({ position: { x: x * bounds.width, y: bounds.height / 2 } });
	const patch = (data: Buffer, x: number) => {
		const start = (width * (height / 2) + Math.round(width * x) - 16) * 4;
		return data.subarray(start, start + 32 * 4);
	};
	await tap(0.44);
	await expect(button(page, "Download PNG")).toBeEnabled();
	const first = await download(page);
	expect(first.info).toMatchObject({ width, height });
	expect(patch(first.data, 0.44).equals(patch(original, 0.44))).toBe(true);
	expect(patch(first.data, 0.69).equals(patch(original, 0.69))).toBe(false);
	expect(patch(first.data, 0.9).equals(patch(original, 0.9))).toBe(false);
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

	await page.addStyleTag({ content: "nextjs-portal { visibility: hidden; }" });
	await page.setViewportSize({ width: 320, height: 1280 });
	const tool = page.locator("#tool");
	await tool.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
	await tool.screenshot({ path: test.info().outputPath("foreground-320.png") });
	await page.setViewportSize({ width: 320, height: 844 });
	await page.getByRole("slider", { name: "Focus size" }).press("End");
	const enlarged = await download(page);
	expect(patch(enlarged.data, 0.69).equals(patch(original, 0.69))).toBe(true);
	await tap(0.9);
	const moved = await download(page);
	expect(patch(moved.data, 0.9).equals(patch(original, 0.9))).toBe(true);
	expect(patch(moved.data, 0.44).equals(patch(original, 0.44))).toBe(false);
	await button(page, "Undo").click();
	expect((await download(page)).data.equals(enlarged.data)).toBe(true);
	await button(page, "Undo").click();
	await expect(button(page, "Download PNG")).toBeDisabled();
});

test("a reversed focus rectangle preserves real detail and batch covers stay above background blur", async ({
	page,
}) => {
	// Force the software path too. Alternating bars remain black and white only inside the box.
	await page.addInitScript(() => {
		Reflect.deleteProperty(CanvasRenderingContext2D.prototype, "filter");
	});
	const width = 400,
		height = 300;
	const bars = Buffer.alloc(width * height * 3);
	for (let i = 0; i < bars.length; i += 6) bars.fill(255, i, i + 3);
	const input = await sharp(bars, { raw: { width, height, channels: 3 } })
		.png()
		.toBuffer();
	const canvas = await start(page, input);
	// The initial 56% oval has an 84 px horizontal radius. Its feather
	// should show a blend between sharp white stripes and the gray background.
	await canvas.tap();
	const oval = (await download(page)).data;
	const white = (x: number) => oval[(width * (height / 2) + x) * 4]!;
	expect(white(200)).toBe(255);
	expect(white(290)).toBeGreaterThan(155);
	expect(white(290)).toBeLessThan(235);
	expect(white(360)).toBeLessThan(155);
	await button(page, "Rectangle").click();
	await canvas.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
	const b = (await canvas.boundingBox())!;
	await page.mouse.move(b.x + b.width * 0.75, b.y + b.height * 0.8);
	await page.mouse.down();
	await page.mouse.move(b.x + b.width * 0.25, b.y + b.height * 0.2, { steps: 5 });
	await page.mouse.up();
	const sample = (data: Buffer, x: number) => {
		const offset = (width * (height / 2) + x) * 4;
		return [...data.subarray(offset, offset + 4)];
	};
	const focused = (await download(page)).data;
	expect(sample(focused, 200)).toEqual([255, 255, 255, 255]);
	expect(sample(focused, 201)).toEqual([0, 0, 0, 255]);
	expect(sample(focused, 360)[0]).toBeGreaterThan(100);
	expect(sample(focused, 360)[0]).toBeLessThan(155);
	await button(page, "Edit areas").click();
	await button(page, "Ellipse").click();
	for (const x of [0.15, 0.6]) await canvas.tap({ position: { x: b.width * x, y: b.height / 2 } });
	await button(page, "Review PNG").click();
	await expect(page.getByText("Area 1 of 2", { exact: true })).toBeVisible();
	await button(page, "Cover all areas").click();
	await expect(button(page, "Cover all areas")).toBeDisabled();
	const solid = [18, 18, 26, 255];
	const covered = (await download(page)).data;
	for (const x of [60, 240]) expect(sample(covered, x)).toEqual(solid);
	expect(sample(covered, 200)).toEqual(sample(focused, 200));
	expect(sample(covered, 360)).toEqual(sample(focused, 360));
	await button(page, "Undo").click();
	const undone = (await download(page)).data;
	for (const x of [60, 240]) expect(sample(undone, x)).not.toEqual(solid);
	await button(page, "Redo").click();
	await button(page, "Back to editing").click();
	await button(page, "Blur background").click();
	await canvas.tap({ position: { x: b.width / 2, y: b.height / 2 } });
	const reapplied = (await download(page)).data;
	for (const x of [60, 240]) expect(sample(reapplied, x)).toEqual(solid);
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
