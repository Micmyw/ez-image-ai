import { test, type Page } from "@playwright/test";

/** Trigger the normal session fetch in UI fixtures. This unsigned cookie cannot sign a user in. */
export async function addSessionCookieHint(page: Page) {
	await page.context().addCookies([
		{
			name: "better-auth.session_token",
			value: "unsigned-browser-fixture",
			httpOnly: true,
			url: new URL("/", test.info().project.use.baseURL).href,
		},
	]);
}
