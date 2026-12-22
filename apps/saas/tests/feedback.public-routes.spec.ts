import { expect, test, type Page } from "@playwright/test";

import {
	createAdminCapabilitiesFixture,
	loginAdminCapabilities,
} from "./helpers/admin-capabilities";

async function openFeedback(page: Page) {
	await page.goto("/create");
	const trigger = page
		.locator('[data-test="feedback-reward-entry"]')
		.getByRole("button", { name: /^Feedback rewards/ });
	await trigger.click();
	const dialog = page.getByRole("dialog", { name: /Help improve EzImageAI|Feedback received/ });
	await expect(dialog).toBeVisible();
	return { dialog, trigger };
}

test("mobile feedback keeps text through validation, closing, lost network responses and retry", async ({
	page,
}, testInfo) => {
	test.setTimeout(120_000);
	await page.setViewportSize({ width: 360, height: 732 });
	await page.addInitScript(() => {
		Object.defineProperty(navigator, "clipboard", { value: undefined });
	});
	const calls: string[] = [];
	await page.route("**/api/rpc/support/feedback**", async (route) => {
		calls.push(route.request().postData() ?? "");
		if (calls.length === 1) await route.abort("failed");
		else await route.fulfill({ json: { json: { ticketId: "receipt-1", hasInbox: false } } });
	});
	const { dialog, trigger } = await openFeedback(page);
	const send = dialog.getByRole("button", { name: "Send feedback", exact: true });
	const message = dialog.getByLabel("Your feedback", { exact: true });
	const email = dialog.getByLabel("Email (optional)", { exact: true });
	await expect(send).toBeInViewport({ ratio: 1 });
	await expect(dialog.getByRole("link", { name: "Open email draft" })).toHaveAttribute(
		"href",
		/^mailto:/,
	);
	const address = new URL(
		(await dialog.getByRole("link", { name: "Open email draft" }).getAttribute("href"))!,
	).pathname;
	await dialog.getByRole("button", { name: "Copy address" }).click();
	await expect(dialog.locator("output")).toContainText("Copy is unavailable");
	await expect(dialog.locator("output .feedback-address")).toHaveText(address);
	await send.click();
	await expect(message).toBeFocused();
	await expect(dialog.getByRole("alert")).toBeVisible();
	await message.fill("Please support a wider photo crop.");
	await email.fill("wrong");
	await send.click();
	await expect(email).toBeFocused();
	expect(calls).toHaveLength(0);
	await email.fill("example@example.test");
	await dialog.getByLabel("Topic (optional)").selectOption("result");
	await page.keyboard.press("Escape");
	await trigger.click();
	await expect(message).toHaveValue("Please support a wider photo crop.");
	await expect(email).toHaveValue("example@example.test");
	await expect(dialog.getByLabel("Topic (optional)")).toHaveValue("result");
	await page.screenshot({ path: testInfo.outputPath("mobile.png"), animations: "disabled" });
	await page.setViewportSize({ width: 360, height: 430 });
	await expect(send).toBeInViewport({ ratio: 1 });
	await send.click();
	await expect(dialog.getByRole("alert")).toContainText("confirm delivery");
	await expect(message).toHaveValue("Please support a wider photo crop.");
	await page.setViewportSize({ width: 360, height: 732 });
	await dialog.getByRole("button", { name: "Retry safely" }).click();
	await expect(dialog.getByText("Feedback received")).toBeVisible();
	expect(calls).toHaveLength(2);
	expect(calls[1]).toBe(calls[0]);
	expect(JSON.parse(calls[0]!).json).toMatchObject({
		description: "Please support a wider photo crop.",
		kind: "idea",
		topic: "result",
		accountEmail: "example@example.test",
	});
	await expect(dialog.getByRole("link")).toHaveCount(0);
	await dialog.getByRole("button", { name: "Done" }).click();
	await trigger.click();
	await expect(message).toHaveValue("");
	await expect(email).toHaveValue("");
});

test("direct guest and signed-in feedback reach the correct inbox on isolated PostgreSQL", async ({
	page,
	baseURL,
	browser,
}, testInfo) => {
	test.skip(process.env.E2E_ADMIN_CAPABILITIES !== "true", "Requires isolated admin fixtures.");
	test.setTimeout(220_000);
	const fixture = await createAdminCapabilitiesFixture(baseURL!);
	const adminPage = await browser.newPage({ baseURL });
	try {
		await page.setViewportSize({ width: 390, height: 844 });
		const { dialog } = await openFeedback(page);
		await dialog.getByLabel("Your feedback", { exact: true }).fill("Please improve the crop tool");
		await dialog.getByLabel("Email (optional)", { exact: true }).fill(fixture.customer.email);
		await dialog.getByLabel("Type", { exact: true }).selectOption("bug");
		const receipts: string[] = [];
		await page.route("**/api/rpc/support/feedback**", async (route) => {
			const response = await route.fetch({ timeout: 60_000 });
			expect(response.status()).toBe(200);
			const value = await response.json();
			receipts.push(value.json.ticketId);
			if (receipts.length === 1) await route.abort("failed");
			else await route.fulfill({ response });
		});
		await dialog.getByRole("button", { name: "Send feedback" }).click();
		await dialog.getByRole("button", { name: "Retry safely" }).click();
		await expect(dialog.getByText("Feedback received")).toBeVisible();
		expect(receipts).toHaveLength(2);
		expect(receipts[0]).toBeTruthy();
		expect(receipts[1]).toBe(receipts[0]);
		await expect(dialog.getByRole("link")).toHaveCount(0);
		await page.screenshot({ path: testInfo.outputPath("received.png"), animations: "disabled" });
		await loginAdminCapabilities(page, fixture.customer, "/settings/support");
		await expect(page.getByText("[Feedback] Bug report")).toHaveCount(0);
		await page.setViewportSize({ width: 1280, height: 900 });
		await openFeedback(page);
		await dialog.getByLabel("Your feedback", { exact: true }).fill("Personal suggestion");
		await page.screenshot({ path: testInfo.outputPath("desktop.png"), animations: "disabled" });
		await dialog.getByRole("button", { name: "Send feedback" }).click();
		await dialog.getByRole("link", { name: "View support inbox" }).click();
		await expect(page.getByRole("button", { name: /\[Feedback\] Suggestion/ })).toHaveAttribute(
			"aria-pressed",
			"true",
		);
		await expect(page.getByText("Personal suggestion", { exact: true })).toBeInViewport();
		await expect(page.getByText("[Feedback] Bug report")).toHaveCount(0);
		await loginAdminCapabilities(adminPage, fixture.admin, "/admin/analytics");
		await adminPage.goto("/admin/support?ticketId=" + encodeURIComponent(receipts[0]!));
		await expect(
			adminPage.getByText("Please improve the crop tool", { exact: true }),
		).toBeVisible();
		await expect(adminPage.getByText(/Unverified contact email/)).toContainText(
			fixture.customer.email,
		);
		await expect(adminPage.getByRole("button", { name: "Send reply" })).toHaveCount(0);
	} finally {
		await adminPage.close();
		await page.context().clearCookies();
		await fixture.cleanup();
	}
});
