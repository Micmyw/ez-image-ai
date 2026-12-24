import { expect, test } from "@playwright/test";
import pg from "pg";

import { assertLocalMediaE2E } from "../../../tooling/e2e/src/guard";
import { captureConsentedGrowthEvents, captureStarterEvents } from "./growth-events";

const localEnvironment = assertLocalMediaE2E();
const pool = new pg.Pool({ connectionString: localEnvironment.databaseUrl });
const freeEmail = `media-e2e-free-${localEnvironment.runId}@example.test`;
const modelFamilies = [
	[
		"Nano Banana",
		[
			"image-nano-banana-2-lite",
			"image-nano-banana",
			"image-nano-banana-2",
			"image-nano-banana-pro",
		],
	],
	[
		"GPT Image",
		[
			"image-gpt-image-1-5",
			"image-gpt-image-2",
			"image-gpt-image-2-5-flare",
			"image-gpt-image-2-5-sunburst",
		],
	],
	[
		"Seedream",
		["image-seedream-4", "image-seedream-4-5", "image-seedream-5-lite", "image-seedream-5-pro"],
	],
] as const;

test.afterAll(async () => pool.end());
test.setTimeout(90_000);

for (const width of [1440, 390]) {
	test(`subscription upgrade keeps model selection in the editor until requested at ${width}px`, async ({
		page,
	}, testInfo) => {
		// Mock checkout has no live PayPal readiness; explicitly exercise the available offer.
		await page.route("**/api/rpc/payments/getImagePassOffer", (route) =>
			route.fulfill({ json: { json: { available: true } } }),
		);
		await page.setViewportSize({ width, height: 1000 });
		const instruction = "Keep this instruction while I compare image models.";
		const quotes: unknown[] = [];
		const expectedQuotes: unknown[] = [];
		const businessRequests: string[] = [];
		page.on("request", (request) => {
			const path = new URL(request.url()).pathname;
			if (path === "/api/rpc/media/createQuote") {
				quotes.push(request.postDataJSON().json);
				return;
			}
			if (
				/\/api\/rpc\/.*\/(createQuote|submitGuestGeneration|submitGeneration|retryGeneration|createGeneration|createCheckoutLink|createImagePassCheckout|createCreditPackCheckout|submit)$/.test(
					path,
				)
			)
				businessRequests.push(path);
		});
		await page.goto("/create?model=image-nano-banana-2-lite");
		const form = page.locator('[data-test="registered-generator"]');
		await expect(form).toHaveAttribute("data-editor-ready", "true");
		const prompt = form.locator("textarea");
		const account = (
			await pool.query<{ credits: string; subscriptions: string }>(
				`SELECT
				(SELECT COALESCE(sum(lot."remainingAmount"), 0)::text
				 FROM credit_lot lot JOIN credit_account account ON account.id=lot."accountId"
				 WHERE account."ownerType"='USER' AND account."ownerId"=u.id
				   AND (lot."expiresAt" IS NULL OR lot."expiresAt">now())) AS credits,
				(SELECT count(*)::text FROM subscription sub
				 WHERE sub."ownerType"='USER' AND sub."ownerId"=u.id
				   AND sub.status IN ('ACTIVE', 'PAST_DUE', 'CANCELED')
				   AND (sub."currentPeriodEnd">now() OR sub."graceEndsAt">now())) AS subscriptions
				 FROM "user" u WHERE u.email=$1`,
				[freeEmail],
			)
		).rows[0];
		expect(Number(account?.credits ?? "0")).toBeGreaterThanOrEqual(8);
		expect(account?.subscriptions).toBe("0");
		const modelTrigger = page.locator('[data-test="editor-model-trigger"]');
		for (const [family, products] of modelFamilies) {
			for (const productKey of products) {
				await modelTrigger.click();
				await page.getByRole("button", { name: family, exact: true }).click();
				const option = page.locator(`[data-test="editor-model-${productKey}"]`);
				await expect(option).toBeEnabled();
				const freeDefault =
					productKey === "image-nano-banana-2-lite" || productKey === "image-gpt-image-2";
				if (freeDefault) await expect(option).not.toContainText("Paid plan");
				else await expect(option).toContainText("Paid plan");
				await option.click();
				await expect(page).toHaveURL(new RegExp(`model=${productKey}(?:&|$)`));
				if (freeDefault) {
					if (productKey === "image-nano-banana-2-lite") await prompt.fill(instruction);
					const submit = page.locator('[data-test="generation-submit"]');
					await expect(submit).toBeEnabled();
					await expect(submit).toContainText("5 credits");
					await expect(page.locator('[data-test="editor-model-upgrade"]')).toHaveCount(0);
					// Let each eligible 1K draft prepare before switching. The upgrade flow
					// must never add a quote, submit a generation or start checkout.
					expectedQuotes.push({
						productKey,
						input: {
							kind: "text-to-image",
							prompt: instruction,
							skuKey:
								productKey === "image-gpt-image-2" ? "gpt-image-2-1k" : "nano-banana-2-lite-1k",
						},
						fundingSource: "CREDITS",
						preparation: { expectedCredits: "5", idempotencyKey: expect.stringMatching(/\S/) },
					});
					await expect.poll(() => quotes).toMatchObject(expectedQuotes);
					if (productKey === "image-gpt-image-2") {
						await page.locator('[data-test="editor-output-settings-trigger"]').click();
						const settings = page.locator('[data-test="editor-output-settings-panel"]');
						await expect(settings.getByRole("button", { name: "1K", exact: true })).toHaveAttribute(
							"aria-pressed",
							"true",
						);
						await settings.getByRole("button", { name: "2K", exact: true }).click();
						await page.keyboard.press("Escape");
						await expect(settings).toBeHidden();
						await expect(submit).toHaveCount(0);
						await expect(page.locator('[data-test="editor-model-upgrade"]')).toContainText(
							"11 credits",
						);
						await expect(page.locator('[data-test="editor-model-access-notice"]')).toBeVisible();
					}
				} else {
					await expect(page.locator('[data-test="generation-submit"]')).toHaveCount(0);
					await expect(page.locator('[data-test="editor-model-upgrade"]')).toBeEnabled();
					await expect(page.locator('[data-test="editor-model-access-notice"]')).toBeVisible();
				}
				await expect(prompt).toHaveValue(instruction);
			}
		}
		await expect(modelTrigger).toContainText("Seedream 5 Pro");
		const dialog = page.getByRole("dialog", { name: "Unlock more image models", exact: true });
		await expect(dialog).toBeHidden();
		await expect(page.locator('[data-test="editor-model-access-notice"]')).toContainText(
			"Seedream 5 Pro",
		);
		await expect(prompt).toHaveValue(instruction);
		await modelTrigger.click();
		const selectedOption = page.locator('[data-test="editor-model-image-seedream-5-pro"]');
		await expect(selectedOption).toContainText("Paid plan");
		await expect(selectedOption).toContainText("Up to 2K");
		await page.keyboard.press("Escape");
		await page.screenshot({
			path: testInfo.outputPath("model-selection.png"),
			animations: "disabled",
		});
		const upgrade = page.locator('[data-test="editor-model-upgrade"]');
		await expect(upgrade).toBeEnabled();
		await expect(upgrade).toContainText(/\d+ credits/);
		await upgrade.click();
		await expect(dialog).toBeVisible();
		await expect(dialog.locator('[data-test="selected-image-pass-offer"]')).toContainText("$2.99");
		await dialog.getByRole("button", { name: "Choose a plan", exact: true }).click();
		await expect(page).toHaveURL(/\/pricing\?returnTo=/);
		await expect(page.getByRole("dialog", { name: "Image models", exact: true })).toBeHidden();
		await expect(page.locator('[data-test="pricing-image-pass"]')).toContainText("$2.99");
		await expect(page.locator('[data-test="public-pricing-plan"]')).toHaveCount(3);
		await page.locator('[data-test="public-pricing-credit-packs-tab"]').click();
		await expect(page.locator('[data-test="public-pricing-credit-packs"]')).toBeVisible();
		await expect(page.locator('[data-test="public-credit-pack"]')).toHaveCount(4);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true,
		);
		await page.screenshot({
			path: testInfo.outputPath("shared-pricing.png"),
			animations: "disabled",
		});
		const saved = await page.evaluate(() =>
			JSON.parse(sessionStorage.getItem("ezpic.editor-upgrade.v1") ?? "null"),
		);
		expect(saved.draft.productKey).toBe("image-seedream-5-pro");
		expect(saved.draft.input.prompt).toBe(instruction);
		expect(saved.draft.input.kind).toBe("text-to-image");
		expect(saved.draft.input).not.toHaveProperty("sourceAssetId");
		expect(saved.sourceReady).toBe(false);
		await page.getByRole("link", { name: "Keep editing", exact: true }).click();
		await expect(modelTrigger).toContainText("Seedream 5 Pro");
		await expect(prompt).toHaveValue(instruction);
		await expect(dialog).toBeHidden();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true,
		);
		expect(quotes).toMatchObject(expectedQuotes);
		expect(businessRequests).toEqual([]);
	});
}

test("subscription upgrade for Starter in the mobile editor preserves the draft and the current cost without starting a purchase", async ({
	page,
	baseURL,
}) => {
	test.setTimeout(90_000);
	await page.setViewportSize({ width: 360, height: 640 });

	await captureConsentedGrowthEvents(page);
	const { clicks, views, actions } = await captureStarterEvents(page, baseURL!);
	await page.route("**/api/rpc/payments/getImagePassOffer**", (route) =>
		route.fulfill({ json: { json: { available: true } } }),
	);
	await page.route("**/api/rpc/payments/getProviderAvailability**", (route) =>
		route.fulfill({
			json: { json: { providers: [{ name: "waffo", capabilities: { checkout: true } }] } },
		}),
	);
	const submissions: string[] = [];
	page.on("request", (request) => {
		const path = new URL(request.url()).pathname;
		if (
			/\/(createCheckoutLink|createCreditPackCheckout|createGeneration|submitGeneration|submit)$/.test(
				path,
			)
		)
			submissions.push(path);
	});
	await page.goto("/create");
	const editor = page.locator('[data-test="registered-generator"]');
	await expect(editor).toHaveAttribute("data-editor-ready", "true", { timeout: 30000 });
	const prompt = editor.locator("textarea");
	const text = "Paint the lake at sunrise in soft watercolors";
	await prompt.fill(text);
	await page.locator('[data-test="editor-output-settings-trigger"]').click();
	await page
		.locator('[data-test="editor-output-settings-panel"]')
		.getByRole("button", { name: "2K", exact: true })
		.click();
	await page.keyboard.press("Escape");
	const upgrade = editor.locator('[data-test="editor-model-upgrade"]');
	await expect(upgrade).toContainText("11 credits");
	await upgrade.click();
	const offer = page.locator('[data-test="editor-starter"]');
	await expect(offer).toContainText("22 edits at your current settings");
	const choices = page.getByRole("dialog", { name: "Unlock more image models" });
	await expect(choices.getByText("One-time purchase", { exact: true })).toBeVisible();
	await expect(choices.getByRole("button", { name: "Keep editing" })).toBeInViewport({ ratio: 1 });
	await expect(offer).toBeInViewport({ ratio: 1 });
	await expect.poll(() => views).toContain("editor_offer");
	await page.screenshot({ path: test.info().outputPath("starter-editor.png") });
	await offer.click();

	const dialog = page.getByRole("dialog").filter({ has: page.locator('[data-plan-id="starter"]') });
	await expect(dialog.locator('[data-test="checkout-selection"]')).toHaveText("Starter$9.90/month");
	await expect(dialog).toContainText("22 edits at your current settings · 11 credits each");
	await expect(dialog.locator('[data-test="subscription-checkout"]')).toBeInViewport({ ratio: 1 });
	await expect
		.poll(() => clicks)
		.toEqual([expect.objectContaining({ path: "/create", entry: "editor_offer" })]);
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(prompt).toHaveValue(text);
	await expect(page).toHaveURL(/\/create(?:\?|$)/);
	await expect(upgrade).toContainText("11 credits");
	expect(await page.evaluate(() => sessionStorage.getItem("ezpic.editor-upgrade.v1"))).toBeNull();
	expect(views.filter((entry) => entry === "editor_offer")).toHaveLength(1);
	expect(actions).toEqual([]);
	expect(submissions).toEqual([]);
});
