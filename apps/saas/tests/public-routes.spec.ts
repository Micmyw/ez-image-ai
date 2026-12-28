import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { expect, test, type Locator, type Page } from "@playwright/test";
import { IMAGE_SKU_CREDIT_COSTS } from "@repo/config/client";
import {
	growthExperimentVariant,
	HOMEPAGE_HEADLINE_EXPERIMENT,
} from "@repo/config/growth-experiments";
import type { UnifiedAppMessages } from "@repo/i18n";

import english from "../../../packages/i18n/translations/en/marketing.json";
import { GPT_IMAGE_2_6_EXAMPLES } from "../modules/image-tools/lib/gpt-image-2-6-examples";
import { SHOWCASE_ITEMS } from "../modules/landing/lib/showcase-items";
import { buildChristmasResultPreview } from "./fixtures/christmas-result-preview.mjs";
import { mockGuestChallenge } from "./fixtures/guest-challenge";
import { disabledExcept, observeGenerationSubmissions } from "./fixtures/image-availability";
import { buildWallpaperResultInteraction } from "./fixtures/wallpaper-result-interaction.mjs";

const indexableRoutes = [
	"/",
	"/pricing",
	"/privacy",
	"/terms",
	"/blog",
	"/changelog",
	"/contact",
	"/create",
	"/examples",
	"/gpt-image-2-6-flare",
	"/gpt-image-2-6-sunburst",
	"/minimax-h3-image",
	"/seedream-5-5",
	"/ai-svg-generator",
	"/ai-gif-generator",
	"/what-animal-do-i-look-like-ai",
	"/fashion-show-front-row-ai",
	"/hungry-cat-at-5-am-ai",
] as const;
const requiredFooterRoutes = [
	"/photo-to-figurine",
	"/what-animal-do-i-look-like-ai",
	"/fashion-show-front-row-ai",
	"/hungry-cat-at-5-am-ai",
	"/image-to-image",
	"/privacy",
	"/terms",
	"/blog",
	"/changelog",
	"/contact",
	"/docs",
] as const;

const baseUrl = process.env.NEXT_PUBLIC_SAAS_URL ?? "http://localhost:3000";
const legacyRedirects: ReadonlyArray<{ from: string; to: string }> = [
	{ from: "/legal/privacy-policy", to: "/privacy" },
	{ from: "/legal/terms", to: "/terms" },
	...(["de", "es", "fr"] as const).flatMap((locale) => [
		{ from: `/${locale}`, to: "/" },
		{ from: `/${locale}/docs/quick-start`, to: "/docs/quick-start" },
	]),
];

// The public project supplies a signed-out returning visitor state.

test("draft recovery preserves the original claim and offers a mobile retry", async ({
	page,
	context,
	baseURL,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const origin = new URL(baseURL!);
	await context.addCookies([
		{
			name: "media_draft_claim",
			value: "d".repeat(43),
			domain: origin.hostname,
			path: "/draft/continue",
			httpOnly: true,
			sameSite: "Lax",
		},
	]);
	await page.goto("/draft/retry");
	await expect(page.getByRole("heading", { name: "Continue your image edit" })).toBeVisible();
	await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
	await context.addCookies([
		{ name: "NEXT_LOCALE", value: "de", domain: origin.hostname, path: "/" },
	]);
	await page.reload();
	await expect(page.getByRole("heading", { name: "Bildbearbeitung fortsetzen" })).toBeVisible();
	await page.screenshot({ path: "test-results/draft-retry-mobile.png", fullPage: true });
	let retryCookie = "";
	await page.route("**/draft/continue", async (route) => {
		retryCookie = (await route.request().allHeaders()).cookie ?? "";
		await route.fulfill({ contentType: "text/html", body: "<h1>Same draft resumed</h1>" });
	});
	await page.getByRole("link", { name: "Erneut versuchen", exact: true }).click();
	await expect(page.getByRole("heading", { name: "Same draft resumed" })).toBeVisible();
	expect(retryCookie).toContain(`media_draft_claim=${"d".repeat(43)}`);
});

async function expectWordmarkLight(heading: Locator) {
	await heading.hover({ position: { x: 20, y: 20 } });
	const accent = heading.locator(".display-title-accent");
	const initial = await accent.evaluate((element) => getComputedStyle(element).backgroundPositionX);
	await heading.hover({ position: { x: 180, y: 20 } });
	await expect
		.poll(() => accent.evaluate((element) => getComputedStyle(element).backgroundPositionX))
		.not.toBe(initial);
}

async function expectPromptIdeasAboveInput(page: Page, editor: Locator) {
	const ideas = editor.getByRole("button", { name: "Prompt ideas", exact: true });
	const prompt = editor.locator("textarea").first();
	const ideasBounds = await ideas.boundingBox();
	const promptBounds = await prompt.boundingBox();
	expect(ideasBounds!.y + ideasBounds!.height).toBeLessThanOrEqual(promptBounds!.y);
	await expect(prompt).toHaveCSS("resize", "none");
	await ideas.click();
	await page
		.locator('[aria-labelledby="editor-suggested-prompts"]')
		.getByRole("button")
		.first()
		.click();
	await expect(prompt).not.toHaveValue("");
	await prompt.fill("A scene with detailed lighting and textures.\n".repeat(30));
	expect(
		await prompt.evaluate(
			(element: HTMLTextAreaElement) => element.scrollHeight > element.clientHeight,
		),
	).toBe(true);
	expect((await prompt.boundingBox())!.height).toBeLessThanOrEqual(320);
	await prompt.fill("");
}

async function exerciseExamplePrompt(page: Page, card: Locator, screenshotPath: string) {
	const directUse = card.getByRole("button", { name: "Use this prompt", exact: true });
	await expect(directUse).toHaveCSS("margin-top", "0px");
	expect(
		await directUse.evaluate((element) => Number.parseFloat(getComputedStyle(element).paddingLeft)),
	).toBeGreaterThanOrEqual(12);
	const trigger = card.getByRole("button", { name: "View prompt", exact: true });
	await trigger.scrollIntoViewIfNeeded();
	const height = await card.evaluate((element) => element.clientHeight);
	await trigger.click();
	const dialog = page.getByRole("dialog");
	await expect(dialog).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(dialog).not.toBeVisible();
	await expect(trigger).toBeFocused();
	expect(await card.evaluate((element) => element.clientHeight)).toBe(height);
	await trigger.click();
	const reading = dialog.getByRole("region", { name: "Full prompt" });
	const fullPrompt = await reading.innerText();
	expect(fullPrompt.length).toBeGreaterThan(500);
	await expect
		.poll(() => dialog.locator("img").evaluate((element: HTMLImageElement) => element.naturalWidth))
		.toBeGreaterThan(0);
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	await dialog.getByRole("button", { name: "Copy prompt", exact: true }).click();
	await expect(dialog.getByRole("button", { name: "Copied", exact: true })).toBeVisible();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(fullPrompt);
	await reading.evaluate((element) => {
		element.scrollTop = element.scrollHeight;
	});
	await expect(dialog.getByRole("button", { name: "Use this prompt", exact: true })).toBeVisible();
	const bounds = await dialog.boundingBox();
	expect(bounds!.y).toBeGreaterThanOrEqual(0);
	expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(page.viewportSize()!.height);
	await reading.evaluate((element) => {
		element.scrollTop = 0;
	});
	await page.screenshot({ path: screenshotPath, animations: "disabled" });
	await dialog.getByRole("button", { name: "Use this prompt", exact: true }).click();
	await expect(dialog).not.toBeVisible();
	const prompt = page.locator('[data-test="landing-generator"] textarea').first();
	await expect(prompt).toHaveValue(fullPrompt);
	await expect(prompt).toBeFocused();
}

test("Seedream 5.5 examples apply their settings and transparency works on desktop and mobile", async ({
	page,
}, testInfo) => {
	test.setTimeout(150_000);
	await mockPublicImageAvailability(page);
	for (const width of [1440, 390]) {
		await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
		await expectPublicPage(page, "/seedream-5-5", "index");
		await expect(
			page.getByRole("heading", { level: 1, name: "Seedream 5.5", exact: true }),
		).toBeVisible();
		const editor = page.locator('[data-test="landing-generator"]');
		await expect(editor.locator('[data-test="generation-credit-amount"]')).toContainText("12");
		await expect(editor.locator('[data-test$="output-settings-trigger"]')).toContainText("1.5K");
		const stage = page.locator(".seedream-stage");
		const heading = page.getByRole("heading", { level: 1, name: "Seedream 5.5", exact: true });
		await expectWordmarkLight(heading);
		await expectPromptIdeasAboveInput(page, editor);
		await heading.hover();
		await expect(stage).toHaveAttribute("data-glow-active", "true");
		expect(await stage.evaluate((element) => element.style.getPropertyValue("--glow-x"))).toMatch(
			/px$/,
		);
		const prompt = editor.locator("textarea").first();
		await prompt.fill("A glass sculpture catching the morning light.");
		await expect(prompt).toBeFocused();
		const stableBounds = await editor.boundingBox();
		await prompt.hover();
		expect(await editor.boundingBox()).toEqual(stableBounds);
		await expect(prompt).toHaveValue("A glass sculpture catching the morning light.");
		await prompt.press("Tab");
		await expect(prompt).not.toBeFocused();
		await page.emulateMedia({ reducedMotion: "reduce" });
		await heading.hover();
		await expect(stage).not.toHaveAttribute("data-glow-active");
		expect(await stage.evaluate((element) => element.style.getPropertyValue("--glow-x"))).toBe("");
		await expect(stage.locator(":scope > .glow-surface-spot")).toHaveCSS(
			"transition-duration",
			"0s",
		);
		await page.emulateMedia({ reducedMotion: "no-preference" });
		await stage.dispatchEvent("pointerleave");
		await stage.dispatchEvent("pointermove", { pointerType: "touch", clientX: 100, clientY: 100 });
		await expect(stage).not.toHaveAttribute("data-glow-active");
		await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
		await heading.click();
		await heading.hover();
		await page.screenshot({
			path: testInfo.outputPath(`seedream-hero-${width}.png`),
			animations: "disabled",
		});
		const demo = page.locator("[data-seedream-demo] video");
		await demo.scrollIntoViewIfNeeded();
		await demo.hover();
		await expect(page.locator(".seedream-demo-frame")).toHaveAttribute("data-glow-active", "true");
		await expect
			.poll(() => demo.evaluate((video: HTMLVideoElement) => video.currentTime))
			.toBeGreaterThan(0);
		await expect.poll(() => demo.evaluate((video: HTMLVideoElement) => video.paused)).toBe(false);
		expect(
			await demo.evaluate((video: HTMLVideoElement) => [
				video.muted,
				video.loop,
				video.controls,
				video.playsInline,
			]),
		).toEqual([true, true, true, true]);
		await demo.evaluate((video: HTMLVideoElement) => video.pause());
		await expect.poll(() => demo.evaluate((video: HTMLVideoElement) => video.paused)).toBe(true);
		await page.locator(".seedream-gallery").scrollIntoViewIfNeeded();
		await demo.scrollIntoViewIfNeeded();
		await expect.poll(() => demo.evaluate((video: HTMLVideoElement) => video.paused)).toBe(true);
		await demo.evaluate((video: HTMLVideoElement) => video.play());
		await page.locator("#tool-steps-title").scrollIntoViewIfNeeded();
		await expect.poll(() => demo.evaluate((video: HTMLVideoElement) => video.paused)).toBe(true);
		await demo.scrollIntoViewIfNeeded();
		await expect.poll(() => demo.evaluate((video: HTMLVideoElement) => video.paused)).toBe(false);
		await page.emulateMedia({ reducedMotion: "reduce" });
		await expect.poll(() => demo.evaluate((video: HTMLVideoElement) => video.paused)).toBe(true);
		await page.emulateMedia({ reducedMotion: "no-preference" });
		const examples = page.locator("[data-seedream-example]");
		await expect(examples).toHaveCount(5);
		expect(
			await page
				.locator("#tool-prompts-title")
				.evaluate((heading) =>
					Boolean(
						heading.compareDocumentPosition(document.getElementById("tool-steps-title")!) &
						Node.DOCUMENT_POSITION_FOLLOWING,
					),
				),
		).toBe(true);
		for (const image of await examples.locator("img").all()) {
			await image.scrollIntoViewIfNeeded();
			await expect
				.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
				.toBeGreaterThan(0);
		}
		const comparison = page.getByRole("slider", { name: "Compare the original and edited photo" });
		await comparison.focus();
		await comparison.press("ArrowRight");
		await expect(comparison).toHaveValue("49");
		await comparison.press("ArrowLeft");
		await exerciseExamplePrompt(
			page,
			page.locator('[data-seedream-example="poster"]'),
			testInfo.outputPath(`seedream-prompt-preview-${width}.png`),
		);
		await expect(editor.locator("textarea").first()).toHaveValue(
			/^Design a vertical Swiss-style typographic poster/,
		);
		await expect(editor.locator('[data-test$="output-settings-trigger"]')).toContainText("2K");
		await expect(editor.locator('[data-test$="output-settings-trigger"]')).toContainText("2:3");
		await expect(editor.locator('[data-test="generation-credit-amount"]')).toContainText("20");
		await page
			.locator('[data-seedream-example="transparent-product"]')
			.getByRole("button", { name: "Use this prompt" })
			.click();
		await expect(editor.locator('[data-test="generation-credit-amount"]')).toContainText("8");
		await editor.locator('[data-test$="output-settings-trigger"]').click();
		const settings = page.locator('[data-test="landing-output-settings-panel"]');
		await expect(
			settings.getByRole("button", { name: "Transparent", exact: true }),
		).toHaveAttribute("aria-pressed", "true");
		await expect(settings.getByRole("button", { name: "PNG", exact: true })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		await settings.getByRole("button", { name: "JPEG", exact: true }).click();
		await expect(settings.getByRole("button", { name: "Opaque", exact: true })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		await settings.getByRole("button", { name: "Transparent", exact: true }).click();
		await expect(settings.getByRole("button", { name: "PNG", exact: true })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		await expect(
			settings.getByRole("button", { name: "Transparent", exact: true }),
		).toHaveAttribute("aria-pressed", "true");
		await page.keyboard.press("Escape");
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true,
		);
		await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
		await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
		await page.screenshot({
			path: testInfo.outputPath(`seedream-5-5-${width}.png`),
			fullPage: true,
			animations: "disabled",
		});
	}
});

test("MiniMax H3 page opens the right model and supplied prompts on desktop and mobile", async ({
	page,
}, testInfo) => {
	test.setTimeout(150_000);
	await mockPublicImageAvailability(page);
	for (const width of [1440, 390]) {
		await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
		await expectPublicPage(page, "/minimax-h3-image", "index");
		await expect(
			page.getByRole("heading", { level: 1, name: "MiniMax H3 Image", exact: true }),
		).toBeVisible();
		const editor = page.locator('[data-test="landing-generator"]');
		await expect(editor).toBeVisible();
		await expect(editor.locator('[data-test="generation-credit-amount"]')).toContainText("5");
		const heading = page.getByRole("heading", { level: 1, name: "MiniMax H3 Image", exact: true });
		await expectWordmarkLight(heading);
		await expectPromptIdeasAboveInput(page, editor);
		await heading.click();
		await heading.hover();
		await expect(page.locator(".ai-tool-settings-note").first()).toContainText(
			"2K: 10 credits · 4K: 20 credits",
		);
		const examples = page.locator(".ai-tool-prompts article");
		await expect(examples).toHaveCount(4);
		expect(
			await page
				.locator("#tool-prompts-title")
				.evaluate((heading) =>
					Boolean(
						heading.compareDocumentPosition(document.getElementById("tool-steps-title")!) &
						Node.DOCUMENT_POSITION_FOLLOWING,
					),
				),
		).toBe(true);
		for (const exampleImage of await examples.locator("img").all()) {
			await exampleImage.scrollIntoViewIfNeeded();
			await expect
				.poll(() => exampleImage.evaluate((image: HTMLImageElement) => image.naturalWidth))
				.toBeGreaterThan(0);
		}
		const comparison = page.getByRole("slider", { name: "Compare the original and edited photo" });
		await comparison.focus();
		await comparison.press("ArrowRight");
		await expect(comparison).toHaveValue("49");
		await expect(page.locator(".minimax-comparison-after")).toHaveAttribute("style", /49%/);
		await comparison.press("ArrowLeft");
		await exerciseExamplePrompt(
			page,
			examples.nth(1),
			testInfo.outputPath(`minimax-prompt-preview-${width}.png`),
		);
		await examples.first().getByRole("button", { name: "Use this prompt" }).click();
		await expect(editor.locator("textarea").first()).toHaveValue(/^Overhead knolling photograph/);
		await page.locator(".minimax-edit-work").getByRole("button", { name: "View prompt" }).click();
		await expect(
			page.getByRole("dialog").getByRole("link", { name: "Download reference" }),
		).toHaveAttribute("href", "/images/models/minimax-h3/cafe-night-reference.webp");
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).not.toBeVisible();
		await page.locator(".minimax-gallery").evaluate((element) =>
			window.scrollTo({
				top: element.getBoundingClientRect().top + scrollY - 100,
				behavior: "instant",
			}),
		);
		await page.screenshot({
			path: testInfo.outputPath(`minimax-gallery-${width}.png`),
			animations: "disabled",
		});
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true,
		);
		await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
		await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
		await page.screenshot({
			path: testInfo.outputPath(`minimax-h3-${width}.png`),
			fullPage: true,
			animations: "disabled",
		});
		await heading.click();
		await page.evaluate(() => window.scrollTo({ top: 0, behavior: "instant" }));
		await page.screenshot({
			path: testInfo.outputPath(`minimax-hero-${width}.png`),
			animations: "disabled",
		});
	}
});

test("GPT Image 2.6 tools put a usable composer first at desktop and phone widths", async ({
	page,
}, testInfo) => {
	test.setTimeout(180_000);
	await mockPublicImageAvailability(page);
	for (const width of [1440, 390]) {
		await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
		for (const [path, heading, format] of [
			["/gpt-image-2-6-flare", "GPT Image 2.6 Flare", "PNG"],
			["/gpt-image-2-6-sunburst", "GPT Image 2.6 Sunburst", "PNG"],
			["/ai-svg-generator", "AI SVG Generator", "SVG"],
			["/ai-gif-generator", "AI GIF Generator", "GIF"],
		]) {
			await expectPublicPage(page, path!, "index");
			await expect(
				page.getByRole("heading", { level: 1, name: heading, exact: true }),
			).toBeVisible();
			const editor = page.locator('[data-test="landing-generator"]');
			await expect(editor).toBeVisible();
			const prompt = editor.locator("textarea").first();
			await expect(prompt).toBeInViewport();
			await expect(editor.locator('[data-test="landing-generate"]')).toBeInViewport();
			await prompt.fill("A simple green plant with clear shapes");
			await expect(prompt).toHaveValue("A simple green plant with clear shapes");
			await expect(editor.locator('[data-test$="output-settings-trigger"]')).toContainText(format!);
			if (path === "/gpt-image-2-6-flare" || path === "/gpt-image-2-6-sunburst") {
				const variant = path === "/gpt-image-2-6-flare" ? "flare" : "sunburst";
				const examples = GPT_IMAGE_2_6_EXAMPLES[variant];
				const featured = examples.find(
					(example) => example.id === (variant === "flare" ? "crossbody-bag" : "citrus-pool"),
				)!;
				await expect(page.locator("[data-model-example]")).toHaveCount(examples.length);
				await page
					.locator(`[data-model-example="${featured.id}"]`)
					.getByRole("button", { name: "View prompt", exact: true })
					.click();
				const dialog = page.getByRole("dialog");
				await expect(dialog.getByRole("heading")).toHaveText(featured.title);
				await dialog.getByRole("button", { name: "Use this prompt", exact: true }).click();
				await expect(dialog).toHaveCount(0);
				await expect(prompt).toHaveValue(featured.prompt);
				await expect(editor.locator('[data-test="landing-model-trigger"]')).toContainText(
					featured.model,
				);
				if (variant === "flare") {
					const animation = examples.find((example) => example.id === "neon-sign")!;
					await page
						.locator('[data-model-example="neon-sign"]')
						.getByRole("button", { name: "Use this prompt", exact: true })
						.click();
					await expect(prompt).toHaveValue(animation.prompt);
					await editor.locator('[data-test$="output-settings-trigger"]').click();
					await expect(
						page.getByRole("combobox", { name: "Frames (2–16)", exact: true }),
					).toHaveValue("16");
					await expect(
						page.getByRole("combobox", { name: "Frame duration (ms)", exact: true }),
					).toHaveValue("120");
					await page.keyboard.press("Escape");
				}
			}
			if (format === "SVG")
				await expect(editor.locator('[data-test="generation-credit-amount"]')).toContainText("40");
			if (format === "GIF") {
				await expect(editor.locator('[data-test$="output-settings-trigger"]')).toContainText("1:1");
				await editor.locator('[data-test$="output-settings-trigger"]').click();
				await expect(page.getByRole("radio", { name: "1:1", exact: true })).toBeChecked();
				await expect(page.getByRole("button", { name: "PNG", exact: true })).toHaveCount(0);
				const frames = page.getByRole("combobox", { name: "Frames (2–16)", exact: true });
				await expect(frames).toHaveValue("9");
				await expect(frames.locator("option")).toHaveCount(15);
				await expect(frames.locator('option[value="64"]')).toHaveCount(0);
				await frames.selectOption("16");
				await page
					.getByRole("combobox", { name: "Frame duration (ms)", exact: true })
					.selectOption("100");
				await expect(page.locator('[data-test="landing-settings-credits"]')).toContainText("80");
				await expect
					.poll(() =>
						page
							.locator('[data-test="landing-output-settings-panel"]')
							.evaluate((panel) => getComputedStyle(panel).opacity),
					)
					.toBe("1");
				await page.screenshot({
					path: testInfo.outputPath(`gif-settings-${width}.png`),
					animations: "disabled",
				});
				await page.keyboard.press("Escape");
				await expect(page.locator('[data-test$="output-settings-panel"]')).toHaveCount(0);
				await expect(editor.locator('[data-test="generation-credit-amount"]')).toContainText("80");
			}
			await expect(page.locator("#tool-steps-title")).toHaveCount(1);
			expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
				true,
			);
			const structuredFaq = await page
				.locator('script[type="application/ld+json"]')
				.evaluateAll((scripts) =>
					scripts
						.flatMap((script) => JSON.parse(script.textContent ?? "{}")["@graph"] ?? [])
						.find((node) => node["@type"] === "FAQPage"),
				);
			expect(structuredFaq.mainEntity.length).toBeGreaterThan(3);
			for (const image of await page.locator(".gpt-showcase img").all()) {
				await image.scrollIntoViewIfNeeded();
				await expect
					.poll(() =>
						image.evaluate(
							(element) =>
								(element as HTMLImageElement).complete &&
								(element as HTMLImageElement).naturalWidth > 0,
						),
					)
					.toBe(true);
			}
			await page.evaluate(() => window.scrollTo(0, 0));
			expect(
				await page
					.locator(".gpt-example-gallery .model-example-media img")
					.evaluateAll((images) =>
						images.every(
							(image) =>
								image.getBoundingClientRect().height <=
								image.parentElement!.getBoundingClientRect().height + 1,
						),
					),
			).toBe(true);
			await page.screenshot({
				path: testInfo.outputPath(`${path!.slice(1)}-${width}.png`),
				fullPage: true,
				animations: "disabled",
			});
		}
	}
});

test("homepage editing ideas reuse gallery prompts without changing the model or reference", async ({
	page,
	context,
	baseURL,
}, testInfo) => {
	test.setTimeout(120_000);
	await mockPublicImageAvailability(page);
	await context.addCookies([
		{ name: "consent", value: "false", url: baseURL! },
		{ name: "consent_version", value: "2", url: baseURL! },
	]);
	const submissions = observeGenerationSubmissions(page);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.setViewportSize({ width: 1440, height: 900 });
	await expectPublicPage(page, "/", "index");
	await page.getByRole("button", { name: "Close previews", exact: true }).click();
	const section = page.locator("#editing-ideas");
	const editor = page.locator('[data-generator-panel="image"]');
	const model = editor.locator('[data-test="landing-model-trigger"]');
	const prompt = editor.locator("#landing-edit-prompt");
	await model.click();
	await page.getByRole("button", { name: "Seedream", exact: true }).click();
	await page.locator('[data-test="landing-model-image-seedream-5-5"]').click();
	await expect(model).toContainText("Seedream 5.5");
	await page
		.locator("#landing-source-image")
		.setInputFiles(path.resolve("public/images/image-tools/kingfisher.jpg"));
	const reference = editor.getByRole("img", { name: /kingfisher.jpg/i });
	await expect(reference).toBeVisible();
	const names = [
		"birthdayPortrait",
		"tangerineCamera",
		"lunarGreenhouse",
		"mediterranean",
	] as const;
	for (const width of [1440, 390]) {
		await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
		const visible = width === 390 ? names.slice(0, 2) : names;
		await section.scrollIntoViewIfNeeded();
		await expect(section.getByRole("button")).toHaveCount(visible.length);
		for (const key of visible) {
			const card = section.locator(`[data-editing-idea="${key}"]`);
			const picture = card.locator("img");
			await expect(card).toBeEnabled();
			await expect(picture).toHaveAttribute("alt", english.home.showcase.items[key].alt);
			await expect(picture).toHaveAttribute("srcset", /case-.*384w/);
			await expect
				.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth))
				.toBeGreaterThan(0);
			if (key === "birthdayPortrait") {
				await picture.click();
			} else {
				if (key === "tangerineCamera") {
					await editor.locator('[data-generator-mode="video"]').click();
					await expect(page.locator('[data-generator-panel="video"]')).toBeVisible();
				}
				await card.press("Enter");
			}
			await expect(prompt).toHaveValue(english.home.showcase.items[key].prompt);
			await expect(prompt).toBeFocused();
			await expect(prompt).toBeInViewport();
			await expect(model).toContainText("Seedream 5.5");
			await expect(reference).toBeVisible();
		}
		await section.screenshot({ path: testInfo.outputPath(`homepage-ideas-${width}.png`) });
	}
	expect(submissions).toEqual([]);
});

test("Vidu Q4 guide separates official access from other EzImageAI models", async ({
	page,
	request,
}, testInfo) => {
	test.setTimeout(120_000);
	await mockPublicImageAvailability(page);
	const path = "/blog/vidu-q4-preview";
	const response = await request.get(path);
	expect(response.ok()).toBe(true);
	const html = await response.text();
	expect(html).toContain("EzImageAI does not currently offer Vidu Q4 Preview");
	expect(html).toContain("Documented inputs and output limits");
	for (const width of [1440, 390]) {
		await page.setViewportSize({ width, height: 900 });
		await expectPublicPage(page, path, "index");
		await expect(page).toHaveTitle("Vidu Q4 Preview: Features, Pricing & API Guide | EzImageAI");
		await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
		const article = page.locator("article.blog-prose");
		await expect(
			article.getByRole("link", { name: "Try Q4 Preview on Vidu's official site", exact: true }),
		).toHaveAttribute("href", "https://www.vidu.com/vidu-q4");
		await expect(
			article.getByRole("link", { name: "EzImageAI video editor — other models", exact: true }),
		).toHaveAttribute("href", "/create?mode=video");
		await expect(article.getByRole("button", { name: "Copy prompt", exact: true })).toHaveCount(3);
		await expect(
			page.locator('[data-test="landing-generator"], [data-test="registered-generator"]'),
		).toHaveCount(0);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true,
		);
		await page.screenshot({ path: testInfo.outputPath(`vidu-q4-${width}.png`), fullPage: true });
	}
	await expectPublicPage(page, "/blog", "index");
	await expect(page.locator(`a[href="${path}"]`).first()).toBeVisible();
	await page.goto(`${path}?lang=de`);
	await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
	await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
		"href",
		new URL(path, baseUrl).href,
	);
	await expect(page.locator('link[rel="alternate"][hreflang]')).toHaveCount(0);
});

async function mockPublicImageAvailability(page: Page) {
	await mockGuestChallenge(page);
	await page.route("**/api/media/guest-drafts/upload", (route) =>
		route.fulfill({
			json: {
				status: "SEALED",
				assetId: "public-reference",
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			},
		}),
	);
	await page.route("**/api/media/guest-capability", (route) =>
		route.fulfill({
			json: {
				version: "image-to-image-e2e",
				enabled: true,
				reason: route.request().headers()["x-ezpic-check-trial"] === "1" ? "TRIAL_AVAILABLE" : null,
				disabledProducts: disabledExcept("image-nano-banana-2-lite"),
			},
		}),
	);
}

test("the local picker keeps the composer stable without a catalog or guest request", async ({
	page,
}) => {
	const reads: string[] = [];
	page.on("request", (request) => {
		const path = new URL(request.url()).pathname;
		if (
			[
				"/api/rpc/media/getPublicCatalog",
				"/api/media/catalog",
				"/api/media/guest-capability",
			].includes(path)
		)
			reads.push(path);
	});
	await page.route("**/api/analytics/policy", (route) =>
		route.fulfill({ json: { requiresOptIn: false, privacySignal: true } }),
	);
	const editor = "/create?lang=fr";
	const controls = page.locator('[data-test="landing-controls-panel"]');
	const model = controls.locator('[data-test="landing-model-trigger"]');
	const prompt = page.locator('[data-test="landing-prompt-panel"] textarea');
	const purposes = page.getByRole("group", { name: "Choisissez un usage" });
	const top = () => controls.evaluate((node) => node.getBoundingClientRect().y + window.scrollY);
	await page.setViewportSize({ width: 320, height: 640 });
	await page.goto(editor);
	await page.evaluate(() => document.fonts.ready.then(() => undefined));
	await expect(prompt).toBeVisible();
	await expect(model).toBeEnabled();
	await expect(model).toContainText("GPT Image 2");
	await expect(purposes).toHaveCount(0);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
	await prompt.fill("Une photo de mon jardin");
	const initialY = await top();
	await model.press("Enter");
	await page.getByRole("button", { name: "Seedream", exact: true }).press("Enter");
	const seedream = page.locator('[data-test="landing-model-image-seedream-5-5"]');
	await expect(seedream).toContainText(`Dès ${IMAGE_SKU_CREDIT_COSTS["seedream-5-5-1k"]} crédits`);
	await seedream.press("Enter");
	await expect(model).toContainText("Seedream 5.5");
	await expect(controls.locator('[data-test="generation-credit-amount"]')).toHaveText(
		String(IMAGE_SKU_CREDIT_COSTS["seedream-5-5-1-5k"]),
	);
	await expect(prompt).toHaveValue("Une photo de mon jardin");
	expect(await top()).toBe(initialY);
	await page.setViewportSize({ width: 1280, height: 960 });
	await expect(purposes).toHaveCount(0);
	await expect(model).toBeVisible();
	await expect(prompt).toBeVisible();
	await page.setViewportSize({ width: 320, height: 640 });
	await page.reload();
	await expect(page.locator('[data-test="landing-stage"]')).toHaveAttribute("data-stage", "ready");
	await expect(model).toBeEnabled();
	await expect(model).toContainText("Seedream 5.5");
	await expect(purposes).toHaveCount(0);
	expect(reads).toEqual([]);
});

test("Animal twin homepage entry works on desktop and mobile", async ({ page }, testInfo) => {
	test.setTimeout(120_000);
	await mockPublicImageAvailability(page);
	await page.goto("/");
	await expect(page.getByRole("heading", { level: 1 })).toContainText(
		/AI Image Editor With a Prompt/i,
	);
	const showcase = page.locator('[data-test="homepage-showcase"]');
	await expect(showcase).toBeVisible();
	await showcase.getByRole("button", { name: "Close previews", exact: true }).click();
	await expect(showcase).toBeHidden();
	const entry = page.locator('[data-quick-start="animal-twin"]');
	await expect(entry).toHaveAttribute("href", "/what-animal-do-i-look-like-ai");
	await expect(page.locator("footer a[href='/christmas-wallpaper']")).toBeAttached();
	await page.setViewportSize({ width: 1440, height: 900 });
	await entry.scrollIntoViewIfNeeded();
	await page.mouse.move(0, 850);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await entry.hover();
	await expect(entry).toHaveCSS("transform", "none");
	await expect(entry.locator("img")).toHaveCSS("transform", "none");
	await page.emulateMedia({ reducedMotion: "no-preference" });
	for (const width of [1440, 390, 320]) {
		await page.setViewportSize({ width, height: 900 });
		await entry.scrollIntoViewIfNeeded();
		await expect
			.poll(() =>
				page
					.locator(".studio-topbar")
					.evaluate((node) => Math.round(node.getBoundingClientRect().top)),
			)
			.toBe(0);
		await expect(entry.locator("img")).toHaveCount(1);
		await expect
			.poll(() =>
				entry
					.locator("img")
					.evaluateAll((images) =>
						images.every((image) => (image as HTMLImageElement).naturalWidth > 0),
					),
			)
			.toBe(true);
		expect(await entry.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
		await entry.screenshot({ path: testInfo.outputPath(`animal-twin-home-${width}.png`) });
		await page.screenshot({ path: testInfo.outputPath(`animal-twin-sticky-${width}.png`) });
	}
	await page.locator('[data-test="header-navigation-trigger"]').click();
	await expect(page.locator(".studio-header-drawer")).toBeVisible();
	await page.keyboard.press("Escape");
	await entry.focus();
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(/\/what-animal-do-i-look-like-ai$/, { timeout: 30_000 });
	await expect(page.getByRole("radio", { name: "Surprise me" })).toBeChecked();
});

test("Christmas wallpaper presets preserve photos and export clean crops at actual resolution", async ({
	page,
}, testInfo) => {
	test.setTimeout(120_000);
	await mockPublicImageAvailability(page);
	await page.goto("/christmas-wallpaper");
	await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
	await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
		"href",
		new URL("/christmas-wallpaper", baseUrl).href,
	);
	await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /index, follow/);
	await expect(page.locator(".christmas-style-grid article")).toHaveCount(6);
	const prompt = page.locator("#landing-edit-prompt");
	await expect(prompt).toHaveValue(/tall 9:16 composition/);
	const snow = page.locator(".christmas-snow");
	await expect(snow).toHaveAttribute("aria-hidden", "true");
	await expect(snow).toHaveCSS("pointer-events", "none");
	await expect(snow).toHaveCSS("mask-image", "none");
	const snowHeightDifference = await snow.evaluate((node) => {
		const page = node.closest(".christmas-page")!;
		return node.getBoundingClientRect().height - page.getBoundingClientRect().height;
	});
	expect(snowHeightDifference).toBeCloseTo(0, 0);
	const snowLayers = await snow.evaluate((node) =>
		["::before", "::after"].map((pseudo) => {
			const style = getComputedStyle(node, pseudo);
			return {
				animation: style.animationName,
				opacity: Number(style.opacity),
				transform: style.transform,
			};
		}),
	);
	expect(snowLayers.map((layer) => layer.animation)).toEqual([
		"christmas-snow-fall",
		"christmas-snow-fall",
	]);
	for (const layer of snowLayers) expect(layer.opacity).toBeGreaterThanOrEqual(0.6);
	await expect
		.poll(() => snow.evaluate((node) => getComputedStyle(node, "::before").transform))
		.not.toBe(snowLayers[0].transform);
	const snowTexture = await page.request.get("/images/christmas/snowflakes.svg");
	expect(snowTexture.ok()).toBe(true);
	await expect(page.locator('[data-test="landing-output-settings-trigger"]')).toContainText("9:16");
	const editor = page.locator(".christmas-editor");
	await editor.getByRole("button", { name: "Desktop", exact: true }).click();
	await expect(prompt).toHaveValue(/main subject in the right half/);
	await expect(page.locator('[data-test="landing-output-settings-trigger"]')).toContainText("16:9");
	await editor.getByRole("button", { name: "Phone", exact: true }).click();
	await page
		.locator('input[type="file"]')
		.first()
		.setInputFiles(path.resolve(__dirname, "../public/images/christmas/pet.webp"));
	await expect(page.locator('[data-test="landing-source-panel"] img')).toBeVisible();
	await page.locator(".christmas-style-grid article").nth(2).getByRole("button").click();
	await expect(prompt).toHaveValue(/clear glass snow globe/);
	await expect(page.locator('[data-test="landing-source-panel"] img')).toBeVisible();
	await prompt.fill("My own Christmas instruction");
	page.once("dialog", (dialog) => dialog.dismiss());
	await page.locator(".christmas-style-grid article").nth(4).getByRole("button").click();
	await expect(prompt).toHaveValue("My own Christmas instruction");
	page.once("dialog", (dialog) => dialog.accept());
	await editor.getByRole("button", { name: "Create a scene", exact: true }).click();
	await expect(prompt).toHaveValue(/Create the scene without people/);
	await expect(page.locator('[data-test="landing-source-panel"] img')).toHaveCount(0);
	await expect(page.locator("#landing-source-image")).toHaveCount(0);
	await editor.getByRole("button", { name: "Use my photo", exact: true }).click();
	await expect(page.locator("#landing-source-image")).toHaveCount(1);
	for (const width of [1920, 1440, 390, 320]) {
		await page.setViewportSize({ width, height: 900 });
		await page.evaluate(() => window.scrollTo(0, 0));
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true,
		);
		await page.screenshot({ path: testInfo.outputPath(`christmas-${width}.png`), fullPage: true });
		if (width === 1920)
			await page.screenshot({ path: testInfo.outputPath("christmas-snow-desktop.png") });
	}
	await page.locator(".christmas-faq").scrollIntoViewIfNeeded();
	expect(await snow.evaluate((node) => node.getBoundingClientRect().bottom)).toBeGreaterThan(0);
	await page.screenshot({ path: testInfo.outputPath("christmas-snow-bottom-mobile.png") });
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.getByRole("button", { name: "Try preview & crop" }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByRole("button", { name: "Download wallpaper" })).toBeEnabled();
	await expect(dialog.getByLabel("Screen shape")).toHaveValue("original");
	await expect(dialog.locator("output")).toHaveText("941 × 1672 px · PNG");
	await expect(dialog.locator("canvas")).toBeVisible();
	expect(
		await dialog.locator("canvas").evaluate((node: HTMLCanvasElement) => {
			const bounds = node.getBoundingClientRect();
			return bounds.width / bounds.height / (node.width / node.height);
		}),
	).toBeCloseTo(1, 2);
	await page.screenshot({ path: testInfo.outputPath("christmas-crop.png") });
	const firstDownload = page.waitForEvent("download");
	await dialog.getByRole("button", { name: "Download wallpaper" }).click();
	const first = await firstDownload;
	const firstBytes = await readFile((await first.path())!);
	const dimensions = `${firstBytes.readUInt32BE(16)} × ${firstBytes.readUInt32BE(20)} px · PNG`;
	await expect(dialog.locator("output")).toHaveText(dimensions);
	expect(firstBytes.readUInt32BE(16)).toBeLessThanOrEqual(941);
	await dialog.getByRole("checkbox", { name: "Dark clock text" }).check();
	await expect(dialog.locator(".wallpaper-screen-overlay")).toHaveCSS("color", "rgb(36, 60, 50)");
	const darkClockDownload = page.waitForEvent("download");
	await dialog.getByRole("button", { name: "Download wallpaper" }).click();
	const darkClockBytes = await readFile((await (await darkClockDownload).path())!);
	expect(darkClockBytes.equals(firstBytes)).toBe(true);
	await dialog.getByRole("checkbox", { name: "Show screen controls" }).uncheck();
	await expect(dialog.locator(".wallpaper-screen-overlay")).toHaveCount(0);
	await expect(dialog.getByRole("checkbox", { name: "Dark clock text" })).toBeDisabled();
	const secondDownload = page.waitForEvent("download");
	await dialog.getByRole("button", { name: "Download wallpaper" }).click();
	const secondBytes = await readFile((await (await secondDownload).path())!);
	expect(secondBytes.equals(firstBytes)).toBe(true); // DOM clock never enters exported pixels.
	await dialog.getByLabel("Screen shape").selectOption("desktop");
	await expect(dialog.locator("output")).toContainText("941 × 529");
	const croppedDownload = page.waitForEvent("download");
	await dialog.getByRole("button", { name: "Download wallpaper" }).click();
	const croppedBytes = await readFile((await (await croppedDownload).path())!);
	expect(croppedBytes.readUInt32BE(16)).toBe(941);
	expect(croppedBytes.readUInt32BE(20)).toBe(529);
	expect(croppedBytes.equals(firstBytes)).toBe(false);
	await page.setViewportSize({ width: 320, height: 800 });
	await dialog.getByLabel("Screen shape").selectOption("tall");
	expect(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
	await dialog.screenshot({ path: testInfo.outputPath("christmas-crop-mobile.png") });
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	await page.goto("/christmas-wallpaper?lang=de");
	await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
	await page.goto("/christmas-wallpaper?job=private-example");
	await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
	const submissions = observeGenerationSubmissions(page);
	await page.goto("/christmas-wallpaper");
	await page
		.locator("#landing-source-image")
		.setInputFiles(path.resolve(__dirname, "../public/images/christmas/pet.webp"));
	await expect(page.locator('[data-test="landing-source-panel"] img')).toBeVisible();
	await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText(
		"Nano Banana 2 Lite",
	);
	await page
		.locator(".christmas-editor")
		.getByRole("button", { name: "Desktop", exact: true })
		.click();
	// Nano Banana 2 Lite supports both orientations in the local catalog.
	await expect(prompt).toHaveValue(/wide 16:9 composition/);
	await expect(editor.locator('[data-test="landing-output-settings-trigger"]')).toContainText(
		"16:9",
	);
	await expect(editor.locator('[data-test="landing-source-panel"] img')).toBeVisible();
	await expect(editor.getByRole("alert")).toHaveCount(0);
	expect(submissions).toEqual([]);
});

test("Christmas screen preview follows ready results and preserves applied crops", async ({
	page,
}, testInfo) => {
	test.setTimeout(120_000);
	await mockPublicImageAvailability(page);
	// Exercise portrait/landscape comparison with local, pre-existing artwork.
	await page.route("**/images/christmas/street.webp", (route) =>
		route.fulfill({
			path: path.resolve(
				__dirname,
				"../public/images/landing/variants/case-mediterranean-room-960.5746aa7c4de00985.webp",
			),
			contentType: "image/webp",
		}),
	);
	await page.goto("/christmas-wallpaper");
	await expect(
		page.locator(".christmas-editor").getByRole("button", { name: "Desktop", exact: true }),
	).toBeEnabled();
	await page.locator(".christmas-page").evaluate((node) => {
		for (const child of Array.from(node.children)) (child as HTMLElement).style.display = "none";
		const fixture = document.createElement("div");
		fixture.id = "wallpaper-interaction-fixture";
		node.append(fixture);
	});
	await page.addStyleTag({
		content: await readFile(
			path.resolve(__dirname, "../modules/christmas/wallpaper-crop.css"),
			"utf8",
		),
	});
	await page.addScriptTag({
		content: await buildWallpaperResultInteraction(path.resolve(__dirname, "..")),
	});
	await page.addStyleTag({ content: "nextjs-portal { display: none; }" });
	const fixture = page.locator("#wallpaper-interaction-fixture");
	const preview = fixture.locator(".christmas-preview");
	const picture = preview.locator(".christmas-device img");
	const setState = (next: Record<string, unknown>) =>
		page.evaluate((next) => (window as any).wallpaperFixture.set(next), next);
	await expect(preview).toHaveAttribute("data-wallpaper-source", "result");
	await expect(picture).toHaveAttribute("src", "/images/christmas/street.webp");
	await expect(preview).toContainText("Your result");
	const comparison = fixture.locator(".christmas-editor [data-comparison-view]");
	await expect(comparison).toHaveAttribute("data-comparison-view", "side-by-side");
	await expect(comparison.locator("img")).toHaveCount(2);
	await expect
		.poll(() =>
			comparison
				.locator("img")
				.evaluateAll((images) =>
					images.every(
						(image) =>
							(image as HTMLImageElement).complete && (image as HTMLImageElement).naturalWidth > 0,
					),
				),
		)
		.toBe(true);
	for (const width of [1440, 390]) {
		await page.setViewportSize({ width, height: 900 });
		const original = comparison.getByAltText("Original source image");
		const result = comparison.getByAltText("Edited result image");
		await expect(original).toHaveCSS("object-fit", "contain");
		await expect(result).toHaveCSS("object-fit", "contain");
		await expect(original.locator("..")).toHaveCSS("clip-path", "none");
		const originalBounds = (await original.boundingBox())!;
		const resultBounds = (await result.boundingBox())!;
		if (width === 1440)
			expect(originalBounds.x + originalBounds.width).toBeLessThan(resultBounds.x);
		else expect(originalBounds.y + originalBounds.height).toBeLessThan(resultBounds.y);
		await comparison.screenshot({ path: testInfo.outputPath(`comparison-complete-${width}.png`) });
		await comparison.getByRole("button", { name: "Enlarge original", exact: true }).click();
		const enlarged = page.getByRole("dialog");
		await expect(enlarged.locator("img")).toHaveAttribute(
			"src",
			"/images/christmas/fireplace.webp",
		);
		await expect(enlarged.locator("img")).toHaveCSS("object-fit", "contain");
		await enlarged.screenshot({ path: testInfo.outputPath(`comparison-enlarged-${width}.png`) });
		await page.keyboard.press("Escape");
		await expect(enlarged).toHaveCount(0);
		await comparison.getByRole("button", { name: "Enlarge result", exact: true }).click();
		await expect(enlarged.locator("img")).toHaveAttribute("src", "/images/christmas/street.webp");
		await enlarged.locator("img").click();
		await expect(enlarged).toHaveCount(0);
	}
	await fixture.getByRole("button", { name: "Slider", exact: true }).click();
	const originalLayer = comparison.locator("[style*='clip-path']");
	await expect(originalLayer).toHaveCSS(
		"background-color",
		await comparison.evaluate((node) => getComputedStyle(node).backgroundColor),
	);
	for (const width of [1440, 390, 320]) {
		await page.setViewportSize({ width, height: 900 });
		const handle = comparison.locator("div[aria-hidden=true] > span");
		const frameBounds = await comparison.boundingBox();
		const handleBounds = await handle.boundingBox();
		expect(handleBounds!.y + handleBounds!.height / 2).toBeCloseTo(
			frameBounds!.y + frameBounds!.height / 2,
			0,
		);
		await comparison.screenshot({
			path: testInfo.outputPath(`comparison-mixed-ratios-${width}.png`),
		});
	}
	await page.setViewportSize({ width: 1440, height: 900 });
	await fixture.getByRole("button", { name: "Show original", exact: true }).click();
	await expect(originalLayer).toHaveCSS("clip-path", "inset(0px 0% 0px 0px)");
	await comparison.screenshot({ path: testInfo.outputPath("comparison-full-original.png") });
	await fixture.getByRole("button", { name: "Show result", exact: true }).click();
	await expect(originalLayer).toHaveCSS("clip-path", "inset(0px 100% 0px 0px)");
	await comparison.screenshot({ path: testInfo.outputPath("comparison-full-result.png") });
	await fixture.locator(".christmas-style-grid article").nth(4).getByRole("button").click();
	await expect(preview).toHaveAttribute("data-wallpaper-source", "example");
	await expect(picture).toHaveAttribute("src", "/images/christmas/pink.webp");
	await expect(preview).toContainText("Pink Christmas");
	await preview.screenshot({ path: testInfo.outputPath("christmas-selected-example.png") });
	await preview.getByRole("button", { name: "Your result", exact: true }).click();
	await expect(picture).toHaveAttribute("src", "/images/christmas/street.webp");
	await expect(preview).not.toContainText("Pink Christmas");
	// Reselecting the already active style must also open its example.
	await fixture.locator(".christmas-style-grid article").nth(4).getByRole("button").click();
	await expect(picture).toHaveAttribute("src", "/images/christmas/pink.webp");
	await preview.getByRole("button", { name: "Your result", exact: true }).click();
	await preview.getByRole("button", { name: "Preview & crop" }).click();
	const dialog = page.getByRole("dialog");
	await expect(dialog.getByRole("button", { name: "Apply to preview" })).toBeEnabled();
	await expect(dialog.getByLabel("Screen shape")).toHaveValue("original");
	await expect(dialog).toHaveAttribute("data-orientation", "landscape");
	await expect(dialog.locator("output")).toHaveText("960 × 720 px · PNG");
	await dialog.screenshot({ path: testInfo.outputPath("christmas-crop-original-landscape.png") });
	await dialog.getByLabel("Screen shape").selectOption("desktop");
	await dialog.getByLabel("Zoom", { exact: true }).fill("1.5");
	await dialog.getByLabel("Move vertically").fill("75");
	await dialog.getByRole("checkbox", { name: "Show screen controls" }).uncheck();
	await dialog.getByRole("button", { name: "Apply to preview" }).click();
	await expect(dialog).toHaveCount(0);
	await expect(preview.locator(".christmas-device-screen")).toHaveCSS("aspect-ratio", "640 / 360");
	await expect(preview.locator(".christmas-desktop-icons")).toHaveCount(0);
	await expect(picture).toHaveCSS("position", "absolute");
	await preview.getByRole("button", { name: "Style example", exact: true }).click();
	await expect(picture).toHaveAttribute("src", "/images/christmas/pink.webp");
	await preview.getByRole("button", { name: "Your result", exact: true }).click();
	await expect(picture).toHaveAttribute("src", "/images/christmas/street.webp");
	await expect
		.poll(() =>
			picture.evaluate((node: HTMLImageElement) => {
				const bounds = node.getBoundingClientRect();
				return bounds.width / bounds.height / (node.naturalWidth / node.naturalHeight);
			}),
		)
		.toBeCloseTo(1, 2);
	await preview.getByRole("button", { name: "Preview & crop" }).click();
	await expect(dialog.getByLabel("Screen shape")).toHaveValue("desktop");
	await expect(dialog.getByLabel("Zoom", { exact: true })).toHaveValue("1.5");
	await expect(dialog.getByLabel("Move vertically")).toHaveValue("75");
	await expect(dialog.getByRole("checkbox", { name: "Show screen controls" })).not.toBeChecked();
	const download = page.waitForEvent("download");
	await dialog.getByRole("button", { name: "Download wallpaper" }).click();
	const bytes = await readFile((await (await download).path())!);
	await expect(dialog.locator("output")).toHaveText(
		`${bytes.readUInt32BE(16)} × ${bytes.readUInt32BE(20)} px · PNG`,
	);
	await page.keyboard.press("Escape");
	await preview.getByRole("button", { name: "Style example", exact: true }).click();
	await setState({ asset: "globe" });
	await expect(picture).toHaveAttribute("src", "/images/christmas/globe.webp");
	await expect(preview.locator(".christmas-device-screen")).toHaveCSS("aspect-ratio", "941 / 1672");
	await comparison.getByRole("button", { name: "Enlarge original", exact: true }).last().click();
	await expect(page.getByRole("dialog")).toBeVisible();
	await setState({ denied: true });
	await page.evaluate(() => (window as any).wallpaperFixture.invalidate());
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(preview.locator("[role=alert]")).toBeVisible();
	await expect(picture).toHaveCount(0);
	await setState({ denied: false, owner: "owner-2" });
	await expect(picture).toHaveCount(0);
	await setState({ owner: null, asset: "pet" });
	await expect(picture).toHaveAttribute("src", "/images/christmas/pet.webp");
	await preview.getByRole("button", { name: "Preview & crop" }).click();
	await expect(dialog.getByRole("button", { name: "Apply to preview" })).toBeEnabled();
	await dialog.getByLabel("Zoom", { exact: true }).fill("1.25");
	await dialog.getByRole("button", { name: "Apply to preview" }).click();
	for (const width of [1440, 390, 320]) {
		await page.setViewportSize({ width, height: 900 });
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true,
		);
		await preview.evaluate((node) => window.scrollBy(0, node.getBoundingClientRect().top - 120));
		await preview.screenshot({
			path: testInfo.outputPath(`christmas-result-preview-${width}.png`),
		});
	}
	await setState({ expiresAt: new Date(Date.now() + 1200).toISOString() });
	await expect(preview).toHaveAttribute("data-wallpaper-source", "example");
	await expect(picture).toHaveAttribute("src", "/images/christmas/pink.webp");
	await setState({ expiresAt: "2099-01-01T00:00:00Z", phase: "ready" });
	await expect(preview).toHaveAttribute("data-wallpaper-source", "result");
	await setState({ phase: "waiting" });
	await expect(preview).toHaveAttribute("data-wallpaper-source", "example");
	await setState({ phase: "ready" });
	await expect(preview).toHaveAttribute("data-wallpaper-source", "result");
	await setState({ phase: "closed" });
	await expect(preview).toHaveAttribute("data-wallpaper-source", "example");
});

test("Christmas wallpaper account status and history stay readable in the seasonal theme", async ({
	page,
}, testInfo) => {
	test.setTimeout(120_000);
	await mockPublicImageAvailability(page);
	await page.goto("/christmas-wallpaper");
	await expect(
		page.locator(".christmas-editor").getByRole("button", { name: "Desktop", exact: true }),
	).toBeEnabled();
	await page.locator(".christmas-editor").evaluate((editor) => {
		const fixture = document.createElement("div");
		fixture.id = "christmas-account-fixture";
		fixture.style.marginTop = "24px";
		editor.append(fixture);
	});
	await page.addScriptTag({
		content: await buildChristmasResultPreview(path.resolve(__dirname, "..")),
	});
	const fixture = page.locator("#christmas-account-fixture");
	await expect(
		fixture.getByRole("heading", { name: "Checking your reference image" }),
	).toBeVisible();
	await expect(fixture.locator(".studio-recent button")).toHaveCount(2);
	// Measure inherited text against the actual opaque surface in the loaded app CSS.
	const contrasts = await fixture.evaluate((node) => {
		const luminance = (color: string) => {
			const values = color
				.match(/[\d.]+/g)!
				.slice(0, 3)
				.map(Number)
				.map((value) => {
					const channel = value / 255;
					return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
				});
			return values[0] * 0.2126 + values[1] * 0.7152 + values[2] * 0.0722;
		};
		return [...node.querySelectorAll("h2, .studio-recent button.bg-background .font-medium")].map(
			(element) => {
				const foreground = luminance(getComputedStyle(element).color);
				const surface = element.closest("section, button")!;
				const background = luminance(getComputedStyle(surface).backgroundColor);
				return (
					(Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05)
				);
			},
		);
	});
	expect(contrasts).toHaveLength(2);
	for (const contrast of contrasts) expect(contrast).toBeGreaterThan(4.5);
	await fixture.screenshot({ path: testInfo.outputPath("christmas-account-components.png") });
	await page.emulateMedia({ reducedMotion: "reduce" });
	await expect
		.poll(() =>
			page
				.locator(".christmas-snow")
				.evaluate((node) =>
					["::before", "::after"].map((pseudo) => getComputedStyle(node, pseudo).animationName),
				),
		)
		.toEqual(["none", "none"]);
});

test("editing examples open the create page with an editable prompt", async ({ page }) => {
	await mockPublicImageAvailability(page);
	const editorRequests: { example: string | null; document: boolean }[] = [];
	page.on("request", (request) => {
		const url = new URL(request.url());
		if (url.pathname === "/create") {
			editorRequests.push({
				example: url.searchParams.get("example"),
				document: request.isNavigationRequest(),
			});
		}
	});
	await expectPublicPage(page, "/examples", "index");
	await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
	const links = page.locator('#examples a[href^="/create?example="]');
	await expect(links).toHaveCount(SHOWCASE_ITEMS.length);
	expect(
		await links.evaluateAll((items) => items.map((item) => item.getAttribute("href"))),
	).toEqual(SHOWCASE_ITEMS.map(({ key }) => `/create?example=${key}`));
	expect(editorRequests).toEqual([]);
	await page.locator('#examples a[href="/create?example=mediterranean"]').click();
	await expect(page).toHaveURL(/\/create\?example=mediterranean$/, { timeout: 30_000 });
	await expect(page.locator("#landing-edit-prompt")).toHaveValue(/sunlit mediterranean retreat/i);
	expect(editorRequests).toEqual([{ example: "mediterranean", document: true }]);
});

test.describe("image-to-image landing page", () => {
	test.use({ contextOptions: { reducedMotion: "reduce" } });
	test.beforeEach(async ({ page }) => {
		await mockPublicImageAvailability(page);
	});

	test("one-photo lessons apply the chosen change and preserve the uploaded image", async ({
		page,
		context,
		baseURL,
	}) => {
		await context.addCookies([
			{ name: "consent", value: "false", url: baseURL! },
			{ name: "consent_version", value: "2", url: baseURL! },
		]);
		await page.setViewportSize({ width: 390, height: 980 });
		await page.goto("/image-to-image");
		const picker = page.waitForEvent("filechooser");
		await page.getByRole("button", { name: "Use the lighting prompt" }).click();
		await (await picker).setFiles("public/images/image-tools/kingfisher.jpg");
		await expect(page.getByRole("img", { name: /preview of kingfisher/i })).toBeVisible();
		await expect(page.locator("#landing-edit-prompt")).toHaveValue(/warm sunlight/);
		let reopened = false;
		page.on("filechooser", () => {
			reopened = true;
		});
		const example = page.locator('[data-edit-exercise="style"]');
		await expect(example).toBeVisible();
		await page.addStyleTag({ content: "nextjs-portal { visibility: hidden; }" });
		await example.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
		await example
			.locator("img")
			.evaluateAll((images) =>
				Promise.all(images.map((node) => (node as HTMLImageElement).decode())),
			);
		await example.screenshot({ path: test.info().outputPath("style-exercise.png") });
		await example.getByRole("button", { name: "Use the watercolor prompt" }).click();
		await expect(page.locator("#landing-edit-prompt")).toHaveValue(
			await example.locator("blockquote").innerText(),
		);
		await expect(page.locator("#landing-edit-prompt")).not.toBeFocused();
		expect(reopened).toBe(false);
		await expect(page.getByRole("img", { name: /preview of kingfisher/i })).toBeVisible();
		await expect(page.locator('a[href="/reference-image-editor"]').first()).toBeVisible();
	});

	test("uses a phone photo for the watercolor example and preserves it across style choices", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 390, height: 844 });
		const scripts = Promise.withResolvers<void>();
		await page.route(/\/_next\/static\/chunks\/.*\.js(?:\?|$)/, async (route) => {
			await scripts.promise;
			await route.continue();
		});
		const watercolorTab = page.locator("#image-example-tab-style");
		try {
			await page.goto("/image-to-image", { waitUntil: "commit" });
			await watercolorTab.click();
			await expect(page).toHaveURL(/#image-example-style$/);
		} finally {
			scripts.resolve();
		}
		await expect(watercolorTab).toHaveAttribute("aria-selected", "true");
		await expect(page).toHaveURL(/\/image-to-image$/);
		const choose = page.getByRole("button", { name: "Try this edit with my photo" });
		const picker = page.waitForEvent("filechooser");
		await choose.click();
		await (
			await picker
		).setFiles({
			name: "my-photo.png",
			mimeType: "image/png",
			buffer: Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
				"base64",
			),
		});
		const prompt = page.locator("#image-editor textarea").first();
		await expect(prompt).toHaveValue(/soft watercolor/);
		await expect(page.getByRole("button", { name: /Try one free edit/i })).toBeVisible();
		await expect(page.getByRole("img", { name: /preview of my-photo/i })).toBeVisible();
		await prompt.fill("Keep the watercolor brush strokes and soften the sky.");
		let secondPicker = false;
		page.once("filechooser", () => {
			secondPicker = true;
		});
		await page.locator("#image-example-tab-background").click();
		await choose.click();
		await expect(prompt).toHaveValue(/Keep the product/);
		expect(secondPicker).toBe(false);
	});

	for (const width of [1440, 390, 320]) {
		test(`has focused metadata and preserves the shared composer at ${width}px`, async ({
			page,
			context,
		}) => {
			test.setTimeout(90_000);
			await page.setViewportSize({ width, height: 900 });
			await context.addCookies([
				{ name: "NEXT_LOCALE", value: "de", url: new URL(baseUrl).origin },
			]);
			await expectPublicPage(page, "/image-to-image", "index");
			await expect(page.locator("html")).toHaveAttribute("lang", "en");
			await expect(page).toHaveTitle("Image to Image AI Generator | EzImageAI");
			await expect(page.getByRole("heading", { level: 1 })).toHaveText(
				"Image to Image AI Generator",
			);
			await expect(page.locator('meta[property="og:title"]')).toHaveAttribute(
				"content",
				await page.title(),
			);
			const schemas = await page
				.locator('script[type="application/ld+json"]')
				.evaluateAll((scripts) =>
					scripts.flatMap((script) => {
						const data = JSON.parse(script.textContent ?? "{}");
						return data["@graph"] ?? [data];
					}),
				);
			expect(schemas).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						"@type": "BreadcrumbList",
						itemListElement: expect.arrayContaining([
							expect.objectContaining({
								position: 2,
								name: "Image to Image AI",
								item: new URL("/image-to-image", baseUrl).href,
							}),
						]),
					}),
				]),
			);
			const generator = page.locator('[data-test="landing-generator"]');
			const prompt = generator.getByRole("textbox", { name: "Image prompt", exact: true });
			const action = generator.locator('[data-test="landing-generate"]');
			await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText(
				"GPT Image 2",
			);
			const chooser = page.waitForEvent("filechooser");
			await page.getByRole("button", { name: "Try this edit with my photo" }).first().click();
			await (await chooser).setFiles([]);
			await expect(prompt).toHaveValue(/Keep the product, its shape/);
			await expect(page.getByRole("heading", { level: 1 })).toBeInViewport();
			await expect(action).toBeEnabled();
			await expect(page.locator("#landing-source-image")).toHaveAttribute(
				"aria-label",
				"Reference image · optional",
			);
			await expect(page.locator('[data-test="landing-source-panel"] button')).toHaveAccessibleName(
				/optional/i,
			);
			const [sourceRect, ideasRect, promptRect, controlsRect] = await Promise.all([
				box(generator.locator("[data-reference-upload]")),
				box(generator.locator(".composer-prompt-ideas")),
				box(prompt),
				box(generator.locator('[data-test="landing-controls-panel"]')),
			]);
			expect(sourceRect.x + sourceRect.width).toBeLessThanOrEqual(promptRect.x);
			expect(Math.abs(sourceRect.y - ideasRect.y)).toBeLessThan(2);
			expect(promptRect.y).toBeGreaterThanOrEqual(ideasRect.y + ideasRect.height);
			expect(controlsRect.y).toBeGreaterThan(
				Math.max(sourceRect.y + sourceRect.height, promptRect.y + promptRect.height),
			);
			await generator.getByRole("button", { name: /^Open output settings:/ }).click();
			const settings = page.locator('[data-test="landing-output-settings-panel"]');
			await expect(settings).toBeVisible();
			await expect(settings.getByRole("button", { name: "1K", exact: true })).toHaveAttribute(
				"aria-pressed",
				"true",
			);
			await settings.getByText("1:1", { exact: true }).click();
			await expect(settings.getByRole("radio", { name: "1:1", exact: true })).toBeChecked();
			expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
				true,
			);
			await page.keyboard.press("Escape");
			await expect(settings).toBeHidden();
			expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
				true,
			);
			await page.screenshot({
				path: test.info().outputPath(`image-to-image-${width}-viewport.png`),
			});
			await page.screenshot({
				path: test.info().outputPath(`image-to-image-${width}.png`),
				fullPage: true,
			});
			await page.locator("#landing-source-image").setInputFiles({
				name: "reference.png",
				mimeType: "image/png",
				buffer: Buffer.from(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
					"base64",
				),
			});
			await expect(page.getByRole("img", { name: /preview of reference.png/i })).toBeVisible();
			await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText(
				"Nano Banana 2 Lite",
			);
			await expect(
				generator.getByRole("textbox", { name: "Edit instruction", exact: true }),
			).toHaveValue(/Keep the product, its shape/);
			await expect(action).toBeEnabled();
			await page.getByRole("button", { name: /remove image/i }).click();
			await expect(prompt).toHaveValue(/Keep the product, its shape/);
			await expect(action).toBeEnabled();
		});
	}

	for (const locale of ["de", "es", "fr"]) {
		test(`indexes the translated ${locale} page with its own canonical`, async ({ page }) => {
			const response = await page.goto(`/image-to-image?lang=${locale}`);
			expect(response?.status()).toBe(200);
			expect(response?.headers()["x-robots-tag"]).toBeUndefined();
			await expect(page.locator("html")).toHaveAttribute("lang", locale);
			await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
			await expect(page.getByRole("heading", { level: 1 })).not.toHaveText(
				"Image to Image AI Generator",
			);
			await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
				"href",
				new URL(`/image-to-image?lang=${locale}`, baseUrl).href,
			);
		});
	}
});

test("keeps the English prompt headline for both previous homepage headline groups", async ({
	page,
	context,
}) => {
	test.setTimeout(150_000);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.route("**/api/analytics/policy", (route) =>
		route.fulfill({ json: { requiresOptIn: true, privacySignal: false } }),
	);
	await page.route("**/api/analytics/traffic", (route) =>
		route.fulfill({ json: { accepted: true } }),
	);
	const logged: string[] = [];
	await page.route("**/api/analytics/events", (route) => {
		for (const { event } of route.request().postDataJSON().observations) {
			if (
				event?.name === "experiment_exposed" &&
				event.properties.experiment?.experimentId === "homepage-headline-v2"
			)
				logged.push(event.properties.experiment.variant);
		}
		return route.fulfill({ json: { accepted: true } });
	});
	for (const arm of ["control", "prompt"]) {
		let hash = "";
		for (let i = 0; i < 100; i++) {
			hash = "sha256:" + createHash("sha256").update(String(i)).digest("hex");
			if (growthExperimentVariant(HOMEPAGE_HEADLINE_EXPERIMENT, hash) === arm) break;
		}
		await context.addCookies(
			[
				["ezpic_analytics_session", hash],
				["consent", "true"],
				["consent_version", "2"],
			].map(([name, value]) => ({ name: name!, value: value!, url: baseUrl })),
		);
		await page.goto("/");
		const title = "Free AI Image Editor With a Prompt";
		await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
		await expect(page).toHaveTitle("AI Image Editor — Prompt Editing | EzImageAI");
		await expect(page.locator('meta[name="description"]')).toHaveAttribute(
			"content",
			"AI image editor: edit photos with prompts beyond fixed templates. Private images and clear credits; safety and usage limits apply.",
		);
		const showcase = page.locator("#homepage-showcase");
		await expect(showcase).toBeVisible({ timeout: 15_000 });
		await showcase.getByRole("button", { name: "Close previews" }).click();
		await expect(showcase).toBeHidden();
		await expect(
			page.getByText("Pick a style and add your photo. One free edit for eligible guests."),
		).toBeVisible();
		await expect(page.locator('[data-test="content-policy-reminder"]')).toContainText(
			"Adult / NSFW content is prohibited",
		);
		await page.getByRole("heading", { level: 1 }).scrollIntoViewIfNeeded();
		await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
		for (const width of arm === "control" ? [390, 320, 540, 840, 841, 1440] : [390]) {
			await page.setViewportSize({ width, height: width < 540 ? 844 : 900 });
			const intro = page.locator("#image-editor h1 + p");
			const picker = page.getByRole("button", { name: "Orbit", exact: true });
			const editor = page.locator('[data-test="landing-generator"]');
			const [copy, controls, form] = await Promise.all(
				[intro, picker, editor].map((el) => el.boundingBox()),
			);
			expect(copy!.y + copy!.height).toBeLessThan(Math.min(controls!.y, form!.y));
			expect(form!.y).toBeLessThan(550);
			expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
				true,
			);
			await page.screenshot({ path: test.info().outputPath(`headline-${arm}-${width}.png`) });
		}
		await page.setViewportSize({ width: 390, height: 844 });
		if (arm === "control") {
			const reel = page.locator("[data-portrait]");
			const apply = reel.getByRole("button", { name: "Use my photo" });
			const colors = new Set<string>();
			for (const look of ["Below the surface", "Crimson sky", "Orbit"]) {
				await reel.getByRole("button", { name: look, exact: true }).click();
				await expect(apply).toBeEnabled();
				await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
				colors.add(await apply.evaluate((el) => getComputedStyle(el).backgroundColor));
				await reel.screenshot({
					path: test.info().outputPath(`portrait-${look}.png`),
					animations: "disabled",
				});
			}
			expect(colors.size).toBe(3);
		}
		await page.reload();
		await expect(page.getByRole("heading", { level: 1 })).toHaveText(title);
		expect(logged).toEqual([]);
	}
	await page.setViewportSize({ width: 1366, height: 900 });
	await expect(page.getByRole("heading", { level: 1 })).toHaveText(
		"Free AI Image Editor With a Prompt",
	);
	await page.goto("/?lang=de");
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("KI-Bildeditor mit Texteingabe");
	await page.goto("/create");
	await expect(page.getByRole("heading", { level: 1 })).not.toContainText(
		"AI Image Editor With a Prompt",
	);
});

test.describe("consolidated public routes", () => {
	test("photo-to-figurine header sign-in keeps the selected photo and look in the browser draft", async ({
		page,
		baseURL,
	}) => {
		await page.route("**/api/**", (route) =>
			route.fulfill({ status: route.request().method() === "GET" ? 200 : 403, json: null }),
		);
		await mockPublicImageAvailability(page);
		await page.route("**/login?**", (route) =>
			route.fulfill({ contentType: "text/html", body: "<h1>Sign in</h1>" }),
		);
		await page.goto("/photo-to-figurine?lang=fr&look=guitar");
		await expect(page.locator('[data-test="figurine-studio"] input[value="guitar"]')).toBeEnabled();
		await page.locator("#landing-source-image").setInputFiles({
			name: "figurine-portrait.png",
			mimeType: "image/png",
			buffer: Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
				"base64",
			),
		});
		const preview = page.getByRole("img", { name: /figurine-portrait/i }).first();
		await expect(preview).toBeVisible();
		await page.locator('header.studio-topbar a[href^="/login?"]:visible').first().click();
		await expect(page).toHaveURL(/\/login\?redirectTo=/);
		const returnUrl = new URL(new URL(page.url()).searchParams.get("redirectTo")!, baseURL);
		expect(returnUrl.origin).toBe(new URL(baseURL!).origin);
		expect(returnUrl.pathname).toBe("/photo-to-figurine");
		expect(returnUrl.searchParams.get("lang")).toBe("fr");
		expect(returnUrl.searchParams.get("look")).toBe("guitar");
		expect(returnUrl.searchParams.get("authDraft")).toMatch(/^[\da-f-]{36}$/i);
		await page.goto(returnUrl.href);
		await expect(preview).toBeVisible();
		await expect(page.locator('[data-test="figurine-studio"] input[value="guitar"]')).toBeChecked();
	});

	test("photo-to-figurine serves four translated tool pages and keeps personal views out of search", async ({
		page,
		baseURL,
	}) => {
		test.setTimeout(120_000);
		await mockPublicImageAvailability(page);
		const toolPath = "/photo-to-figurine";
		const headings = new Set<string>();
		for (const locale of ["en", "de", "es", "fr"] as const) {
			const bundle = path.resolve(
				__dirname,
				`../../../packages/i18n/translations/${locale}/saas.json`,
			);
			const { figurine } = JSON.parse(await readFile(bundle, "utf8")) as Pick<
				UnifiedAppMessages,
				"figurine"
			>;
			const href = toolPath + (locale === "en" ? "" : `?lang=${locale}`);
			const preview = new URL(href, baseURL);
			preview.searchParams.set("look", "postcard");
			const response = await page.goto(preview.href);
			expect(response?.status()).toBe(200);
			expect(response?.headers()["x-robots-tag"]).toBeUndefined();
			await expect(page.locator("html")).toHaveAttribute("lang", locale);
			const heading = page.getByRole("heading", { level: 1 });
			await expect(heading).toHaveCount(1);
			await expect(heading).toContainText(figurine.name);
			await expect(heading).toContainText(figurine.studio.title);
			await expect(
				page.locator('[data-test="figurine-studio"] input[value="postcard"]'),
			).toBeChecked();
			headings.add(await heading.innerText());
			await expect(page.locator('meta[name="description"]')).toHaveAttribute(
				"content",
				figurine.meta.description,
			);
			await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
				"href",
				new URL(href, baseURL).href,
			);
			await expect(page.locator('link[hreflang="fr"]')).toHaveAttribute(
				"href",
				new URL(`${toolPath}?lang=fr`, baseURL).href,
			);
			await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
				"content",
				/^index, follow/,
			);
			await expect(
				page.locator('[data-footer-group="tools"]').getByRole("link", { name: figurine.name }),
			).toHaveAttribute("href", href);
			await expect(page.locator('#image-editor [data-test="landing-generator"]')).toBeAttached();
			const externalTargets = await page
				.locator("main a[href], main img[src]")
				.evaluateAll((elements) =>
					elements.flatMap((element) => {
						const target =
							element instanceof HTMLImageElement
								? element.currentSrc || element.src
								: (element as HTMLAnchorElement).href;
						const url = new URL(target, location.href);
						const original = url.pathname === "/_next/image" ? url.searchParams.get("url") : null;
						return [url, ...(original ? [new URL(original, url)] : [])]
							.filter(
								(result) => /^https?:$/.test(result.protocol) && result.origin !== location.origin,
							)
							.map((result) => result.href);
					}),
				);
			expect(externalTargets).toEqual([]);
		}
		expect(headings.size).toBe(4);
		const response = await page.goto(`${toolPath}?lang=fr&authDraft=private&look=guitar`);
		expect(response?.headers()["x-robots-tag"]).toBe("noindex, nofollow");
		await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
			"content",
			"noindex, nofollow",
		);
		await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
			"href",
			new URL(`${toolPath}?lang=fr`, baseURL).href,
		);
	});

	for (const path of indexableRoutes) {
		test(`${path} is an indexable same-origin page`, async ({ page }) => {
			if (path === "/") {
				test.setTimeout(90_000);
				await mockPublicImageAvailability(page);
			}
			const response = await expectPublicPage(page, path, "index");
			if (path === "/") {
				const html = await response!.text();
				const initialHeading = html.match(/<h1(?:\s|>)[\s\S]*?<\/h1>/)?.[0] ?? "";
				expect(initialHeading.replace(/<[^>]*>/g, "")).toBe("Free AI Image Editor With a Prompt");
				expect(html).not.toMatch(/no restrictions/i);
				expect(html).toContain("flexible prompt editing");
				expect(html).toContain("How does prompt-based photo editing work?");
				await expect(page).toHaveTitle("AI Image Editor — Prompt Editing | EzImageAI");
				await expect(page.locator('meta[name="description"]')).toHaveAttribute(
					"content",
					"AI image editor: edit photos with prompts beyond fixed templates. Private images and clear credits; safety and usage limits apply.",
				);
				await expect(page.locator('meta[property="og:title"]')).toHaveAttribute(
					"content",
					await page.title(),
				);
				const explanation = page.locator("#faq details").filter({
					hasText: "How does prompt-based photo editing work?",
				});
				await explanation.locator("summary").click();
				await expect(explanation.locator("p")).toBeVisible();
				await expect(explanation).toContainText("model capabilities, and plan limits still apply");
				for (const width of [1440, 390, 320]) {
					await page.setViewportSize({ width, height: 900 });
					await page.getByRole("heading", { level: 1 }).scrollIntoViewIfNeeded();
					const intro = page.locator("#image-editor h1 ~ p");
					await expect(intro).toHaveCount(1);
					await expect(intro).toHaveText(
						"Pick a style and add your photo. One free edit for eligible guests.",
					);
					await expect(intro).toBeVisible();
					expect(
						await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
					).toBe(true);
					await page.screenshot({ path: test.info().outputPath(`seo-home-${width}.png`) });
				}
			}
		});
	}

	test("the landing footer exposes every public destination", async ({ page }) => {
		await mockPublicImageAvailability(page);
		await page.goto("/");
		const footer = page.getByRole("contentinfo");
		await expect(footer).toBeVisible();

		for (const path of requiredFooterRoutes) {
			await expect(
				footer.locator(`a[href="${path}"]`),
				`missing footer link ${path}`,
			).toBeVisible();
		}
	});

	test("pricing offers three annual plans, four monthly plans and four credit packs", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto("/pricing");
		const intervalFieldset = page.getByRole("group", {
			name: "Monthly, Yearly, Credit Packs",
		});
		const monthly = page.locator('[data-test="public-pricing-interval-month"]');
		const yearly = page.locator('[data-test="public-pricing-interval-year"]');
		const creditPacksTab = page.locator('[data-test="public-pricing-credit-packs-tab"]');

		await expect(yearly).toHaveAttribute("aria-pressed", "true");
		await expect(monthly).toHaveAttribute("aria-pressed", "false");
		await expect(yearly).toContainText("-50%");
		await expect(intervalFieldset).toBeVisible();
		const intervalWidths = await intervalFieldset.evaluate((element) => ({
			clientWidth: element.clientWidth,
			scrollWidth: element.scrollWidth,
		}));
		expect(intervalWidths.scrollWidth).toBeLessThanOrEqual(intervalWidths.clientWidth);
		await expect(page.locator('[data-test="public-pricing-plan"]')).toHaveCount(3);
		await expect(
			page.locator('[data-test="public-pricing-plan"][data-plan-id="creator"]'),
		).toContainText("Pro");
		await expect(
			page.locator('[data-test="public-pricing-plan"][data-plan-id="ultimate"]'),
		).toContainText("Ultimate");
		await expect(
			page.locator('[data-test="public-pricing-plan"][data-plan-id="studio"]'),
		).toContainText("Max");
		await expect(page.locator('[data-test="public-pricing-creator-price"]')).toHaveText("$9.50");
		await expect(page.locator('[data-test="public-pricing-ultimate-price"]')).toHaveText("$24.50");
		await expect(page.locator('[data-test="public-pricing-studio-price"]')).toHaveText("$39.50");
		await expect(page.locator('[data-test="public-pricing-creator-annual-summary"]')).toContainText(
			/\$114.*\$114.*50%.*12 monthly payments/,
		);
		await expect(
			page.locator('[data-test="public-pricing-ultimate-annual-summary"]'),
		).toContainText(/\$294.*\$294.*50%.*12 monthly payments/);
		await expect(page.locator('[data-test="public-pricing-studio-annual-summary"]')).toContainText(
			/\$474.*\$474.*50%.*12 monthly payments/,
		);

		await monthly.click();
		await expect(monthly).toHaveAttribute("aria-pressed", "true");
		await expect(page.locator('[data-test="public-pricing-plan"]')).toHaveCount(4);
		await expect(page.locator('[data-test="public-pricing-starter-price"]')).toHaveText("$9.90");
		await expect(page.locator('[data-plan-id="starter"]')).toContainText("250 credits per month");
		await expect(page.locator('[data-test="public-pricing-creator-price"]')).toHaveText("$19");
		await expect(page.locator('[data-test="public-pricing-ultimate-price"]')).toHaveText("$49");
		await expect(page.locator('[data-test="public-pricing-studio-price"]')).toHaveText("$79");

		await creditPacksTab.click();
		await expect(creditPacksTab).toHaveAttribute("aria-pressed", "true");
		await expect(page.locator("#public-subscription-pricing")).toBeHidden();
		await expect(page.locator('[data-test="public-pricing-credit-packs"]')).toBeVisible();
		await expect(page.locator('[data-test="public-credit-pack"]')).toHaveCount(4);

		for (const pack of [
			{ key: "credits-1500", base: "1,500", subscriber: "1,800", price: "$59" },
			{ key: "credits-3000", base: "3,000", subscriber: "3,600", price: "$109" },
			{ key: "credits-5000", base: "5,000", subscriber: "6,000", price: "$169" },
			{ key: "credits-8000", base: "8,000", subscriber: "9,600", price: "$259" },
		] as const) {
			const card = page.locator(`[data-test="public-credit-pack"][data-pack-key="${pack.key}"]`);
			await expect(card).toContainText(`${pack.base} Credits`);
			await expect(card).toContainText(pack.price);
			await expect(card).toContainText(`Subscribers receive ${pack.subscriber} credits`);
			await expect(card).toContainText("Valid for 6 months");
		}
	});

	test("the Blog exposes at least one factual article at a stable route", async ({ page }) => {
		await page.goto("/blog");
		const articleLink = page.locator('main a[href^="/blog/"]').first();
		await expect(articleLink).toBeVisible();
		const href = await articleLink.getAttribute("href");
		expect(href).toMatch(/^\/blog\/[a-z0-9][a-z0-9/-]*$/);
		await expectPublicPage(page, href!, "index");
		await expect(page.locator("main")).not.toContainText(
			/acme|lorem ipsum|favorite things|awesome second post/i,
		);
	});

	test("contact fails closed to a configured mail link and never renders a form", async ({
		page,
	}) => {
		await page.goto("/contact");
		await expect(page.locator("form")).toHaveCount(0);
		const configuredEmail = process.env.NEXT_PUBLIC_SUPPORT_EMAIL?.trim();
		const mailLinks = page.locator('a[href^="mailto:"]');
		const mailHrefs = await mailLinks.evaluateAll((links) =>
			links.map((link) => link.getAttribute("href")),
		);
		if (configuredEmail) {
			expect(mailHrefs.length).toBeGreaterThan(0);
			for (const href of mailHrefs) {
				const target = new URL(href!);
				expect(target.protocol).toBe("mailto:");
				expect(decodeURIComponent(target.pathname)).toBe(configuredEmail);
			}
		} else {
			expect(mailHrefs).toEqual([]);
		}
	});

	test("the OpenAPI reference remains available at /api/docs", async ({ request }) => {
		const response = await request.get("/api/docs");
		expect(response.status()).toBe(200);
		expect(response.headers()["content-type"]).toContain("text/html");
		expect(await response.text()).toMatch(/EzImageAI/i);
	});

	test("public legal pages stay English regardless of the account locale cookie", async ({
		browser,
	}) => {
		const context = await browser.newContext({
			baseURL: baseUrl,
			storageState: { cookies: [], origins: [] },
		});
		try {
			const page = await context.newPage();
			const cookieUrl = new URL(baseUrl).origin;

			await context.addCookies([{ name: "NEXT_LOCALE", value: "de", url: cookieUrl }]);
			const privacyResponse = await page.goto("/privacy");
			expect(privacyResponse?.status()).toBe(200);
			expect(new URL(page.url()).pathname).toBe("/privacy");
			await expect(page.locator("html")).toHaveAttribute("lang", "en");
			await expect(page.getByRole("heading", { level: 1, name: "Privacy Policy" })).toBeVisible();
			await expect(
				page.getByRole("heading", { level: 2, name: "Private media and access" }),
			).toBeVisible();

			await context.addCookies([{ name: "NEXT_LOCALE", value: "es", url: cookieUrl }]);
			const termsResponse = await page.goto("/terms");
			expect(termsResponse?.status()).toBe(200);
			expect(new URL(page.url()).pathname).toBe("/terms");
			await expect(page.locator("html")).toHaveAttribute("lang", "en");
			await expect(page.getByRole("heading", { level: 1, name: "Terms of Service" })).toBeVisible();
			await expect(
				page.getByRole("heading", { level: 2, name: "Accounts and the editing workflow" }),
			).toBeVisible();
		} finally {
			await context.close();
		}
	});

	for (const redirect of legacyRedirects) {
		test(`${redirect.from} permanently redirects to ${redirect.to}`, async ({ request }) => {
			const response = await request.get(redirect.from, { maxRedirects: 0 });
			expect(response.status()).toBe(308);
			const location = response.headers().location;
			expect(location).toBeDefined();
			expect(new URL(location!, baseUrl).pathname).toBe(redirect.to);
			expect(new URL(location!, baseUrl).origin).toBe(new URL(baseUrl).origin);
		});
	}
});

async function box(locator: Locator) {
	return locator.evaluate((element) => {
		const { x, y, width, height } = element.getBoundingClientRect();
		return { x, y, width, height };
	});
}

async function expectPublicPage(
	page: import("@playwright/test").Page,
	path: string,
	indexing: "index" | "noindex",
) {
	const response = await page.goto(path);
	expect(response?.status()).toBe(200);
	expect(new URL(page.url()).pathname).toBe(path);
	await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);

	const canonical = await page.locator('link[rel="canonical"]').getAttribute("href");
	expect(canonical).not.toBeNull();
	expect(new URL(canonical!).origin).toBe(new URL(baseUrl).origin);
	expect(new URL(canonical!).pathname).toBe(path);

	const robots = (await page.locator('meta[name="robots"]').getAttribute("content")) ?? "";
	const directives = new Set(
		robots
			.split(",")
			.map((directive) => directive.trim().toLowerCase())
			.filter(Boolean),
	);
	expect(directives.has(indexing)).toBe(true);
	expect(directives.has("follow")).toBe(true);
	if (indexing === "index") expect(directives.has("noindex")).toBe(false);
	return response;
}
