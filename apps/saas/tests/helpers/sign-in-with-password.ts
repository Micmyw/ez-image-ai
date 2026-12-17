import { expect, type Page, type Request } from "@playwright/test";

import { submitPasswordSignIn } from "./password-sign-in";

/** Exercise the signed-out form and verify that only sign-in needs a session read. */
export async function signInWithPassword(
	page: Page,
	email: string,
	password: string,
	redirectTo?: string,
	expectedPath = redirectTo ?? "/create",
) {
	let sessionReads = 0;
	const observe = (request: Request) => {
		if (request.method() === "GET" && new URL(request.url()).pathname === "/api/auth/get-session")
			sessionReads++;
	};
	page.on("request", observe);
	try {
		await page.goto(redirectTo ? `/login?redirectTo=${encodeURIComponent(redirectTo)}` : "/login");
		await expect(page.getByRole("button", { name: "Send magic link" })).toBeEnabled({
			timeout: 120_000,
		});
		await page.getByRole("tab", { name: "Password", exact: true }).click();
		await page.getByLabel(/email/i).fill(email);
		await page.locator('input[autocomplete="current-password"]').fill(password);
		expect(sessionReads).toBe(0);
		await submitPasswordSignIn(page);
		await expect(page).toHaveURL((url) => url.pathname === expectedPath, {
			timeout: 60_000,
		});
		expect(sessionReads).toBeGreaterThan(0);
	} finally {
		page.off("request", observe);
	}
}
