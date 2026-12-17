import fs from "node:fs/promises";

import { expect, test as setup } from "@playwright/test";

import { signInWithPassword } from "./helpers/sign-in-with-password";

const authFile = "playwright/.auth/user.json";

setup("authenticate deterministic creators", async ({ browser }) => {
	setup.setTimeout(180_000);
	const runId = requiredEnvironment("E2E_RUN_ID");
	const password = requiredEnvironment("E2E_USER_PASSWORD");
	await fs.mkdir("playwright/.auth", { recursive: true });
	await authenticate(browser, `media-e2e-funded-${runId}@example.test`, password, authFile);
	if (process.env.E2E_FUNDED_AUTH_ONLY === "true") return;
	await authenticate(
		browser,
		`media-e2e-empty-${runId}@example.test`,
		password,
		"playwright/.auth/empty.json",
	);
	await authenticate(
		browser,
		`media-e2e-free-${runId}@example.test`,
		password,
		"playwright/.auth/free.json",
	);
});

async function authenticate(
	browser: import("@playwright/test").Browser,
	email: string,
	password: string,
	path: string,
) {
	const context = await browser.newContext();
	const page = await context.newPage();
	await signInWithPassword(page, email, password);
	await expect(page.getByRole("textbox", { name: /edit instruction|image prompt/i })).toBeVisible({
		timeout: 120_000,
	});
	await context.storageState({ path });
	await context.close();
}

function requiredEnvironment(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is required for media E2E`);
	return value;
}
