import { expect, test } from "@playwright/test";
import sharp from "sharp";

// The help illustrations are captures of the editor. Keep the originals in
// the test output for manual review before updating any published assets.
test.use({ viewport: { width: 1440, height: 1560 }, deviceScaleFactor: 1.5 });
test("guide screenshots show the actual output options for each local photo tool", async ({
	page,
	context,
	baseURL,
}, info) => {
	test.setTimeout(120_000);
	await context.addCookies([
		{ name: "consent", value: "false", url: baseURL! },
		{ name: "consent_version", value: "2", url: baseURL! },
	]);
	const tool = page.locator("#tool");
	const button = (name: string) => tool.getByRole("button", { name, exact: true });
	async function open(route: string) {
		await page.goto(route, { waitUntil: "domcontentloaded" });
		await page.addStyleTag({ content: "nextjs-portal {visibility:hidden}" });
		await expect(button("Try this photo")).toBeEnabled({ timeout: 30000 });
	}
	async function capture(file: string, download: string, type: "jpeg" | "png") {
		await expect(button(download)).toBeEnabled({ timeout: 30000 });
		await page.evaluate(async () => {
			await document.fonts.ready;
		});
		await tool.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
		await tool
			.locator("img")
			.evaluateAll((images) =>
				Promise.all(images.map((node) => (node as HTMLImageElement).decode())),
			);
		const original = await tool.screenshot({
			animations: "disabled",
			path: info.outputPath(file + ".png"),
		});
		await sharp(original)
			.webp({ quality: 93 })
			.toFile(info.outputPath(file + ".webp"));
		const [result] = await Promise.all([page.waitForEvent("download"), button(download).click()]);
		const artifact = info.outputPath(file + "-result." + (type === "jpeg" ? "jpg" : "png"));
		await result.saveAs(artifact);
		expect((await sharp(artifact).metadata()).format).toBe(type);
	}
	await open("/compress-image");
	await button("100 KB").click();
	await tool.getByRole("checkbox", { name: /Strictly under/ }).check();
	await button("Try this photo").click();
	await expect(tool.getByText(/bytes · Under 100 KB/)).toBeVisible({ timeout: 30000 });
	await capture("compress-100kb-strict", "Download image", "jpeg");
	await open("/heic-to-jpg");
	await button("Try this photo").click();
	await capture("heic-convert-jpg", "Download JPG", "jpeg");
	await tool.getByLabel("Output format").selectOption("image/png");
	await expect(tool.getByRole("heading", { level: 1 })).toHaveText("HEIC to PNG");
	await button("Resize").click();
	await tool.getByLabel("Max width (px)").fill("640");
	await expect(tool.getByText(/Result 640 × 360 px/)).toBeVisible();
	await capture("heic-convert-png", "Download PNG", "png");
	await open("/blur-image");
	await button("Try this photo").click();
	await capture("blur-face-ellipse", "Download PNG", "png");
	await button("Change photo").click();
	await page.setViewportSize({ width: 390, height: 1600 });
	await button("Soften background").click();
	await button("Try this photo").click();
	const canvas = tool.getByLabel("Photo editing canvas");
	await expect(canvas).toBeVisible();
	const bounds = (await canvas.boundingBox())!;
	await canvas.click({ position: { x: bounds.width * 0.46, y: bounds.height * 0.49 } });
	await expect(tool.getByRole("slider", { name: "Focus size" })).toBeVisible();
	await capture("blur-background-focus", "Download PNG", "png");
});
