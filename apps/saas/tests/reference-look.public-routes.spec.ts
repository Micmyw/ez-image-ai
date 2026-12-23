import { expect, test } from "@playwright/test";

import { referencePrompts } from "../modules/landing/lib/reference-prompt";

test.describe.configure({ timeout: 120_000 });
test.beforeEach(async ({ context, baseURL }) => {
	await context.addCookies([
		{ name: "consent", value: "false", url: baseURL! },
		{ name: "consent_version", value: "2", url: baseURL! },
	]);
});

const original = "public/images/image-to-image/style-before-960.03273c358179.webp";
const reference = "public/images/models/variants/nano-mouse-tea-640.f98e2fa7a38db6a7.webp";

test("select both images at once, keep a ready prompt and carry both through sign-in", async ({
	page,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const writes: string[] = [];
	await page.route("**/api/media/**", (route) => {
		writes.push(route.request().method() + " " + new URL(route.request().url()).pathname);
		return route.abort();
	});
	await page.goto("/reference-image-editor", { waitUntil: "domcontentloaded" });
	const main = page.locator("#landing-source-image[data-ready]");
	await expect(main).toBeAttached({ timeout: 30000 });
	const prompt = page.locator("#landing-edit-prompt");
	const submit = page.locator('[data-test="landing-generate"]');
	await expect(prompt).toHaveValue(referencePrompts.style);
	await expect(submit).toHaveText("Add main photo");
	await main.setInputFiles([original, reference]);
	await expect(page.locator(".ref-analysis")).toContainText("contrast");
	await expect(page.locator(".ref-slots img")).toHaveCount(2);
	await expect(prompt).toHaveValue(referencePrompts.style);
	await expect(submit).toContainText("Sign in to edit");
	await expect(submit).toBeEnabled();
	await expect(page.getByText(/Use reference|Keep my prompt|Use suggestion/)).toHaveCount(0);
	await submit.click();
	await page.waitForURL("**/login?**", { timeout: 30000 });
	const target = new URL(new URL(page.url()).searchParams.get("redirectTo")!, page.url());
	expect(target.pathname).toBe("/reference-image-editor");
	expect(target.searchParams.get("model")).toBe("image-minimax-h3");
	expect(target.searchParams.get("authDraft")).toBeTruthy();
	expect(page.url()).not.toMatch(/woodland|blob:|webp|brushwork/);
	// Re-open the return destination without starting an authenticated or paid job.
	await page.goto(target.href, { waitUntil: "domcontentloaded" });
	await expect(page.locator(".ref-slots img")).toHaveCount(2, { timeout: 15000 });
	await expect(prompt).toHaveValue(referencePrompts.style);
	await expect(page.locator(".ref-analysis")).toContainText("contrast");
	await expect(submit).toContainText("Sign in to edit");
	expect(writes).toEqual([]);
});

test("mode changes update only the preset and do not wait for sample analysis", async ({
	page,
}) => {
	await page.goto("/reference-image-editor");
	const main = page.locator("#landing-source-image[data-ready]");
	await expect(main).toBeAttached({ timeout: 30000 });
	const prompt = page.locator("#landing-edit-prompt");
	const submit = page.locator('[data-test="landing-generate"]');
	await main.setInputFiles(original);
	await expect(submit).toHaveText("Add reference");
	await page.locator("[data-look-input]").setInputFiles({
		name: "private-palette.jpg",
		mimeType: "image/jpeg",
		buffer: Buffer.from("not a photo"),
	});
	await expect(page.locator(".ref-second [role=alert]")).toBeVisible();
	await page.getByRole("button", { name: "Try sample" }).click();
	await expect(page.locator(".ref-analysis")).toContainText("contrast");
	await expect(submit).toContainText("Sign in to edit");
	const note = " Keep all the lettering.";
	await prompt.fill(referencePrompts.style + note);
	for (const key of ["background", "lighting", "style"] as const) {
		const button = page.locator(".ref-modes").getByRole("button", { name: new RegExp(key, "i") });
		await button.click();
		await expect(button).toHaveAttribute("aria-pressed", "true");
		await expect(prompt).toHaveValue(referencePrompts[key] + note);
		await expect(submit).toBeEnabled();
	}
	await page.getByRole("button", { name: "Remove reference", exact: true }).click();
	await expect(page.locator(".ref-analysis")).toHaveCount(0);
	await expect(submit).toHaveText("Add reference");
	await expect(prompt).toHaveValue(referencePrompts.style + note);
});

test("one sample action fills both empty slots without starting a job", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/reference-image-editor");
	await expect(page.locator("#landing-source-image[data-ready]")).toBeAttached({ timeout: 30000 });
	await page.getByRole("button", { name: "Try sample pair", exact: true }).click();
	await expect(page.locator(".ref-slots img")).toHaveCount(2);
	await expect(page.locator("#landing-edit-prompt")).toHaveValue(referencePrompts.style);
	await expect(page.locator('[data-test="landing-generate"]')).toContainText("Sign in to edit");
	await expect(page).toHaveURL(/reference-image-editor$/);
	await expect(page.locator(".ref-analysis")).toContainText("contrast");
	await page.addStyleTag({ content: "nextjs-portal {visibility: hidden;}" });
	await page.screenshot({ path: test.info().outputPath("reference-390.png") });
	const prompt = page.locator("#landing-edit-prompt");
	const note = " Keep the beak sharp.";
	await prompt.fill(referencePrompts.style + note);
	await page.locator("#image-example-tab-background").click();
	await page.locator("#image-example-background .image-edit-use-prompt").click();
	await expect(prompt).toHaveValue(new RegExp("Preserve the product finish"));
	await expect(prompt).toHaveValue(/Keep the beak sharp/);
	await expect(page.locator(".ref-modes [aria-pressed=true]")).toHaveText(/Background/);
	await expect(page.locator(".ref-slots img")).toHaveCount(2);
	await page
		.locator(".ref-guide")
		.getByRole("button", { name: /Add this detail/ })
		.click();
	await expect(prompt).toHaveValue(/moss on the branch/);
	await expect(page.locator(".ref-guide a:has(img)")).toHaveCount(3);
});

test("the French image editor keeps the existing single photo input", async ({ page }) => {
	await page.goto("/image-to-image?lang=fr", { waitUntil: "domcontentloaded" });
	await expect(page.locator("html")).toHaveAttribute("lang", "fr");
	await expect(page.locator("#landing-source-image[data-ready]")).toBeAttached({ timeout: 30_000 });
	await expect(page.locator("#landing-edit-prompt")).toBeVisible();
	await expect(page.locator("[data-reference-pair], [data-look-input]")).toHaveCount(0);
});

for (const width of [320, 390, 1440]) {
	test(
		"shows a usable English reference editor and real guide captures at " + width + "px",
		async ({ page, baseURL }) => {
			await page.setViewportSize({ width, height: 900 });
			await page.goto("/reference-image-editor");
			await expect(page).toHaveTitle("AI Image Editor with a Reference Image | EzImageAI");
			await expect(page.locator("h1")).toHaveText("AI Image Editor with a Reference Image");
			await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
				"href",
				new URL("/reference-image-editor", baseURL).href,
			);
			await expect(page.locator("link[hreflang]")).toHaveCount(0);
			const main = page.locator("[data-reference-upload]");
			const second = page.locator(".ref-choose");
			await expect(main).toBeInViewport();
			await expect(second).toBeInViewport();
			const [a, b] = await Promise.all([main.boundingBox(), second.boundingBox()]);
			expect(a!.y).toBeCloseTo(b!.y, 0);
			expect(a!.x + a!.width).toBeLessThan(b!.x);
			await expect(page.locator('[data-test="landing-generate"]')).toBeInViewport();
			const shots = page.locator(".ref-guide img");
			await expect(shots).toHaveCount(3);
			await shots.evaluateAll((elements) =>
				Promise.all(
					elements.map(async (node) => {
						const image = node as HTMLImageElement;
						image.loading = "eager";
						await image.decode();
						if (
							image.naturalWidth !== image.width &&
							image.naturalWidth !== Number(image.getAttribute("width"))
						)
							throw new Error("Wrong guide screenshot size");
					}),
				),
			);
			await page.locator("#image-example-tab-background").click();
			await expect(page.locator("#image-example-background")).toBeVisible();
			const slider = page.getByRole("slider").first();
			await slider.press("End");
			await expect(slider).toHaveValue("100");
			expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
		},
	);
}
