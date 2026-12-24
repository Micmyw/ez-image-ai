import { expect, test as base, type Page } from "@playwright/test";
import { IMAGE_SKU_KEYS } from "@repo/config/client";

import {
	mockCheckoutDiagnostic,
	type CheckoutDiagnosticReceipt,
} from "./helpers/checkout-diagnostics";

type CheckoutStatus = "PENDING" | "COMPLETED" | "REVIEW" | "EXPIRED" | "CANCELED";
type PaymentMock = {
	offer: { offerVersion: string; currency: "USD"; amount: string; units: 3 | 5 };
	available: number;
	reserved: number;
	status: CheckoutStatus;
	balanceReads: number;
	stateReads: number;
	checkouts: number;
	captures: number;
	diagnostics: CheckoutDiagnosticReceipt[];
	submissions: Array<{ fundingSource?: string }>;
	blockedMutations: string[];
	blockedExternalPayments: string[];
};

// Use the existing deterministic local funded account. Only authentication,
// catalog and credit reads reach the local app; checkout and generation writes
// below are fixtures. No provider checkout, capture or media job is created.
const test = base.extend<{ paymentMock: PaymentMock }>({
	paymentMock: async ({ context, baseURL }, use, testInfo) => {
		const origin = new URL(baseURL ?? "http://unsafe.invalid");
		if (
			origin.protocol !== "http:" ||
			!["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)
		)
			throw new Error("IMAGE_PASS_BROWSER_TEST_REQUIRES_LOOPBACK_HTTP");
		const mock: PaymentMock = {
			offer: { offerVersion: "2026-12-22.1", currency: "USD", amount: "2.99", units: 5 },
			available: 0,
			reserved: 0,
			status: "PENDING",
			balanceReads: 0,
			stateReads: 0,
			checkouts: 0,
			captures: 0,
			diagnostics: [],
			submissions: [],
			blockedMutations: [],
			blockedExternalPayments: [],
		};
		await context.route("**/*", async (route) => {
			const request = route.request();
			const url = new URL(request.url());
			if (url.origin !== origin.origin) {
				if (/paypal|stripe|waffo|kie|openrouter|replicate|wavespeed/i.test(url.hostname))
					mock.blockedExternalPayments.push(url.hostname);
				await route.abort("blockedbyclient");
				return;
			}
			const path = url.pathname;
			if (path === "/api/payments/checkout-diagnostics") {
				await mockCheckoutDiagnostic(route, "mock", mock.diagnostics);
				return;
			}
			if (path === "/__e2e__/paypal/mock") {
				await route.fulfill({
					contentType: "text/html",
					body: "<!doctype html><html lang='en'><title>Mock PayPal</title><h1>Mock PayPal checkout</h1><p>No payment is created.</p></html>",
				});
				return;
			}
			if (path === "/api/rpc/payments/getImagePassOffer") {
				await route.fulfill({ json: { json: { available: true } } });
				return;
			}
			if (
				path === "/api/rpc/media/getCreditAccount" ||
				path === "/api/rpc/media/getImagePassBalance"
			) {
				mock.balanceReads++;
				const imagePass = {
					available: mock.available,
					reserved: mock.reserved,
					consumed: 0,
					revoked: 0,
					availableSkuKeys: mock.available > 0 ? IMAGE_SKU_KEYS : [],
					subscriptionFreeSkuKeys: mock.available > 0 ? IMAGE_SKU_KEYS : [],
				};
				if (path.endsWith("/getCreditAccount")) {
					const response = await route.fetch({ maxRedirects: 0 });
					expect(response.ok()).toBe(true);
					const snapshot = await response.json();
					snapshot.json.imagePass = imagePass;
					await route.fulfill({ response, json: snapshot });
				} else await route.fulfill({ json: { json: imagePass } });
				return;
			}
			if (path === "/api/rpc/payments/getImagePassCheckoutState") {
				mock.stateReads++;
				await route.fulfill({
					json: {
						json: {
							status: mock.status,
							offer: mock.offer,
						},
					},
				});
				return;
			}
			if (path === "/api/rpc/payments/createImagePassCheckout") {
				mock.checkouts++;
				await route.fulfill({
					json: {
						json: { intentId: "mock", checkoutLink: `${origin.origin}/__e2e__/paypal/mock` },
					},
				});
				return;
			}
			if (path === "/api/rpc/payments/capturePayPalImagePassCheckout") {
				mock.captures++;
				await route.fulfill({ status: 409, json: rpcError("CAPTURE_FORBIDDEN_IN_CANCEL_TEST") });
				return;
			}
			if (path === "/api/rpc/media/submitGeneration") {
				const input = request.postDataJSON().json as { fundingSource?: string };
				mock.submissions.push({ fundingSource: input.fundingSource });
				// Model an entitlement consumed elsewhere between selection and submit.
				mock.available = 0;
				await route.fulfill({ status: 409, json: rpcError("IMAGE_PASS_INSUFFICIENT") });
				return;
			}
			// This RPC is a read-only catalog check despite its name lacking a get/list prefix.
			if (path === "/api/rpc/videoV1/availability") {
				await route.continue();
				return;
			}
			if (
				/^\/api\/rpc\/(?:payments|media|videoV1)\/(?!get|list)/.test(path) ||
				(request.method() !== "GET" && /^\/api\/(?:payments|media|video)(?:\/|$)/.test(path))
			) {
				mock.blockedMutations.push(path);
				await route.abort("blockedbyclient");
				return;
			}
			await route.continue();
		});
		await use(mock);
		// A restored editor can still be reading the balance at teardown. Drain the
		// active interceptors before Playwright disposes their API responses.
		await context.unrouteAll({ behavior: "wait" });
		await testInfo.attach("payment-route-audit", {
			body: JSON.stringify(mock, null, 2),
			contentType: "application/json",
		});
		expect(mock.captures, "cancel and browser Back must never capture").toBe(0);
		expect(mock.blockedMutations, "unexpected payment/media writes were blocked").toEqual([]);
		expect(mock.blockedExternalPayments, "external paid endpoints were blocked").toEqual([]);
	},
});

test.use({ serviceWorkers: "block" });

for (const viewport of [
	{ name: "desktop", width: 1280, height: 900 },
	{ name: "mobile", width: 390, height: 844 },
]) {
	test.describe(`image-pass cancellation and funding (${viewport.name})`, () => {
		test.use({ viewport: { width: viewport.width, height: viewport.height } });
		test.describe.configure({ timeout: 120_000 });
		test("shows the translated offer before asking a visitor to sign in", async ({
			page,
			context,
			paymentMock,
		}, testInfo) => {
			await context.clearCookies();
			await page.goto("/image-pass");
			await expect(page).toHaveURL(/\/image-pass$/);
			await expect(page.getByRole("heading", { name: "5 successful images" })).toBeVisible();
			await expect(page.getByRole("link", { name: "Create an account or sign in" })).toBeVisible();
			await expect(page).toHaveTitle(/5 images for USD 2.99/);
			await expect(page.locator("main")).toContainText("No subscription required");
			await expect(page.getByTestId("image-pass-sign-in")).toBeInViewport({ ratio: 1 });
			await expect(page.getByTestId("image-pass-size-rule")).toBeHidden();
			await page.screenshot({ path: testInfo.outputPath("image-pass-offer.png") });
			await page.locator("main summary").click();
			await expect(page.getByTestId("image-pass-size-rule")).toBeVisible();
			await expect(page.getByTestId("image-pass-size-rule")).toContainText("4K");
			await expect(page.getByTestId("image-pass-size-rule")).toContainText(
				"New and previously purchased USD 2.99 packs cover GPT Image 2.6 Flare and Sunburst",
			);
			await expect(page.getByTestId("image-pass-size-rule")).toContainText(
				"Each successful result uses one pass, regardless of GIF frame count",
			);
			await expect(page.getByTestId("image-pass-size-rule")).toContainText(
				"static SVG and animated GIF",
			);
			await expect(page.locator("main")).not.toContainText("USD 1");
			await expect(page.locator("main")).not.toContainText("credits separately");
			await expect(page.locator("main")).toContainText("USD 2.99");
			await expect(page.locator("main")).toContainText("No subscription is required");
			await expect(page.locator("main")).not.toContainText("imagePass.");
			expect(paymentMock.checkouts).toBe(0);
			expect(paymentMock.captures).toBe(0);
		});

		test("hides empty funding choices, preserves the banner and fits available or reserved passes", async ({
			page,
			paymentMock,
		}, testInfo) => {
			await openCreator(page);
			const selector = page.locator('[data-test="image-funding-selector"]');
			const banner = page.locator('[data-test="image-pass-banner"]');
			await expect(selector).toHaveCount(0);
			await expect(banner).toBeVisible();
			// The initial account and zero balance are already in the document.
			expect(paymentMock.balanceReads).toBe(0);
			await expect(banner.locator('a[href="/image-pass"]')).toBeVisible();
			await expectNoHorizontalOverflow(page);
			await page.screenshot({ path: testInfo.outputPath("empty-funding.png") });

			paymentMock.reserved = 1;
			await expireAccountSnapshot(page);
			await page.reload();
			await expect(selector).toBeVisible();
			expect(paymentMock.balanceReads).toBeGreaterThan(0);
			await expect(selector).toContainText("1 in progress");
			await expect(selector.locator('input[value="CREDITS"]')).toBeChecked();
			await expect(selector.locator('input[value="IMAGE_PASS"]')).toBeDisabled();
			await expectNoHorizontalOverflow(page);

			paymentMock.available = 2;
			paymentMock.reserved = 1;
			await page.reload();
			await expect(selector).toContainText("2 available");
			await expect(selector).toContainText("1 in progress");
			await expect(selector.locator('input[value="CREDITS"]')).toBeChecked();
			await expect(selector.locator('input[value="IMAGE_PASS"]')).toBeEnabled();
			await expectNoHorizontalOverflow(page);
			await selector.screenshot({ path: testInfo.outputPath("compact-funding.png") });
			await selector.locator('input[value="IMAGE_PASS"]').check();
			await expect(page.locator('[data-test="generation-submit"]')).toContainText("1 image pass");
			await page.locator('[data-test="registered-generator"]').screenshot({
				path: testInfo.outputPath("paid-pass-selected.png"),
			});
			expect(paymentMock.checkouts).toBe(0);
			expect(paymentMock.submissions).toEqual([]);
		});

		test("keeps an exhausted image-pass selection and never submits a credit fallback", async ({
			page,
			paymentMock,
		}) => {
			paymentMock.available = 1;
			await expireAccountSnapshot(page);
			await openCreator(page, "/create?model=image-nano-banana-2-lite");
			const form = page.locator('[data-test="registered-generator"]');
			const pass = form.locator('input[name="image-funding"][value="IMAGE_PASS"]');
			await expect(pass).toBeEnabled();
			await pass.check();
			await form
				.getByRole("textbox", { name: /edit instruction|image prompt/i })
				.fill("A ceramic vase in soft daylight");
			const submit = form.locator('[data-test="generation-submit"]');
			await expect(submit).toBeEnabled();
			await submit.click();
			await expect.poll(() => paymentMock.submissions.length).toBe(1);
			await expect(pass).toBeChecked();
			await expect(pass).toBeDisabled();
			await expect(submit).toBeDisabled();
			await expect(form.locator('input[value="CREDITS"]')).not.toBeChecked();
			await expect(form).toContainText("Choose credits to continue");
			// Also exercise the submit handler directly, beyond the disabled button.
			await form.evaluate((element) => (element as HTMLFormElement).requestSubmit());
			expect(paymentMock.submissions).toEqual([{ fundingSource: "IMAGE_PASS" }]);
			await expectNoHorizontalOverflow(page);
		});

		test("uses server checkout state after cancel, refresh and repeated return without capture", async ({
			page,
			paymentMock,
		}, testInfo) => {
			const canceledPath = "/image-pass?canceled=1&intentId=mock";
			await page.goto(canceledPath);
			const status = page.getByTestId("image-pass-checkout-status");
			await expect(status).toHaveAttribute("data-status", "PENDING");
			await expect(status).toContainText("5 successful images · USD 2.99");
			await expect
				.poll(() => paymentMock.diagnostics)
				.toContainEqual({ intentId: "mock", event: "return_canceled" });
			await expect(status).not.toContainText("Payment confirmed");
			await page.goto(`${canceledPath}&status=COMPLETED`);
			await expect(status).toHaveAttribute("data-status", "PENDING");
			await expect(status).not.toContainText("Payment confirmed");
			await expectNoHorizontalOverflow(page);

			paymentMock.status = "COMPLETED";
			await page.getByTestId("image-pass-check-status").click();
			await expect(status).toHaveAttribute("data-status", "COMPLETED");
			await expect(status).toContainText("Payment confirmed");
			await page.reload();
			await expect(status).toHaveAttribute("data-status", "COMPLETED");
			await page.goto(`${canceledPath}&token=untrusted-cancel-token`);
			await expect(status).toHaveAttribute("data-status", "COMPLETED");

			paymentMock.status = "REVIEW";
			await page.reload();
			await expect(status).toHaveAttribute("data-status", "REVIEW");
			await expect(status).not.toContainText("Payment confirmed");
			paymentMock.status = "CANCELED";
			await page.reload();
			await expect(status).toHaveAttribute("data-status", "CANCELED");
			await expect(status).not.toContainText("Payment confirmed");
			await expectNoHorizontalOverflow(page);
			await status.screenshot({ path: testInfo.outputPath("canceled-checkout-state.png") });
			expect(paymentMock.stateReads).toBeGreaterThanOrEqual(6);
			expect(paymentMock.checkouts).toBe(0);
			expect(paymentMock.submissions).toEqual([]);
		});

		test("keeps legacy returns read-only and gives cancellation priority over approval flags", async ({
			page,
			paymentMock,
		}) => {
			paymentMock.offer = {
				offerVersion: "2026-11-04.1",
				currency: "USD",
				amount: "1.00",
				units: 3,
			};
			const legacyPath = "/image-pass-checkout-return?intentId=mock&token=mock";
			await page.goto(legacyPath);
			const status = page.getByTestId("image-pass-checkout-status");
			const confirm = page.getByTestId("image-pass-confirm-payment");
			await expect(status).toHaveAttribute("data-status", "PENDING");
			await expect(confirm).toBeVisible();
			await expect(confirm).toHaveText("Confirm USD 1.00 payment");
			await expect(status).toContainText("3 successful images · USD 1.00");
			await expect
				.poll(() => paymentMock.diagnostics)
				.toContainEqual({ intentId: "mock", event: "return_unmarked" });
			await expect(status).not.toContainText("Payment confirmed");
			await page.reload();
			await expect(confirm).toBeVisible();
			await page.goto(legacyPath);
			await expect(confirm).toBeVisible();
			await page.goto(`${legacyPath}&canceled=1&approved=1`);
			await expect(page).toHaveURL(/\/image-pass\?canceled=1&intentId=mock$/);
			await expect(status).toHaveAttribute("data-status", "PENDING");
			await expect(status).toContainText("3 successful images · USD 1.00");
			await expect(status).not.toContainText("5 successful images");
			await expect(page).not.toHaveTitle(/5 images for USD 2.99/);
			await expect(page.locator("main")).toContainText("New one-time purchase");
			await expect(confirm).toHaveCount(0);
			await expectNoHorizontalOverflow(page);
			expect(paymentMock.checkouts).toBe(0);
			expect(paymentMock.submissions).toEqual([]);
		});

		for (const editorPath of ["/", "/create", "/create?example=mediterranean"]) {
			test(`restores pending purchase and the ${editorPath} draft after browser Back`, async ({
				page,
				paymentMock,
			}, testInfo) => {
				const draft = `Image-pass browser Back draft (${viewport.name}, ${editorPath})`;
				paymentMock.available = 2;
				await expireAccountSnapshot(page);
				await openCreator(page, editorPath);
				const pass = page.locator('[data-test="registered-generator"] input[value="IMAGE_PASS"]');
				await expect(pass).toBeEnabled();
				await pass.check();
				await page.getByRole("textbox", { name: /edit instruction|image prompt/i }).fill(draft);
				await page.locator("[data-image-pass-slot]").scrollIntoViewIfNeeded();
				await page.locator('[data-test="image-pass-banner"] a[href="/image-pass"]').click();
				const buy = page.getByTestId("image-pass-buy");
				await expect(buy).toBeEnabled();
				await expect(buy).toBeInViewport({ ratio: 1 });
				await buy.click();
				await expect(page).toHaveURL(/\/__e2e__\/paypal\/mock$/);
				await expect(page.getByRole("heading", { name: "Mock PayPal checkout" })).toBeVisible();
				expect(paymentMock.checkouts).toBe(1);
				await expect
					.poll(() => paymentMock.diagnostics)
					.toEqual(
						expect.arrayContaining([
							{ intentId: "mock", event: "link_received" },
							{ intentId: "mock", event: "redirect_requested" },
						]),
					);

				await page.goBack();
				await expect(page).toHaveURL(/\/image-pass$/);
				const status = page.getByTestId("image-pass-checkout-status");
				await expect(status).toHaveAttribute("data-status", "PENDING");
				await expect(status).not.toContainText("Payment confirmed");
				await expect(buy).toBeEnabled();
				await expect(buy).not.toContainText("Opening PayPal");
				await expectNoHorizontalOverflow(page);
				await status.screenshot({ path: testInfo.outputPath("browser-back-pending.png") });
				await page.route("**/api/analytics/policy", (route) =>
					route.fulfill({ json: { requiresOptIn: true, privacySignal: false } }),
				);
				await page.reload();
				await expect(status).toHaveAttribute("data-status", "PENDING");
				await expect(
					page
						.getByRole("region", { name: "We value your privacy" })
						.getByRole("button", { name: "Accept all", exact: true }),
				).toBeVisible();
				await page.getByRole("link", { name: "Return to editor", exact: true }).click();
				const expectedEditorUrl = new URL(editorPath, page.url());
				await expect.poll(() => new URL(page.url()).pathname).toBe(expectedEditorUrl.pathname);
				await expect
					.poll(() => new URL(page.url()).searchParams.get("example"))
					.toBe(expectedEditorUrl.searchParams.get("example"));
				await expect.poll(() => new URL(page.url()).searchParams.has("resume")).toBe(false);
				await expect(
					page.getByRole("textbox", { name: /edit instruction|image prompt/i }),
				).toHaveValue(draft);
				await expect(
					page.locator('[data-test="registered-generator"] input[value="IMAGE_PASS"]'),
				).toBeChecked();
				expect(paymentMock.checkouts).toBe(1);
				expect(paymentMock.submissions).toEqual([]);
			});
		}
	});
}

// Simulate returning to a stale editor after the pass balance changed elsewhere.
// Only the browser clock advances. No payment, grant or server clock is modified.
async function expireAccountSnapshot(page: Page) {
	await page.clock.setFixedTime(Date.now() + 120_000);
}

async function openCreator(page: Page, path = "/create") {
	if (path === "/") {
		// The preview can open while Playwright is waiting to interact with the editor or after returning.
		const preview = page.locator('[data-test="homepage-showcase"]');
		await page.addLocatorHandler(preview, async (dialog) => {
			await dialog.getByRole("button", { name: "Close previews", exact: true }).click();
		});
	}
	await page.goto(path);
	await expect(page.locator('[data-test="registered-generator"]')).toBeVisible({ timeout: 60_000 });
	if (path === "/") {
		const heading = page.locator("#image-editor h1");
		await expect(heading).toHaveText("Free AI Image Editor With a Prompt");
		await expect(heading.locator(".photo-free")).toBeVisible();
		await expect(page.locator("#image-editor h1 + p")).toHaveText(
			"Pick a style and add your photo. One free edit for eligible guests.",
		);
	}
	await expect(page.getByRole("button", { name: /^Model: / })).toBeEnabled({ timeout: 60_000 });
	await expect(page.locator('[data-test="generation-submit"]')).toContainText("credits", {
		timeout: 60_000,
	});
}

async function expectNoHorizontalOverflow(page: Page) {
	expect(
		await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
		"the page must fit its viewport",
	).toBe(true);
}

function rpcError(message: string) {
	return { json: { defined: false, code: "CONFLICT", status: 409, message } };
}
