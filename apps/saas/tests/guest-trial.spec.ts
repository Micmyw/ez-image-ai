import { expect, test, type Page, type TestInfo } from "@playwright/test";
import pg from "pg";

import { isLocalMediaE2E } from "../../../tooling/e2e/src/guard";

const saasUrl = process.env.NEXT_PUBLIC_SAAS_URL ?? "http://localhost:3000";
const testDatabaseUrl = requiredEnvironment("TEST_DATABASE_URL");
const runId = requiredEnvironment("E2E_RUN_ID");
const pool = new pg.Pool({ connectionString: testDatabaseUrl });
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
	"base64",
);

for (const [locale, phrase] of [
	["en", "you have enough credits for the selected option"],
	[
		"de",
		"Hast du noch gültige Credits aus einem Kauf, kannst du Premium-Bildmodelle und höhere Auflösungen auch ohne Abo nutzen. Dein verfügbares Gesamtguthaben muss für die gewählte Option ausreichen.",
	],
	["es", "sin suscripción, si tienes saldo suficiente para la opción elegida"],
	["fr", "sans abonnement, si ton solde couvre l’option choisie"],
] as const) {
	test(`purchased-credit access is visible on desktop and mobile (${locale})`, async ({ page }) => {
		test.setTimeout(60_000);
		for (const [path, faq] of [
			["/", "#faq"],
			["/pricing", '[aria-labelledby="pricing-faq-title"]'],
			["/image-to-image", '[aria-labelledby="image-to-image-faq"]'],
		] as const) {
			await page.setViewportSize({ width: 1440, height: 900 });
			await page.goto(`${path}?lang=${locale}`, { waitUntil: "domcontentloaded" });
			const answer = page.locator(faq).locator("details").filter({ hasText: phrase });
			await expect(answer).toHaveCount(1);
			await answer.locator("summary").click();
			await expect(answer.getByText(phrase, { exact: false })).toBeVisible();

			await page.setViewportSize({ width: 390, height: 844 });
			await answer.locator("summary").click();
			await expect(answer).not.toHaveAttribute("open");
			await answer.locator("summary").click();
			await expect(answer.getByText(phrase, { exact: false })).toBeVisible();
		}
	});
}

test("anonymous GPT Image 2 1K lifetime trial is private, accessible, responsive, and temporary", async ({
	page,
}, testInfo) => {
	test.setTimeout(180_000);
	const prompt = `[e2e:delayed-success] [run:${runId}] guest browser certification ${testInfo.retry}`;
	// A retry has a new browser identity and must not inherit the failed attempt's IP budget.
	const clientIp = `127.0.0.${testInfo.retry + 1}`;
	const submissions = await enterGuestWorkspace(page, prompt, clientIp);
	const workspace = page.locator('[data-test="landing-guest-trial"]');
	const alert = page.getByRole("alert").filter({ hasText: /we could not submit this edit/i });
	await expect(alert).toBeVisible();
	await expect(alert.locator("xpath=..")).toBeFocused();

	await assertGuestLayouts(page, [1440, 800, 320]);
	await captureReviewScreenshots(page, testInfo);
	await assertGuestAccessibility(page);
	await assertGuestOriginality(page);

	const promptInput = page.getByLabel(/edit instruction|image prompt/i);
	await expect(promptInput).toHaveValue(prompt);
	await expect(promptInput).toBeDisabled();

	// A failed network response permits only an explicit retry of the same frozen request.
	await page.getByRole("button", { name: /start my image edit/i }).click();
	const viewStatus = page.getByRole("button", { name: /view status/i });
	await expect(viewStatus).toBeVisible({ timeout: 30_000 });
	expect(submissions).toHaveLength(2);
	expect(submissions[1]?.idempotencyKey).toBe(submissions[0]?.idempotencyKey);
	expect(submissions[1]).toMatchObject({
		prompt,
		claimDraft: expect.any(Object),
		sourceAssetId: submissions[0]?.sourceAssetId,
		productKey: "image-gpt-image-2",
		skuKey: "gpt-image-2-1k",
		background: "transparent",
	});
	await assertGuestReducedMotion(page);
	await viewStatus.click();
	await expect(page.locator("#guest-status-region")).toBeFocused();

	const resultRegion = page.locator("#guest-result-region");
	await expect(resultRegion.getByRole("img")).toBeVisible({ timeout: 60_000 });
	await expect(resultRegion).not.toBeFocused();
	await expect(page.getByRole("button", { name: /view result/i })).toHaveCount(0);
	await expect(resultRegion).toContainText(/available until|expires/i);
	const resultUrl = await resultRegion.getByRole("img").getAttribute("src");
	expect(resultUrl).toMatch(/^https?:\/\//);
	expect(resultUrl).toMatch(/X-Amz-|Signature=/i);

	const download = page.waitForEvent("download");
	await resultRegion.getByRole("button", { name: /download image/i }).click();
	expect((await download).suggestedFilename()).toBeTruthy();
	await expect(workspace.getByRole("button", { name: /sign in/i })).toBeVisible();
	await expect(workspace.getByRole("button", { name: /create account/i })).toBeVisible();
	await expect(workspace.getByRole("link", { name: /history|assets|edits/i })).toHaveCount(0);
	await expect(workspace.getByText(/edit again/i)).toHaveCount(0);
	await expect(page.locator("#guest-edit-prompt")).toHaveCount(0);
	await expect(
		workspace.locator("details").filter({ hasText: /Trial & account details/ }),
	).not.toHaveAttribute("open");
	await assertGuestLayouts(page, [1440, 800, 320]);
	await captureReviewScreenshots(page, testInfo);
	await expect
		.poll(
			async () => {
				const result = await pool.query(
					'SELECT status FROM generation_job WHERE "inputSnapshot"->>\'prompt\'=$1 ORDER BY "createdAt" DESC LIMIT 1',
					[prompt],
				);
				return result.rows[0]?.status;
			},
			{ timeout: 30_000 },
		)
		.toBe("SUCCEEDED");
	const jobs = await pool.query(
		"SELECT count(*)::int AS count FROM generation_job WHERE \"inputSnapshot\"->>'prompt'=$1",
		[prompt],
	);
	expect(jobs.rows[0]?.count).toBe(1);
	await page.reload();
	await expect(resultRegion.getByRole("img")).toBeVisible();
	expect(submissions).toHaveLength(2);
	await expect(page.locator("#guest-edit-prompt")).toHaveCount(0);
	await expect(page.getByRole("link", { name: "Edit another image", exact: true })).toHaveCount(0);
	await expect(page.getByRole("heading", { name: "Keep creating", exact: true })).toBeVisible();

	const expiredTrial = await pool.query(
		`UPDATE guest_media_trial SET "projectedDispatchAt"="createdAt" + interval '1 millisecond', "estimateExpiresAt"="createdAt" + interval '2 milliseconds', "expiresAt"="createdAt" + interval '3 milliseconds' WHERE COALESCE("currentJobId", "consumedJobId")=(SELECT id FROM generation_job WHERE "inputSnapshot"->>'prompt'=$1 ORDER BY "createdAt" DESC LIMIT 1)`,
		[prompt],
	);
	expect(expiredTrial.rowCount).toBe(1);
	await page.reload();
	await expect(page.getByText(/expired/i).first()).toBeVisible({ timeout: 30_000 });
});

async function enterGuestWorkspace(page: Page, prompt: string, clientIp: string) {
	page.on("requestfailed", (request) => {
		const url = new URL(request.url());
		console.info("Guest request failed", {
			method: request.method(),
			path: `${url.origin}${url.pathname}`,
			error: request.failure()?.errorText,
		});
	});
	if (isLocalMediaE2E() && process.env.MEDIA_TRUSTED_PROXY_PROVIDER === "cloudflare") {
		// The local dev server has no edge proxy to supply the trusted client IP.
		await page.route(`${new URL(saasUrl).origin}/**`, (route) =>
			route.continue({
				headers: { ...route.request().headers(), "cf-connecting-ip": clientIp },
			}),
		);
	}
	await page.context().addCookies([
		{ name: "consent", value: "true", url: saasUrl },
		{ name: "consent_version", value: "2", url: saasUrl },
	]);
	await page.goto("/?mode=image");
	await page.getByLabel(/image prompt|edit instruction/i).fill(prompt);
	const chooserPromise = page.waitForEvent("filechooser");
	await page
		.locator('[data-test="landing-generator"]')
		.getByRole("button", { name: /add a reference image/i })
		.click();
	await (
		await chooserPromise
	).setFiles({ name: "guest-source.png", mimeType: "image/png", buffer: png });
	const settingsTrigger = page.locator('[data-test="landing-output-settings-trigger"]');
	await settingsTrigger.click();
	const panel = page.locator('[data-test="landing-output-settings-panel"]');
	await panel.getByRole("button", { name: "Transparent", exact: true }).click();
	await page.keyboard.press("Escape");
	await expect(panel).toBeHidden();
	const trialAction = page.locator('[data-test="landing-generate"]');
	await expect(trialAction).toHaveAccessibleName(/try free/i, { timeout: 30_000 });
	const submissions: Array<{
		idempotencyKey: string;
		sourceAssetId: string;
		prompt: string;
		productKey: string;
		skuKey: string;
	}> = [];
	const submitUrl = new URL("/draft/continue/rpc/media/submitGuestGeneration", saasUrl).href;
	await page.route(submitUrl, async (route) => {
		submissions.push(route.request().postDataJSON().json);
		if (submissions.length === 1) return route.abort("failed");
		return route.fallback();
	});
	await trialAction.click();
	await expect(page.locator('[data-test="landing-guest-trial"]')).toBeVisible({ timeout: 30_000 });
	expect(new URL(page.url()).pathname).toBe("/");
	await expect(page.getByRole("button", { name: /start my image edit/i })).toBeVisible();
	return submissions;
}

async function assertGuestLayouts(page: Page, widths: number[]): Promise<void> {
	for (const width of widths) {
		await page.setViewportSize({ width, height: 900 });
		const geometry = await page.evaluate(() => ({
			viewport: document.documentElement.clientWidth,
			pageWidth: document.documentElement.scrollWidth,
			result: document.getElementById("guest-result-region")?.getBoundingClientRect().toJSON(),
		}));
		expect(geometry.pageWidth, `${width}px page overflow`).toBeLessThanOrEqual(
			geometry.viewport + 1,
		);
		expect(geometry.result?.left ?? -1).toBeGreaterThanOrEqual(0);
		expect(geometry.result?.right ?? width + 1).toBeLessThanOrEqual(width + 1);
	}
	await assertFourHundredPercentReflow(page);
}

async function assertFourHundredPercentReflow(page: Page): Promise<void> {
	const session = await page.context().newCDPSession(page);
	try {
		await session.send("Emulation.setDeviceMetricsOverride", {
			width: 320,
			height: 800,
			deviceScaleFactor: 4,
			mobile: false,
		});
		const geometry = await page.evaluate(() => ({
			devicePixelRatio: window.devicePixelRatio,
			viewport: document.documentElement.clientWidth,
			pageWidth: document.documentElement.scrollWidth,
		}));
		expect(geometry.devicePixelRatio, "400% device scale").toBe(4);
		expect(geometry.viewport, "400% CSS viewport").toBe(320);
		expect(geometry.pageWidth, "400% page overflow").toBeLessThanOrEqual(geometry.viewport + 1);
		for (const target of [
			page.getByLabel(/edit instruction|image prompt/i),
			page.getByRole("button", { name: /more image models/i }),
			page.getByRole("button", { name: /start my image edit/i }),
			page.locator("#guest-result-region"),
		]) {
			if (!(await target.count())) continue;
			await target.scrollIntoViewIfNeeded();
			await expect(target).toBeVisible();
			const box = await target.boundingBox();
			expect(box?.x ?? -1, "400% target left clipping").toBeGreaterThanOrEqual(0);
			expect((box?.x ?? 321) + (box?.width ?? 0), "400% target right clipping").toBeLessThanOrEqual(
				321,
			);
		}
	} finally {
		await session.send("Emulation.clearDeviceMetricsOverride");
	}
}

async function assertGuestAccessibility(page: Page): Promise<void> {
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(page.getByLabel(/edit instruction|image prompt/i)).toBeVisible();
	await expect(page.locator("#guest-status-region")).toHaveAttribute("aria-live", "polite");
	const primary = page.getByRole("button", { name: /start my image edit/i });
	const primaryBox = await primary.boundingBox();
	expect(primaryBox?.height ?? 0).toBeGreaterThanOrEqual(48);
	for (const control of await page
		.locator('[data-test="landing-guest-trial"]')
		.locator("button:visible, input:visible, textarea:visible, select:visible, a[href]:visible")
		.all()) {
		const box = await control.boundingBox();
		if (!box) continue;
		const inlineTextLink = await control.evaluate(
			(element) =>
				element.tagName === "A" &&
				getComputedStyle(element).display === "inline" &&
				Boolean(element.closest("p, li")),
		);
		if (inlineTextLink) continue;
		const name = (await control.getAttribute("aria-label")) ?? (await control.innerText());
		expect(box.width, `${name}: interactive target width`).toBeGreaterThanOrEqual(44);
		expect(box.height, `${name}: interactive target height`).toBeGreaterThanOrEqual(44);
	}
	const selectedStandard = page.locator('[data-test="guest-product-selection"]');
	await expect(selectedStandard).toHaveAttribute("aria-current", "true");
	await expect(selectedStandard.locator("svg")).toBeVisible();
	await expect(page.getByLabel(/edit instruction|image prompt/i)).toBeDisabled();
	await expect(page.getByRole("combobox", { name: "Free trial model" })).toBeDisabled();
	await page.getByRole("button", { name: /more image models/i }).focus();
	await page.keyboard.press("Tab");
	await expect(primary).toBeFocused();
	await expect(page.getByRole("combobox", { name: "Free trial model" })).toHaveValue(
		"image-gpt-image-2",
	);
}

async function assertGuestReducedMotion(page: Page): Promise<void> {
	const target = page.locator("#guest-result-region .motion-safe\\:animate-pulse");
	await expect(target).toHaveCount(1);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await expect
		.poll(() => target.evaluate((element) => getComputedStyle(element).animationName))
		.toBe("none");
	await page.emulateMedia({ reducedMotion: "no-preference" });
	await expect
		.poll(() => target.evaluate((element) => getComputedStyle(element).animationName))
		.not.toBe("none");
}

async function assertGuestOriginality(page: Page): Promise<void> {
	const publicText = await page.locator("body").innerText();
	expect(publicText).not.toMatch(
		/raphael|providerModelId|providerCostMicros|providerTaskId|KIE_API_KEY|OPENROUTER_API_KEY|api\.kie\.ai|openrouter(?:\.ai)?|gpt-image-2-image-to-image|seedream\/5-pro-image-to-image/i,
	);
	await expect(
		page.locator('[data-test="landing-guest-trial"]').getByText(/history|edit again/i),
	).toHaveCount(0);
}

async function captureReviewScreenshots(page: Page, testInfo: TestInfo): Promise<void> {
	for (const width of [1440, 390]) {
		await page.setViewportSize({ width, height: width === 1440 ? 1000 : 844 });
		const path = testInfo.outputPath(`guest-originality-${width}.png`);
		await page.locator('[data-test="landing-guest-trial"]').screenshot({ path });
		await testInfo.attach(`guest-originality-${width}`, { path, contentType: "image/png" });
	}
}

function requiredEnvironment(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is required for guest browser evidence`);
	return value;
}

test.afterAll(async () => pool.end());
