import { readFile } from "node:fs/promises";
import path from "node:path";

import { expect, type Locator, type Page, test } from "@playwright/test";
import sharp from "sharp";

test.describe.configure({ timeout: 120_000 });

test.beforeEach(async ({ context, baseURL }) => {
	await context.addCookies([
		{ name: "consent", value: "false", url: baseURL! },
		{ name: "consent_version", value: "2", url: baseURL! },
	]);
});

async function checkWidth(page: Page) {
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
}

async function downloadJpg(page: Page, button: Locator, preview: Locator) {
	await expect(button).toBeEnabled({ timeout: 30_000 });
	const [download] = await Promise.all([page.waitForEvent("download"), button.click()]);
	expect(await download.failure()).toBeNull();
	const bytes = await readFile(await download.path());
	const { format, width, height } = await sharp(bytes).metadata();
	expect(format).toBe("jpeg");
	await expect(preview).toBeVisible();
	await expect
		.poll(() =>
			preview.evaluate((image: HTMLImageElement) => [image.naturalWidth, image.naturalHeight]),
		)
		.toEqual([width, height]);
	return { bytes, width, height };
}

for (const scenario of [
	{
		route: "/compress-image",
		file: "kingfisher.jpg",
		viewport: 390,
		kb: 100,
		original: { width: 1440, height: 960 },
		download: "Download image",
		preview: "Processed photo",
	},
	{
		route: "/heic-to-jpg",
		file: "railway.heic",
		viewport: 320,
		kb: 500,
		original: { width: 960, height: 540 },
		download: "Download JPG",
		preview: "Converted JPG",
	},
]) {
	test(`${scenario.route} uses the chosen size and shrinks only with consent on mobile`, async ({
		page,
	}) => {
		const { route, file, viewport, kb, original } = scenario;
		await page.setViewportSize({ width: viewport, height: 844 });
		await page.goto(route, { waitUntil: "domcontentloaded" });
		const tool = page.locator("#tool");
		const button = (name: string) => tool.getByRole("button", { name, exact: true });
		const shortcut = button(`${kb} KB`);
		await expect(shortcut).toBeEnabled({ timeout: 30_000 });
		await shortcut.click();
		await expect(shortcut).toHaveAttribute("aria-pressed", "true");
		await expect(tool.getByText("Example", { exact: true })).toBeVisible();
		await checkWidth(page);

		await tool
			.getByLabel("Select local images")
			.setInputFiles(path.resolve("public/images/image-tools", file));
		const target = tool.getByRole("spinbutton", { name: "Target per image (KB)" });
		const resize = tool.getByRole("checkbox", { name: "Resize only if needed" });
		const preview = tool.getByRole("img", { name: scenario.preview });
		const download = () => downloadJpg(page, button(scenario.download), preview);
		await expect(target).toHaveValue(String(kb), { timeout: 30_000 });
		await expect(button(`${kb} KB`)).toHaveAttribute("aria-pressed", "true");
		await expect(tool.getByText(`Within the ${kb} KB limit`)).toBeVisible({ timeout: 30_000 });
		const full = await download();
		expect(full.bytes.length).toBeLessThanOrEqual(kb * 1000);
		expect(full).toMatchObject(original);
		await checkWidth(page);

		await target.fill("2");
		const warning = tool.getByText(/Above target by/);
		await expect(warning).toBeVisible();
		await expect(resize).not.toBeChecked();
		const over = await download();
		expect(over.bytes.length).toBeGreaterThan(2000);
		expect(over).toMatchObject(original);
		await expect(warning).toContainText((over.bytes.length - 2000).toLocaleString("en-US"));
		await checkWidth(page);

		await resize.check();
		await expect(tool.getByText("Within the 2 KB limit")).toBeVisible({ timeout: 30_000 });
		const small = await download();
		expect(small.bytes.length).toBeLessThanOrEqual(2000);
		expect(small.width).toBeLessThan(original.width);
		expect(small.height).toBe(Math.round((small.width * original.height) / original.width));
		await expect(
			tool.getByText(
				`Original ${original.width} × ${original.height} px → Result ${small.width} × ${small.height} px`,
			),
		).toBeVisible();
		await checkWidth(page);

		await resize.uncheck();
		await expect(warning).toBeVisible();
		const restored = await download();
		expect(restored).toMatchObject(original);
		expect(restored.bytes.equals(over.bytes)).toBe(true);
		await button("Quality").click();
		await expect(target).toHaveCount(0);
		await expect(resize).toHaveCount(0);
		await expect(warning).toHaveCount(0);
		expect(await download()).toMatchObject(original);
		await checkWidth(page);
	});
}
