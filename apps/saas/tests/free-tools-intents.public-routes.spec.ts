import { readFile, writeFile } from "node:fs/promises";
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

const sample = (name: string) => path.resolve("public/images/image-tools", name);
const button = (page: Page, name: string) =>
	page.locator("#tool").getByRole("button", { name, exact: true });

async function save(page: Page, name: string) {
	const action = button(page, name);
	await expect(action).toBeEnabled({ timeout: 30_000 });
	const [download] = await Promise.all([page.waitForEvent("download"), action.click()]);
	return readFile(await download.path());
}

async function open(page: Page, route: string) {
	await page.goto(route, { waitUntil: "domcontentloaded" });
	await expect(button(page, "Try this photo")).toBeEnabled({ timeout: 30_000 });
	return page.getByLabel("Select local images");
}

async function checkWidth(page: Page) {
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

async function captureTool(page: Page, file: string) {
	await page.addStyleTag({ content: "nextjs-portal { visibility: hidden; }" });
	const viewport = page.viewportSize()!;
	const tool = page.locator("#tool");
	await page.setViewportSize({
		width: viewport.width,
		height: Math.ceil((await tool.boundingBox())!.height) + 300,
	});
	await tool.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
	await tool.screenshot({ path: test.info().outputPath(file) });
	await page.setViewportSize(viewport);
}

test("quick export switches the format, byte limit and dimensions of the same photo", async ({
	page,
}) => {
	const input = await open(page, "/compress-image");
	await input.setInputFiles(sample("kingfisher.jpg"));
	const tool = page.locator("#tool");
	for (const [name, type, bound, width] of [
		["Web", "webp", 300000, 1280],
		["Form", "jpeg", 200000, 1440],
		["Share", "jpeg", 1000000, 1440],
	] as const) {
		await tool.getByRole("button", { name: new RegExp("^" + name + " · ") }).click();
		const data = await save(page, name === "Share" ? "Download original" : "Download image");
		expect(data.length).toBeLessThan(bound);
		expect(await sharp(data).metadata()).toMatchObject({ format: type, width });
		await checkWidth(page);
		if (name === "Web") {
			await captureTool(page, "web-export-320.png");
			await writeFile(test.info().outputPath("web-export-result.webp"), data);
		}
	}
	await button(page, "Resize").click();
	await page.getByRole("spinbutton", { name: "Max width (px)" }).fill("8200");
	await expect(tool.getByRole("alert")).toContainText("8,192 px");
	await expect(tool.getByRole("button", { name: /^Download/ })).toBeDisabled();
	await button(page, "Reset size").click();
	await expect(button(page, "Download original")).toBeEnabled();
});

test("a form can require a JPG strictly below a custom KB limit", async ({ page }) => {
	const input = await open(page, "/compress-image");
	const custom = page.getByRole("spinbutton", { name: "Custom limit in KB" });
	for (const invalid of ["0", "1.5", "25001"]) {
		await custom.fill(invalid);
		await expect(custom).toHaveAttribute("aria-invalid", "true");
		await expect(button(page, "Choose images")).toBeDisabled();
		await expect(button(page, "Try this photo")).toBeDisabled();
		await input.setInputFiles(sample("kingfisher.jpg"));
		await expect(custom).toBeVisible();
	}
	await custom.fill("500");
	await page.getByRole("checkbox", { name: /Strictly under/ }).check();
	await expect(page.getByText("Max 499,999 bytes")).toBeVisible();
	await checkWidth(page);
	// Make the original exactly 500 KB without changing its decoded pixels.
	const buffer = Buffer.alloc(500_000);
	(await readFile(sample("kingfisher.jpg"))).copy(buffer);
	const file = { name: "form.jpg", mimeType: "image/jpeg", buffer };
	await input.setInputFiles(file);
	const target = page.getByRole("spinbutton", { name: "Target per image (KB)" });
	await expect(target).toHaveValue("500");
	const strict = page.getByRole("checkbox", { name: "Strictly under" });
	await expect(strict).toBeChecked();
	const compressed = await save(page, "Download image");
	expect(compressed.length).toBeLessThan(500_000);
	await expect(page.getByText(/bytes · Under 500 KB/)).toBeVisible();
	await captureTool(page, "compress-320.png");
	await strict.uncheck();
	expect((await save(page, "Download original")).equals(buffer)).toBe(true);
	await strict.check();
	await input.setInputFiles(file);
	await target.fill("1");
	await expect(page.locator("#tool li").getByText(/Above target/)).toHaveCount(2);
	await expect(page.locator("#tool").getByText("0 of 2 ready")).toBeVisible();
	await expect(button(page, "Download image")).toBeDisabled();
	await expect(button(page, "Download ZIP (2)")).toBeDisabled();
	await checkWidth(page);
});

test("two taps make independent face selections that can be covered in the full PNG", async ({
	page,
}) => {
	const input = await open(page, "/blur-image");
	await button(page, "Blur faces").click();
	await input.setInputFiles(sample("street.jpg"));
	const canvas = page.getByLabel("Photo editing canvas");
	await expect(canvas).toBeVisible();
	const bounds = (await canvas.boundingBox())!;
	const tap = (x: number) =>
		canvas.tap({ position: { x: bounds.width * x, y: bounds.height / 2 } });
	await tap(0.45);
	await captureTool(page, "blur-320.png");
	await page.getByRole("slider", { name: "Tap size" }).press("ArrowRight");
	await tap(0.8);
	await button(page, "Undo").click();
	await button(page, "Redo").click();
	await button(page, "Review PNG").click();
	await expect(page.getByText("Area 1 of 2")).toBeVisible();
	await button(page, "Cover this area").click();
	await button(page, "Next area").click();
	await button(page, "Cover this area").click();
	const result = await save(page, "Download PNG");
	const { data, info } = await sharp(result)
		.ensureAlpha()
		.raw()
		.toBuffer({ resolveWithObject: true });
	for (const fraction of [0.45, 0.8]) {
		const i = (Math.floor(info.height / 2) * info.width + Math.floor(info.width * fraction)) * 4;
		expect([...data.subarray(i, i + 4)]).toEqual([18, 18, 26, 255]);
	}
	await checkWidth(page);
});

test("HEIC rotation changes only the selected JPG and persists in a size-limited ZIP", async ({
	page,
}) => {
	const input = await open(page, "/heic-to-jpg");
	const file = sample("railway.heic");
	await input.setInputFiles(file);
	const first = await save(page, "Download JPG");
	await captureTool(page, "heic-320.png");
	await button(page, "Rotate right").click();
	const rotated = await save(page, "Download JPG");
	expect(await sharp(rotated).metadata()).toMatchObject({
		width: 540,
		height: 960,
		format: "jpeg",
	});
	const expected = await sharp(first).rotate(90).resize(18, 32).raw().toBuffer();
	const actual = await sharp(rotated).resize(18, 32).raw().toBuffer();
	const error = expected.reduce((sum, v, i) => sum + Math.abs(v - actual[i]!), 0);
	expect(error / expected.length).toBeLessThan(6);
	await input.setInputFiles(file);
	await button(page, "Target size").click();
	await button(page, "500 KB").click();
	const archive = unzipSync(await save(page, "Download ZIP (2)"));
	expect(await sharp(archive["railway.jpg"]!).metadata()).toMatchObject({
		width: 540,
		height: 960,
	});
	expect(await sharp(archive["railway (2).jpg"]!).metadata()).toMatchObject({
		width: 960,
		height: 540,
	});
	for (const jpg of Object.values(archive)) expect(jpg.length).toBeLessThanOrEqual(500_000);
	await button(page, "Rotate left").click();
	expect(await sharp(await save(page, "Download JPG")).metadata()).toMatchObject({
		width: 960,
		height: 540,
	});
	await checkWidth(page);
});
