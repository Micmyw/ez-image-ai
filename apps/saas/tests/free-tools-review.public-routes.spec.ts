import path from "node:path";

import { expect, type Page, test } from "@playwright/test";
import sharp from "sharp";

test.describe.configure({ timeout: 120_000 });
test.beforeEach(async ({ context, baseURL }) => {
	await context.addCookies([
		{ name: "consent", value: "false", url: baseURL! },
		{ name: "consent_version", value: "2", url: baseURL! },
	]);
});

test("text starts with the cover tool and background starts with an oval focus area", async ({
	page,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/blur-image", { waitUntil: "domcontentloaded" });
	const button = (name: string) => page.locator("#tool").getByRole("button", { name, exact: true });
	for (const [intent, effect, shape] of [
		["Hide text", "Cover", "Rectangle"],
		["Soften background", "Blur background", "Ellipse"],
	] as const) {
		await expect(button(intent)).toBeEnabled({ timeout: 30_000 });
		await button(intent).click();
		await button("Try this photo").click();
		await expect(button(effect)).toHaveAttribute("aria-pressed", "true");
		await expect(button(shape)).toHaveAttribute("aria-pressed", "true");
		await expect(button("Download PNG")).toBeDisabled();
		await button("Change photo").click();
	}
});

async function drawArea(page: Page, from: number, to: number) {
	const canvas = page.getByLabel("Photo editing canvas");
	await canvas.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
	const bounds = (await canvas.boundingBox())!;
	await page.mouse.move(bounds.x + bounds.width * from, bounds.y + bounds.height * from);
	await page.mouse.down();
	await page.mouse.move(bounds.x + bounds.width * to, bounds.y + bounds.height * to, { steps: 6 });
	await page.mouse.up();
}

test("reviewing a PNG at phone width preserves separate covers through undo and export", async ({
	page,
}) => {
	await page.setViewportSize({ width: 320, height: 844 });
	await page.goto("/blur-image", { waitUntil: "domcontentloaded" });
	const button = (name: string) => page.getByRole("button", { name, exact: true });
	await expect(button("Try this photo")).toBeEnabled({ timeout: 30_000 });
	await button("Hide text").click();
	await expect(button("Hide text")).toHaveAttribute("aria-pressed", "true");
	await button("Blur faces").click();
	await expect(button("Blur faces")).toHaveAttribute("aria-pressed", "true");

	// Larger than the editing preview so the check also catches exporting that thumbnail.
	const buffer = await sharp(path.resolve("public/images/image-tools/street.jpg"))
		.resize(1440, 960)
		.png()
		.toBuffer();
	await page.getByLabel("Select local images").setInputFiles({
		name: "review.png",
		mimeType: "image/png",
		buffer,
	});
	await expect(button("Blur")).toBeEnabled({ timeout: 30_000 });
	await expect(button("Ellipse")).toHaveAttribute("aria-pressed", "true");
	await expect(button("Blur")).toHaveAttribute("aria-pressed", "true");
	await expect(button("Review PNG")).toBeDisabled();
	await drawArea(page, 0.1, 0.3);
	await button("Pixelate").click();
	await button("Rectangle").click();
	await drawArea(page, 0.9, 0.7);
	await button("Review PNG").click();

	const output = page.getByLabel("Edited PNG preview");
	const viewport = page.getByRole("region", { name: "Review PNG at actual size" });
	await expect(output).toBeVisible();
	await expect(output).toHaveAttribute("width", "1440");
	await expect(output).toHaveAttribute("height", "960");
	await expect(button("Original")).toBeDisabled();
	await expect(button("Undo")).toBeDisabled();
	await expect(page.getByText("Area 1 of 2", { exact: true })).toBeVisible();
	const positions = () => viewport.evaluate((node) => [node.scrollLeft, node.scrollTop] as const);
	const [left, top] = await positions();
	const centers = () =>
		output.evaluate((node) => {
			const canvas = node as HTMLCanvasElement;
			const ctx = canvas.getContext("2d")!;
			return [0.2, 0.8].map((fraction) => [
				...ctx.getImageData(canvas.width * fraction, canvas.height * fraction, 1, 1).data,
			]);
		});
	const solid = [18, 18, 26, 255];
	const before = await centers();
	expect(before).not.toContainEqual(solid);
	await button("Cover this area").click();
	await expect.poll(centers).toEqual([solid, before[1]]);
	await button("Next area").click();
	await expect(page.getByText("Area 2 of 2", { exact: true })).toBeVisible();
	const [right, bottom] = await positions();
	expect(right).toBeGreaterThan(left);
	expect(bottom).toBeGreaterThan(top);
	await button("Cover this area").click();
	await expect.poll(centers).toEqual([solid, solid]);
	await output.press("Control+z");
	await expect.poll(centers).toEqual([solid, before[1]]);
	await button("Previous area").click();
	await expect(button("Solid cover applied")).toBeDisabled();
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

	// Compare the full decoded grid including pixels outside the reviewed areas.
	const preview = await output.evaluate((node) =>
		(node as HTMLCanvasElement).toDataURL("image/png"),
	);
	const expected = await sharp(Buffer.from(preview.split(",")[1]!, "base64"))
		.ensureAlpha()
		.raw()
		.toBuffer();
	const [download] = await Promise.all([
		page.waitForEvent("download"),
		button("Download PNG").click(),
	]);
	expect(download.suggestedFilename()).toBe("review-edited.png");
	const actual = await sharp(await download.path())
		.ensureAlpha()
		.raw()
		.toBuffer();
	expect(actual.equals(expected)).toBe(true);
	await button("Back to editing").click();
	await expect(page.getByLabel("Photo editing canvas")).toBeVisible();
	await expect(button("Original")).toBeEnabled();
});
