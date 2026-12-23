import { createHash } from "node:crypto";

import { expect, type Page, test } from "@playwright/test";
import { growthExperimentVariant } from "@repo/config/growth-experiments";

import { photoStarters } from "../modules/media/lib/photo-starters";
import { mockGuestChallenge } from "./fixtures/guest-challenge";
import { disabledExcept } from "./fixtures/image-availability";

const ONE_PIXEL_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PRODUCT_KEY = "image-nano-banana-2-lite";
const SKU_KEY = "nano-banana-2-lite-1k";
// Synthetic browser-cookie evidence is checked only by the mocked upload endpoint.
const GUEST_COOKIE = `${"b".repeat(43)}.${"s".repeat(43)}`;
const capability = {
	version: "guest-conversion-browser-v2",
	enabled: true,
	reason: null,
	disabledProducts: disabledExcept(PRODUCT_KEY),
};

test("the first mobile pick and typed prompt survive delayed hydration exactly once", async ({
	page,
	baseURL,
}) => {
	const fixture = await installGuestBoundaries(page, baseURL, [1]);
	const scripts = deferred();
	await page.route("**/_next/static/chunks/**", async (route) => {
		if (route.request().resourceType() === "script") await scripts.promise;
		await route.fallback();
	});
	try {
		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto(`/create?mode=image&model=${PRODUCT_KEY}`, { waitUntil: "commit" });
		const panel = page.locator("[data-reference-upload]");
		await expect(panel).toBeInViewport();
		// While scripts are blocked the native input covers the visible button. Let
		// Playwright check that its hit area is stable before taking coordinates.
		const nativeInput = page.locator("#landing-source-image");
		await nativeInput.click({ trial: true });
		const box = await panel.boundingBox();
		if (!box) throw new Error("UPLOAD_BUTTON_NOT_RENDERED");
		expect(
			await page.evaluate(
				({ x, y, width, height }) => document.elementFromPoint(x + width / 2, y + height / 2)?.id,
				box,
			),
		).toBe("landing-source-image");
		const [chooser] = await Promise.all([
			page.waitForEvent("filechooser", { timeout: 5000 }),
			page.mouse.click(box.x + box.width / 2, box.y + box.height / 2),
		]);
		const file = pngFile("first-tap.png");
		await chooser.setFiles(file);
		const prompt = page.locator("#landing-edit-prompt");
		const edit = "Keep the original framing and use a green background.";
		await prompt.fill(edit);
		expect(fixture.uploads).toHaveLength(0);
		scripts.resolve();
		await expect(page.getByRole("img", { name: "Preview of first-tap.png" })).toBeVisible();
		await expect.poll(() => fixture.uploads.length).toBe(1);
		await expect(prompt).toHaveValue(edit);
		expect(fixture.completions).toHaveLength(0);
		expect(fixture.submissions).toHaveLength(0);
		await page.locator('[data-test="landing-generate"]').click();
		fixture.releasePreparation(1);
		await expectInlineResult(page, fixture, "/create");
		expect(fixture.submissions[0]?.prompt).toBe(edit);
		expect(fixture.uploads).toHaveLength(1);
		expect(fixture.uploads[0]?.bytes).toEqual(file.buffer);
		expect(fixture.unexpectedMutations).toEqual([]);
	} finally {
		scripts.resolve();
		fixture.releaseAll();
	}
});

test("guest selection prepares before Generate and reuses the upload with the edited prompt", async ({
	page,
	baseURL,
}) => {
	const fixture = await installGuestBoundaries(page, baseURL, [1]);
	try {
		await openComposer(page, "/");
		const prompt = page.locator("#landing-edit-prompt");
		await expect(prompt).toHaveValue("");
		const file = pngFile("early-reference.png");
		await page.locator("#landing-source-image").setInputFiles(file);
		await expect(page.getByRole("img", { name: "Preview of early-reference.png" })).toBeVisible();
		await expect.poll(() => fixture.uploads.length).toBe(1);
		await expect(prompt).toHaveValue(photoStarters[0].prompt);
		expect(fixture.events).toEqual(["upload:1"]);
		expect(fixture.completions).toHaveLength(0);

		const sha256 = hash(file.buffer);
		expect(fixture.uploadMetadata[0]?.cookie).toContain(`ezpic_guest=${GUEST_COOKIE}`);
		expect(fixture.uploadMetadata[0]?.body).toEqual(
			expect.objectContaining({
				requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
				capabilityVersion: capability.version,
				productKey: PRODUCT_KEY,
				contentType: "image/png",
				bytes: file.buffer.length,
				sha256,
			}),
		);
		expect(fixture.uploads[0]).toEqual({
			session: 1,
			contentType: "image/png",
			bytes: file.buffer,
		});
		expect(fixture.uploadMetadata[0]?.body).not.toHaveProperty("prompt");
		expect(fixture.uploadMetadata[0]?.body).not.toHaveProperty("skuKey");

		const edit = "Keep the subject and replace the background with a blue studio.";
		await prompt.fill(edit);
		await expect(prompt).toHaveValue(edit);
		await expect(page.getByRole("img", { name: "Preview of early-reference.png" })).toBeVisible();
		await page.locator('[data-test="landing-generate"]').click();
		await expect(page.locator('[data-test="landing-stage"]')).toHaveAttribute(
			"data-stage",
			"preparing",
		);
		expect(fixture.completions).toHaveLength(0);
		fixture.releasePreparation(1);
		await expectInlineResult(page, fixture, "/");
		expect(fixture.submissions[0]).toMatchObject({
			sourceAssetId: "fixture-asset-1",
			prompt: edit,
		});
		expect(fixture.beforeSubmitReads).toEqual([]);
		expect(fixture.submitCookie).toContain("better-auth.session_token=fixture-session");
		expect(fixture.submitCookie).not.toContain("media_draft_claim");
		expect(fixture.submissions[0]).not.toHaveProperty("claimDraft");
		const actions = await page.evaluate(
			() => Reflect.get(window, "guestChallengeActions") as string[],
		);
		if (actions.length || process.env.NEXT_PUBLIC_GUEST_TURNSTILE_SITE_KEY)
			expect(actions).toEqual(["guest_upload", "guest_generate"]);
		await page.reload({ waitUntil: "domcontentloaded" });
		await expectInlineResult(page, fixture, "/");

		expect(fixture.completions).toEqual([
			expect.objectContaining({
				requestId: fixture.uploadMetadata[0]?.body.requestId,
				capabilityVersion: capability.version,
				productKey: PRODUCT_KEY,
				skuKey: SKU_KEY,
				sha256,
				prompt: edit,
			}),
		]);
		expect(fixture.uploadMetadata).toHaveLength(1);
		expect(fixture.uploads).toHaveLength(1);

		expect(fixture.unexpectedMutations).toEqual([]);
	} finally {
		fixture.releaseAll();
	}
});

test("the guest submit route requires an anonymous session", async ({ request }) => {
	const response = await request.post("/api/rpc/media/submitGuestGeneration", {
		data: { json: {} },
	});
	expect(response.status()).toBe(401);
	expect(await response.json()).toMatchObject({ json: { code: "UNAUTHORIZED" } });
});

test("concurrent first edits in two tabs use one browser identity and independent submissions", async ({
	page,
	baseURL,
}) => {
	const other = await page.context().newPage();
	const tabs = [page, other];
	const fixtures = await Promise.all(tabs.map((tab) => installGuestBoundaries(tab, baseURL, [1])));
	try {
		await Promise.all(
			tabs.map(async (tab, index) => {
				await openComposer(tab);
				await tab.locator("#landing-source-image").setInputFiles(pngFile("reference.png"));
				await tab.locator("#landing-edit-prompt").fill("Keep the original framing.");
				await tab.locator('[data-test="landing-generate"]').click();
				await expect.poll(() => fixtures[index]!.uploads.length).toBe(1);
			}),
		);
		for (const fixture of fixtures) fixture.releaseAll();
		const submissions = await Promise.all(
			fixtures.map(async (fixture) => {
				await expect.poll(() => fixture.submissions.length).toBe(1);
				expect(fixture.unexpectedMutations).toEqual([]);
				return fixture.submissions[0]!;
			}),
		);
		expect(submissions[0]!.deviceId).toEqual(expect.stringMatching(/^[a-f0-9-]{36}$/));
		expect(submissions[0]!.deviceId).toBe(submissions[1]!.deviceId);
		expect(submissions[0]!.idempotencyKey).not.toBe(submissions[1]!.idempotencyKey);
	} finally {
		for (const fixture of fixtures) fixture.releaseAll();
		await other.close();
	}
});

for (const reason of ["EXISTING_TRIAL", "REGION_EXCLUDED"] as const) {
	test(`recovers ${reason} from the inline submit without replaying generation`, async ({
		page,
		baseURL,
	}) => {
		const fixture = await installGuestBoundaries(page, baseURL, []);
		const events: string[] = [];
		await page.route("**/api/rpc/media/getGuestJob", (route) => {
			events.push("redundant-status");
			return route.abort();
		});
		await page.route("**/api/rpc/media/submitGuestGeneration", (route) => {
			events.push("submit");
			return route.fulfill({
				status: 503,
				json: {
					json: { defined: false, code: "SERVICE_UNAVAILABLE", status: 503, message: "Try again" },
				},
			});
		});
		await page.route("**/api/rpc/media/getGuestEligibility", (route) => {
			events.push("eligibility");
			return route.fulfill({
				json: {
					json: {
						capabilityVersion: capability.version,
						eligible: false,
						reason,
						job: reason === "EXISTING_TRIAL" ? readyGuestResult(new URL(baseURL!).origin) : null,
						trialAllowance: { limit: 1, remaining: 0, resetsAt: null },
						claimedDraft: null,
					},
				},
			});
		});
		await openComposer(page);
		await page.locator("#landing-source-image").setInputFiles(pngFile("saved-reference.png"));
		await page.locator("#landing-edit-prompt").fill("Preserve this photo.");
		await page.locator('[data-test="landing-generate"]').click();
		if (reason === "EXISTING_TRIAL") {
			await expect(page.locator("#guest-result-region img")).toBeVisible();
		} else {
			const guest = page.locator('[data-test="landing-guest-trial"]');
			await expect(
				guest.getByText(
					"Guest trials aren’t offered here. Sign in and verify your account to earn credits through check-ins and invitations.",
				),
			).toBeVisible();
			await expect(guest.getByRole("button", { name: "Sign in", exact: true })).toBeEnabled();
			await expect(
				guest.getByRole("button", { name: "Create account", exact: true }),
			).toBeEnabled();
			await expect(page.locator("#guest-result-region img")).toHaveCount(0);
		}
		expect(events).toEqual(["submit", "eligibility"]);
		expect(fixture.uploads).toHaveLength(1);
		expect(fixture.unexpectedMutations).toEqual([]);
	});
}

for (const stage of ["REJECTED", "READY"] as const) {
	test(`guest preview waits for the reviewed, watermarked result (${stage})`, async ({
		page,
		baseURL,
	}) => {
		const fixture = await installGuestBoundaries(page, baseURL, []);
		const result = readyGuestResult(new URL(baseURL!).origin);
		const events: string[] = [];
		// Even a stray URL on an unfinished or rejected status must not start a download.
		await page.route("**/api/rpc/media/submitGuestGeneration", (route) => {
			events.push("submit");
			return route.fulfill({ json: { json: { ...result, watermarked: false } } });
		});
		await page.route("**/api/rpc/media/getGuestJob", (route) => {
			events.push(stage);
			return route.fulfill({ json: { json: { ...result, stage } } });
		});
		await page.route(result.previewUrl, (route) => {
			events.push("preview");
			return route.fallback();
		});
		await page.setViewportSize({ width: 390, height: 844 });
		await openComposer(page);
		await page.locator("#landing-source-image").setInputFiles(pngFile("review.png"));
		await page.locator("#landing-edit-prompt").fill("Preserve the composition.");
		await page.locator('[data-test="landing-generate"]').click();
		const status = page.locator("#guest-status-region");
		await expect(status).toHaveAttribute("aria-busy", "true");
		const image = page.locator("#guest-result-region img");
		await expect(image).toHaveCount(0);
		await expect(status).toHaveAttribute("aria-busy", "false");
		if (stage === "READY") {
			await expect(image).toHaveJSProperty("naturalWidth", 1);
			await expect(image).toBeInViewport({ ratio: 0.95 });
			expect(events).toEqual(["submit", "READY", "preview"]);
			const tools = page.locator("#guest-result-region details");
			const options = tools.locator("summary + div");
			await expect(options).toBeHidden();
			await tools.locator("summary").click();
			await expect(options).toBeVisible();
			await tools.locator("summary").press("Enter");
			await expect(options).toBeHidden();
		} else {
			await expect(image).toHaveCount(0);
			expect(events).toEqual(["submit", "REJECTED"]);
		}
		expect(fixture.uploads).toHaveLength(1);
		expect(fixture.unexpectedMutations).toEqual([]);
	});
}

test("a guest reading examples stays on the same example when the result arrives", async ({
	page,
	baseURL,
}) => {
	const fixture = await installGuestBoundaries(page, baseURL, []);
	const result = readyGuestResult(new URL(baseURL!).origin);
	const review = deferred();
	await page.route("**/api/rpc/media/submitGuestGeneration", (route) =>
		route.fulfill({ json: { json: { ...result, watermarked: false } } }),
	);
	await page.route("**/api/rpc/media/getGuestJob", async (route) => {
		await review.promise;
		return route.fulfill({ json: { json: result } });
	});
	try {
		await page.setViewportSize({ width: 390, height: 844 });
		await openComposer(page);
		await page.locator("#landing-source-image").setInputFiles(pngFile("reading.png"));
		await page.locator("#landing-edit-prompt").fill("Keep the composition.");
		await page.locator('[data-test="landing-generate"]').click();
		await expect(page.locator("#guest-status-region")).toHaveAttribute("aria-busy", "true");

		const example = page.locator("#examples").getByRole("button").first();
		const top = () => example.evaluate((element) => element.getBoundingClientRect().top);
		await page.mouse.wheel(0, Math.round((await top()) - 160));
		await expect.poll(async () => Math.abs((await top()) - 160)).toBeLessThan(2);
		const before = await top();
		review.resolve();
		const image = page.locator("#guest-result-region img");
		await expect(image).toHaveJSProperty("naturalWidth", 1);
		await page.evaluate(
			() =>
				new Promise<void>((done) =>
					requestAnimationFrame(() => requestAnimationFrame(() => done())),
				),
		);
		expect(Math.abs((await top()) - before)).toBeLessThanOrEqual(1);
		await expect(image).not.toBeInViewport();
		expect(fixture.unexpectedMutations).toEqual([]);
	} finally {
		review.resolve();
	}
});

test("a busy trial window keeps a mobile selection local until an explicit retry", async ({
	page,
	baseURL,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.clock.install();
	const fixture = await installGuestBoundaries(page, baseURL, []);
	let checks = 0;
	await page.route("**/api/media/guest-capability", async (route) => {
		checks++;
		return route.fulfill({
			json: { ...capability, reason: "TRIAL_AVAILABLE" },
			headers: {
				"Cache-Control": "no-store",
				"Set-Cookie": `ezpic_guest=${GUEST_COOKIE}; HttpOnly; SameSite=Lax; Path=/`,
				"x-ezpic-upload-retry-after": "30",
			},
		});
	});
	await openComposer(page, "/");
	const prompt = page.locator("#landing-edit-prompt");
	const generate = page.locator('[data-test="landing-generate"]');
	await prompt.fill("Make the background blue.");
	await page.locator("#landing-source-image").setInputFiles(pngFile("local.png"));
	await expect(page.locator("#landing-submit-error")).toContainText(/guest upload limit reached/i);
	await expect(generate).toBeDisabled();
	await expect(page.getByRole("img", { name: "Preview of local.png" })).toBeVisible();
	await generate.evaluate((node: HTMLButtonElement) => node.form?.requestSubmit());
	await page.clock.fastForward(31_000);
	await expect(generate).toBeEnabled();
	await expect(page.locator("#landing-submit-error")).toHaveCount(0);
	await expect(prompt).toHaveValue("Make the background blue.");
	expect(checks).toBe(1);
	expect(fixture.uploads).toHaveLength(0);
	expect(fixture.submissions).toHaveLength(0);
	await generate.click();
	await expectInlineResult(page, fixture, "/");
	expect(fixture.uploads).toHaveLength(1);
	expect(fixture.submissions).toHaveLength(1);
});

test("a limited upload keeps the photo and prompt without repeating a transfer on Generate", async ({
	page,
	baseURL,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await page.clock.install();
	const fixture = await installGuestBoundaries(page, baseURL, []);
	const requests: string[] = [];
	await page.route("**/api/media/guest-drafts/upload", async (route) => {
		const headers = route.request().headers();
		requests.push(JSON.parse(headers["x-ezpic-upload"]!).requestId);
		if (requests.length === 1)
			return route.fulfill({
				status: 429,
				headers: { "Retry-After": "30" },
				json: { message: "GUEST_UPLOAD_RATE_LIMITED" },
			});
		if (headers["x-ezpic-upload-status"] === "1")
			return route.fulfill({ json: { status: "RETRY" } });
		return route.fallback();
	});
	await openComposer(page, "/");
	const prompt = page.locator("#landing-edit-prompt");
	const generate = page.locator('[data-test="landing-generate"]');
	await prompt.fill("Keep the photo and add a blue background.");
	await page.locator("#landing-source-image").setInputFiles(pngFile("kept-photo.png"));
	await expect(page.locator("#landing-submit-error")).toContainText(/guest upload limit reached/i);
	await expect(generate).toBeDisabled();
	await generate.evaluate((node: HTMLButtonElement) => node.form?.requestSubmit());
	await page.clock.fastForward(10_000);
	await expect(generate).toBeDisabled();
	await expect(prompt).toHaveValue("Keep the photo and add a blue background.");
	await expect(page.getByRole("img", { name: "Preview of kept-photo.png" })).toBeVisible();
	await page.clock.fastForward(21_000);
	await expect(generate).toBeEnabled();
	await expect(page.locator("#landing-submit-error")).toHaveCount(0);
	expect(requests).toHaveLength(1);
	expect(fixture.submissions).toHaveLength(0);
	await generate.click();
	await expectInlineResult(page, fixture, "/");
	expect(requests).toHaveLength(2);
	expect(new Set(requests).size).toBe(1);
	expect(fixture.uploads).toHaveLength(1);
});

for (const [locale, verifying] of [
	["en", "Verifying your private source image"],
	["es", "Verificando tu imagen de origen privada"],
] as const) {
	test(`mobile source verification stays visible after upload while completion is pending (${locale})`, async ({
		page,
		baseURL,
	}) => {
		await page.setViewportSize({ width: 390, height: 844 });
		const fixture = await installGuestBoundaries(page, baseURL, [1]);
		const pendingSeen = deferred();
		const finish = deferred();
		let polls = 0;
		await page.route("**/api/media/guest-drafts/upload-completions", async (route) => {
			polls++;
			if (polls === 1) return route.fulfill({ json: { status: "PENDING", retryAfterMs: 100 } });
			pendingSeen.resolve();
			await finish.promise;
			return route.fallback();
		});
		try {
			await openComposer(page, "/create", locale);
			await page.locator("#landing-source-image").setInputFiles(pngFile("checking-reference.png"));
			const prompt = page.locator("#landing-edit-prompt");
			await prompt.fill("Keep the subject and use soft light.");
			await expect.poll(() => fixture.uploads.length).toBe(1);
			const generate = page.locator('[data-test="landing-generate"]');
			await generate.click();
			const status = page.locator('[data-test="landing-stage"]');
			await expect(status).toHaveAttribute("data-stage", "preparing");
			fixture.releasePreparation(1);
			await pendingSeen.promise;
			await expect(status).toBeVisible();
			await expect(status).not.toHaveClass(/sr-only/);
			await expect(status).toHaveAttribute("aria-live", "polite");
			await expect(status).toContainText(verifying);
			await expect(status).toHaveAttribute("data-stage", "verifying");
			await expect(page.locator('[data-test="landing-generate"]')).toBeDisabled();
			await expect(prompt).toHaveValue("Keep the subject and use soft light.");
			expect(fixture.uploads).toHaveLength(1);
			expect(fixture.completions).toHaveLength(0);
			expect(fixture.submissions).toHaveLength(0);
			finish.resolve();
			await expectInlineResult(page, fixture, "/create");
			expect(fixture.uploadMetadata).toHaveLength(1);
			expect(fixture.uploads).toHaveLength(1);
			expect(fixture.completions).toHaveLength(1);
			expect(fixture.unexpectedMutations).toEqual([]);
		} finally {
			finish.resolve();
			fixture.releaseAll();
		}
	});
}

test("mobile submission offers manual retry after automatic recovery also fails", async ({
	page,
	baseURL,
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const fixture = await installGuestBoundaries(page, baseURL, []);
	const attempts: RequestBody[] = [];
	await page.route("**/api/media/guest-drafts/upload-completions", (route) => {
		const { requestId, prompt } = route.request().postDataJSON();
		attempts.push({ requestId, prompt });
		if (attempts.length === 1)
			return route.fulfill({ json: { status: "PENDING", retryAfterMs: 100 } });
		if (attempts.length <= 3) return route.fulfill({ status: 503, json: {} });
		return route.fallback();
	});

	await openComposer(page, "/");
	await page.locator("#landing-source-image").setInputFiles(pngFile("retry-reference.png"));
	const prompt = page.locator("#landing-edit-prompt");
	await expect(prompt).toHaveValue(photoStarters[0].prompt);
	const edit = "Keep the photo and add a blue background.";
	await prompt.fill(edit);
	await expect(prompt).toHaveValue(edit);
	await page.locator('[data-test="landing-generate"]').click();

	const retry = page.getByRole("button", { name: "Retry submission", exact: true });
	await expect(retry).toBeEnabled();
	await expect(retry).toHaveAccessibleDescription(/no need to upload the image again/i);
	await expect(page.getByRole("img", { name: "Preview of retry-reference.png" })).toBeVisible();
	await expect(prompt).toHaveValue(edit);
	const requestId = fixture.uploadMetadata[0]?.body.requestId;
	expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
	expect(attempts).toEqual(Array(3).fill({ requestId, prompt: edit }));
	expect(fixture.submissions).toHaveLength(0);

	await retry.click();
	await expectInlineResult(page, fixture, "/");
	expect(attempts).toEqual(Array(4).fill({ requestId, prompt: edit }));
	expect(fixture.uploadMetadata).toHaveLength(1);
	expect(fixture.uploads).toHaveLength(1);
	expect(fixture.submissions).toHaveLength(1);
	expect(fixture.submissions[0]?.prompt).toBe(edit);
	expect(fixture.unexpectedMutations).toEqual([]);
});

for (const width of [390, 1280]) {
	test(`a guest can finish the same upload after a completion interruption at ${width}px`, async ({
		page,
		baseURL,
	}) => {
		await page.setViewportSize({ width, height: 844 });
		const fixture = await installGuestBoundaries(page, baseURL, []);
		const release = deferred();
		const attempts: RequestBody[] = [];
		await page.route("**/api/media/guest-drafts/upload-completions", async (route) => {
			attempts.push(route.request().postDataJSON());
			if (attempts.length > 1) return route.fallback();
			await release.promise;
			return route.fulfill({ status: 409, json: { code: "DRAFT_RETRY_REQUIRED" } });
		});

		try {
			await openComposer(page, "/");
			await page.locator("#landing-source-image").setInputFiles(pngFile("saved-reference.png"));
			const prompt = page.locator("#landing-edit-prompt");
			await prompt.fill("Keep the mug and add soft daylight.");
			const action = page.locator('[data-test="landing-generate"]');
			await action.click();

			const status = page.locator('[data-test="landing-stage"]');
			await expect(status).toHaveAttribute("data-stage", "verifying");
			await expect(action).toBeDisabled();
			await expect.poll(() => attempts.length).toBe(1);
			expect(fixture.submissions).toHaveLength(0);

			release.resolve();
			const retry = page.getByRole("button", { name: "Retry submission", exact: true });
			await expect(retry).toBeEnabled();
			await expect(retry).toHaveAccessibleDescription(/draft are saved.*without uploading again/i);
			await expect(prompt).toHaveValue("Keep the mug and add soft daylight.");
			expect(attempts).toHaveLength(1);
			expect(fixture.submissions).toHaveLength(0);

			await retry.click();
			await expectInlineResult(page, fixture, "/");
			expect(attempts).toHaveLength(2);
			expect(attempts[1]).toEqual(attempts[0]);
			expect(attempts[0]?.requestId).toBe(fixture.uploadMetadata[0]?.body.requestId);
			expect(fixture.beforeSubmitReads).toEqual([]);
			expect(fixture.submissions).toHaveLength(1);
			expect(fixture.submitCookie).toContain("better-auth.session_token=fixture-session");
			expect(fixture.submitCookie).not.toContain("media_draft_claim");
			expect(fixture.submissions[0]).not.toHaveProperty("claimDraft");
			expect(fixture.uploadMetadata).toHaveLength(1);
			expect(fixture.uploads).toHaveLength(1);
			expect(fixture.completions).toHaveLength(1);
			expect(fixture.unexpectedMutations).toEqual([]);
		} finally {
			release.resolve();
		}
	});
}

for (const explicit of [false, true]) {
	test(`guest wait to rejection at 390px (explicit NSFW=${explicit})`, async ({
		page,
		baseURL,
	}) => {
		await page.setViewportSize({ width: 390, height: 844 });
		const f = await installGuestBoundaries(page, baseURL, []);
		const release = deferred();
		let requests = 0;
		await page.route("**/api/media/guest-drafts/upload-completions", async (route) => {
			requests++;
			if (requests === 1) return route.fulfill({ json: { status: "PENDING", retryAfterMs: 100 } });
			await release.promise;
			return route.fulfill({
				json: {
					status: "FAILED",
					code: "GUEST_UPLOAD_CONTENT_REJECTED",
					...(explicit ? { moderationReason: "sexualContent" } : {}),
				},
			});
		});
		try {
			await openComposer(page, "/");
			const prompt = page.locator("#landing-edit-prompt");
			await prompt.fill("Use soft window light.");
			await page.locator("#landing-source-image").setInputFiles(pngFile("fixture-photo.png"));
			const generate = page.locator('[data-test="landing-generate"]');
			await generate.click();
			await expect(page.locator('[data-test="landing-stage"]')).toHaveAttribute(
				"data-stage",
				"verifying",
			);
			await expect.poll(() => requests).toBe(2);
			release.resolve();
			const alert = page.locator("#landing-submit-error");
			await expect(alert).toBeVisible();
			await expect(alert).toContainText(
				explicit ? /adult content \(NSFW\)/i : /did not pass the safety check/i,
			);
			if (!explicit) await expect(alert).not.toContainText(/NSFW/i);
			await expect(generate).toHaveAccessibleName(/replace/i);
			await expect(prompt).toHaveValue("Use soft window light.");
			expect(f.submissions).toHaveLength(0);
			expect(f.unexpectedMutations).toEqual([]);
		} finally {
			release.resolve();
		}
	});
}

for (const scenario of ["malformed source", "lost reply with an expired slot"] as const) {
	test(`a ${scenario} asks for a new photo without a safety allegation or another upload`, async ({
		page,
		baseURL,
	}) => {
		await page.setViewportSize({ width: 320, height: 650 });
		const fixture = await installGuestBoundaries(page, baseURL, []);
		let posts = 0;
		let probes = 0;
		let metadata: string | null = null;
		await page.route("**/api/media/guest-drafts/upload", async (route) => {
			const request = route.request();
			if (request.headers()["x-ezpic-upload-status"] === "1") {
				probes++;
				expect(await request.headerValue("x-ezpic-upload")).toBe(metadata);
				expect(request.postDataBuffer()).toBeNull();
				expect(await request.headerValue("x-turnstile-token")).toBeNull();
				return route.fulfill({ status: 410, json: { message: "GUEST_UPLOAD_SESSION_EXPIRED" } });
			}
			if (++posts > 1) return route.fallback();
			if (scenario === "lost reply with an expired slot") {
				metadata = await request.headerValue("x-ezpic-upload");
				expect(metadata).toBeTruthy();
				return route.fulfill({ status: 502 });
			}
			return route.fulfill({ status: 400, json: { message: "GUEST_UPLOAD_INVALID_IMAGE" } });
		});
		await openComposer(page, "/");
		const prompt = page.locator("#landing-edit-prompt");
		await prompt.fill("Keep the warm daylight.");
		await page.locator("#landing-source-image").setInputFiles(pngFile("bad-source.png"));
		const alert = page.locator("#landing-submit-error");
		await expect(alert).toContainText(/upload can no longer be reused/i);
		await expect(alert).not.toContainText(/NSFW|safety check/i);
		const generate = page.locator('[data-test="landing-generate"]');
		await expect(generate).toHaveAccessibleName(/replace/i);
		const choosing = page.waitForEvent("filechooser");
		await generate.click();
		await (await choosing).setFiles([]);
		await expect(generate).toHaveAccessibleName(/replace/i);
		expect(posts).toBe(1);
		expect(fixture.completions).toHaveLength(0);
		expect(fixture.submissions).toHaveLength(0);
		const replace = page.waitForEvent("filechooser");
		await generate.click();
		await (await replace).setFiles(await coloredPng(page, "next-source.png"));
		await expect(page.getByRole("img", { name: "Preview of next-source.png" })).toBeVisible();
		await expect(prompt).toHaveValue("Keep the warm daylight.");
		await generate.click();
		await expectInlineResult(page, fixture, "/");
		expect(probes).toBe(scenario === "malformed source" ? 0 : 1);
		expect(posts).toBe(2);
		expect(fixture.unexpectedMutations).toEqual([]);
	});
}

test("a confirmed reference rejection keeps the draft ready for a different photo", async ({
	page,
	baseURL,
}) => {
	await page.setViewportSize({ width: 320, height: 650 });
	const fixture = await installGuestBoundaries(page, baseURL, []);
	let declined = 0;
	await page.route("**/api/media/guest-drafts/upload-completions", (route) => {
		if (route.request().postDataJSON().requestId === fixture.uploadMetadata[0]?.body.requestId) {
			declined++;
			return route.fulfill({ json: { status: "FAILED", code: "GUEST_UPLOAD_CONTENT_REJECTED" } });
		}
		return route.fallback();
	});
	await openComposer(page, "/");
	await page.locator("#landing-source-image").setInputFiles(pngFile("reference.png"));
	const prompt = page.locator("#landing-edit-prompt");
	const generate = page.locator('[data-test="landing-generate"]');
	await prompt.fill("Use soft window light.");
	await generate.click();
	await expect(generate).toHaveAttribute("type", "button");
	await expect(generate).toHaveAccessibleName(/replace/i);
	await expect(page.locator("#landing-submit-error")).toBeInViewport({ ratio: 0.9 });
	await expect(generate).toBeInViewport();
	await expect.poll(() => page.evaluate(() => Reflect.get(window, "liveGuestChallenges"))).toBe(0);
	await expect(page.getByRole("dialog", { name: /portrait pack/i })).toHaveCount(0);
	await prompt.fill("Use warm window light instead.");
	await generate.evaluate((button) => (button as HTMLButtonElement).form!.requestSubmit());
	expect(declined).toBe(1);
	expect(fixture.submissions).toHaveLength(0);
	const choosing = page.waitForEvent("filechooser");
	await generate.click();
	await (await choosing).setFiles(await coloredPng(page, "replacement.png"));
	await expect(page.getByRole("img", { name: "Preview of replacement.png" })).toBeVisible();
	await expect(prompt).toHaveValue("Use warm window light instead.");
	await generate.click();
	await expectInlineResult(page, fixture, "/");
	expect(declined).toBe(1);
	expect(fixture.uploadMetadata).toHaveLength(2);
	expect(fixture.unexpectedMutations).toEqual([]);
});

for (const [reason, choice] of [
	["sexualContent", "outfit"],
	["sexualContent", "magazine"],
	["minorSafety", "blank"],
] as const) {
	test(`a confirmed ${reason} prompt rejection leads to an editable new request (${choice})`, async ({
		page,
		context,
		baseURL,
	}) => {
		const fixture = await installGuestBoundaries(page, baseURL, []);
		const hash = Array.from(
			{ length: 64 },
			(_, i) => "sha256:" + i.toString(16).padStart(64, "0"),
		).find((candidate) => growthExperimentVariant("editor-outfit-v1", candidate) === "outfit")!;
		await context.addCookies([
			{ name: "consent", value: "true", url: baseURL! },
			{ name: "consent_version", value: "2", url: baseURL! },
			{ name: "ezpic_analytics_session", value: hash, url: baseURL! },
		]);
		await page.route("**/api/analytics/policy", (route) =>
			route.fulfill({ json: { requiresOptIn: true, privacySignal: false } }),
		);
		const observations: string[] = [];
		const generationClicks = new Set<string>();
		const rejectionSignals: RequestBody[] = [];
		await page.route("**/api/analytics/events", (route) => {
			for (const { event } of route.request().postDataJSON().observations) {
				const journey = event.properties.journey;
				if (journey?.stage === "generate_clicked") generationClicks.add(journey.actionRef);
				if (journey?.reason === "nsfw_rejected") rejectionSignals.push(journey);
				if (
					event.properties.experiment?.experimentId === "editor-outfit-v1" ||
					event.name === "photo_style_recovery_selected"
				)
					observations.push(event.name);
			}
			return route.fulfill({ json: { accepted: true } });
		});
		let firstRequest: RequestBody | undefined;
		await page.route("**/api/rpc/media/submitGuestGeneration", (route) => {
			if (firstRequest) return route.fallback();
			firstRequest = route.request().postDataJSON().json;
			return route.fulfill({
				status: 400,
				json: {
					json: {
						defined: false,
						code: "BAD_REQUEST",
						status: 400,
						message: "CONTENT_NOT_ALLOWED",
						data: { code: "CONTENT_NOT_ALLOWED", moderationReason: reason },
					},
				},
			});
		});
		await openComposer(page);
		// The static stage is already "ready" before the generator registers its input listeners.
		await expect(page.locator("#examples button").first()).toBeEnabled({ timeout: 15_000 });
		await page.locator("#landing-source-image").setInputFiles(pngFile("approved-reference.png"));
		await expect(
			page.locator('[data-test="landing-source-panel"] img[src^="blob:"]'),
		).toBeVisible();
		await page.locator("#landing-edit-prompt").fill("First studio edit.");
		await expect(page.locator('[data-test="landing-generate"]')).toBeEnabled();
		await page.locator('[data-test="landing-generate"]').click();
		const notice = page.locator('[data-test="content-safety-notice"]');
		const prompt = page.locator("#guest-edit-prompt");
		await expect(notice).toBeVisible();
		const { actionRef } = firstRequest!.journey as { actionRef: string };
		await expect.poll(() => generationClicks.has(actionRef)).toBe(true);
		if (reason === "sexualContent") {
			await expect
				.poll(() => rejectionSignals)
				.toEqual([
					{
						version: 1,
						stage: "generation_failed_observed",
						reason: "nsfw_rejected",
						actionRef,
						publicModel: firstRequest!.productKey,
					},
				]);
		}
		await expect(page.getByRole("dialog", { name: /portrait pack/i })).toHaveCount(0);
		if (choice === "magazine") {
			await notice.getByRole("button", { name: "Try a magazine portrait" }).click();
			await expect(prompt).toHaveValue(/fully dressed adult in a tailored jacket/);
			await expect.poll(() => observations).toContain("photo_style_recovery_selected");
		} else if (choice === "outfit") {
			await notice.getByRole("button", { name: "Try an outfit portrait" }).click();
			await expect(prompt).toHaveValue(/navy jacket/);
			await expect.poll(() => observations).toContain("experiment_clicked");
		} else {
			await expect(notice.getByRole("button", { name: "Try a magazine portrait" })).toHaveCount(0);
			await expect(notice.getByRole("button", { name: "Try an outfit portrait" })).toHaveCount(0);
			await expect(notice.getByText("Portrait Packs")).toHaveCount(0);
			await notice.getByRole("button", { name: "Start a new prompt" }).click();
			await expect(prompt).toHaveValue("");
			expect(observations).toEqual([]);
		}
		await expect(prompt).toBeFocused();
		await expect(notice).toHaveCount(0);
		expect(fixture.submissions).toHaveLength(0);
		await prompt.fill("Create a portrait with a green jacket.");
		await page.getByRole("button", { name: "Start my image edit" }).click();
		await expect(page.locator("#guest-result-region img")).toBeVisible();
		expect(fixture.submissions).toHaveLength(1);
		expect(fixture.submissions[0]).toMatchObject({
			sourceAssetId: firstRequest!.sourceAssetId,
			productKey: firstRequest!.productKey,
			prompt: "Create a portrait with a green jacket.",
		});
		expect(fixture.submissions[0]?.idempotencyKey).not.toBe(firstRequest!.idempotencyKey);
		expect(rejectionSignals).toHaveLength(reason === "sexualContent" ? 1 : 0);
		expect(fixture.unexpectedMutations).toEqual([]);
	});
}

test("replacing a preparing guest photo switches preview immediately and serializes upload identities", async ({
	page,
	baseURL,
}) => {
	const fixture = await installGuestBoundaries(page, baseURL, [1, 2]);
	try {
		await page.setViewportSize({ width: 390, height: 844 });
		await openComposer(page);
		const prompt = page.locator("#landing-edit-prompt");
		await prompt.fill("");
		await page.locator("#landing-source-image").setInputFiles(pngFile("first-reference.png"));
		await expect.poll(() => fixture.uploads.length).toBe(1);
		const secondFile = await coloredPng(page, "second-reference.png");
		const [picker] = await Promise.all([
			page.waitForEvent("filechooser"),
			page.locator("button[data-reference-upload]").click(),
		]);
		await picker.setFiles(secondFile);
		const secondPreview = page.getByRole("img", { name: "Preview of second-reference.png" });
		await expect(secondPreview).toBeVisible();
		await expect(page.getByRole("img", { name: "Preview of first-reference.png" })).toHaveCount(0);
		const previewUrl = await secondPreview.getAttribute("src");
		await prompt.fill("Turn this second photo into a watercolor portrait.");
		expect(fixture.uploadMetadata).toHaveLength(1);
		expect(fixture.completions).toHaveLength(0);

		fixture.releasePreparation(1);
		await expect.poll(() => fixture.uploads.length).toBe(2);
		await expect(secondPreview).toHaveAttribute("src", previewUrl!);
		await expect(prompt).toHaveValue("Turn this second photo into a watercolor portrait.");
		expect(fixture.events).toEqual(["upload:1", "sealed:1", "upload:2"]);
		expect(fixture.uploadMetadata[1]?.body.requestId).not.toBe(
			fixture.uploadMetadata[0]?.body.requestId,
		);
		expect(fixture.uploadMetadata[1]?.body.sha256).toBe(hash(secondFile.buffer));
		expect(fixture.uploadMetadata[1]?.body.sha256).not.toBe(fixture.uploadMetadata[0]?.body.sha256);
		expect(fixture.uploads[1]?.bytes).toEqual(secondFile.buffer);

		await page.locator('[data-test="landing-generate"]').click();
		await expect(page.locator('[data-test="landing-stage"]')).toHaveAttribute(
			"data-stage",
			"preparing",
		);
		expect(fixture.completions).toHaveLength(0);
		fixture.releasePreparation(2);
		const preview = page.locator("#guest-result-region img");
		await expect(preview).toHaveJSProperty("naturalWidth", 1);
		await expect(preview).toBeInViewport({ ratio: 0.95 });
		await expectInlineResult(page, fixture, "/create");
		expect(fixture.completions).toEqual([
			expect.objectContaining({
				requestId: fixture.uploadMetadata[1]?.body.requestId,
				sha256: hash(secondFile.buffer),
				prompt: "Turn this second photo into a watercolor portrait.",
			}),
		]);
		expect(fixture.uploadMetadata).toHaveLength(2);
		expect(fixture.uploads).toHaveLength(2);

		expect(fixture.unexpectedMutations).toEqual([]);
	} finally {
		fixture.releaseAll();
	}
});

type RequestBody = Record<string, unknown>;

// Real composer, normalization, SHA-256, upload, inline submission and result; only service
// boundaries are mocked. SEALED is a durable-review-intent fixture, not approval.
async function installGuestBoundaries(page: Page, baseURL: string | undefined, held: number[]) {
	if (!baseURL) throw new Error("GUEST_CONVERSION_LOOPBACK_BASE_URL_REQUIRED");
	const target = new URL(baseURL);
	if (target.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(target.hostname))
		throw new Error("GUEST_CONVERSION_LOOPBACK_BASE_URL_REQUIRED");
	const origin = target.origin;
	const uploadMetadata: { body: RequestBody; cookie: string }[] = [];
	const uploads: { session: number; contentType: string; bytes: Buffer | null }[] = [];

	const completions: RequestBody[] = [];
	const submissions: RequestBody[] = [];
	const navigations: string[] = [];
	page.on("framenavigated", (frame) => {
		if (frame === page.mainFrame()) navigations.push(new URL(frame.url()).pathname);
	});
	const events: string[] = [];
	const beforeSubmitReads: string[] = [];
	let submitCookie = "";
	const unexpectedMutations: string[] = [];
	const gates = new Map(held.map((session) => [session, deferred()]));

	await mockGuestChallenge(page);
	await page.route("**/*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.origin !== origin) return route.abort("blockedbyclient");
		const pathname = url.pathname;
		const method = request.method();
		if (pathname === "/api/media/guest-capability" && method === "GET") {
			return route.fulfill({
				json: capability,
				headers: {
					"Cache-Control": "no-store",
					"Set-Cookie": `ezpic_guest=${GUEST_COOKIE}; HttpOnly; SameSite=Lax; Path=/`,
				},
			});
		}
		if (pathname === "/api/rpc/payments/getImagePassOffer" && method === "POST") {
			// RPCLink transports this public read with POST; no checkout is created.
			return route.fulfill({
				json: { json: { available: false } },
				headers: { "Cache-Control": "no-store" },
			});
		}
		if (pathname === "/api/auth/get-session") return route.fulfill({ json: null });
		if (pathname === "/api/auth/organization/list") return route.fulfill({ json: [] });
		if (pathname.startsWith("/api/analytics/")) return route.fulfill({ status: 204 });
		if (pathname === "/api/media/guest-drafts/upload" && method === "POST") {
			const body = JSON.parse(request.headers()["x-ezpic-upload"]!) as RequestBody;
			const session = uploadMetadata.push({
				body,
				cookie: (await request.headerValue("cookie")) ?? "",
			});
			uploads.push({
				session,
				contentType: request.headers()["content-type"] ?? "",
				bytes: request.postDataBuffer(),
			});
			events.push("upload:" + session);
			await gates.get(session)?.promise;
			events.push("sealed:" + session);
			return route.fulfill({
				json: {
					status: "SEALED",
					assetId: "fixture-asset-" + session,
					expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
				},
			});
		}
		if (pathname === "/api/media/guest-drafts/upload-completions" && method === "POST") {
			completions.push(request.postDataJSON() as RequestBody);
			return route.fulfill({
				json: { status: "READY", handoff: "SESSION_READY" },
				headers: {
					"Set-Cookie": "better-auth.session_token=fixture-session; HttpOnly; SameSite=Lax; Path=/",
				},
			});
		}
		if (pathname.startsWith("/draft/continue")) {
			unexpectedMutations.push(`${method} ${pathname}`);
			return route.fulfill({ status: 404 });
		}
		if (pathname === "/api/rpc/media/getGuestEligibility") {
			if (!submissions.length) beforeSubmitReads.push(pathname);
			return route.fulfill({
				json: {
					json: {
						capabilityVersion: capability.version,
						eligible: submissions.length === 0,
						reason: submissions.length ? "EXISTING_TRIAL" : "AVAILABLE",
						job: submissions.length ? readyGuestResult(origin) : null,
						trialAllowance: { limit: 1, remaining: submissions.length ? 0 : 1, resetsAt: null },
						claimedDraft: submissions.length
							? null
							: {
									sourceAssetId: "fixture-asset-1",
									prompt: completions.at(-1)?.prompt,
									productKey: PRODUCT_KEY,
									skuKey: SKU_KEY,
									aspectRatio: "auto",
								},
					},
				},
			});
		}
		if (
			pathname === "/api/rpc/media/submitGuestGeneration" ||
			pathname === "/api/rpc/media/getGuestJob"
		) {
			if (pathname.endsWith("submitGuestGeneration")) {
				submitCookie = (await request.headerValue("cookie")) ?? "";
				submissions.push(request.postDataJSON().json);
			}
			return route.fulfill({
				json: {
					json: readyGuestResult(origin),
				},
			});
		}
		if (pathname === "/__guest-inline-result.png") {
			return route.fulfill({
				contentType: "image/png",
				body: Buffer.from(ONE_PIXEL_PNG, "base64"),
			});
		}
		// The local Next development overlay resolves source frames through this
		// exact diagnostic endpoint. Other non-GET requests remain blocked below.
		if (pathname === "/__nextjs_original-stack-frames" && method === "POST")
			return route.continue();
		if (!["GET", "HEAD"].includes(method)) unexpectedMutations.push(`${method} ${pathname}`);
		// Never let an unexpected API call create an account, job, payment, or provider task.
		if (pathname.startsWith("/api/") || !["GET", "HEAD"].includes(method)) {
			return route.fulfill({ status: 503, json: { message: "UNCONFIGURED_BROWSER_FIXTURE" } });
		}
		return route.continue();
	});
	return {
		uploadMetadata,
		uploads,

		completions,
		submissions,
		beforeSubmitReads,
		get submitCookie() {
			return submitCookie;
		},
		navigations,
		events,
		unexpectedMutations,
		releasePreparation: (session: number) => gates.get(session)?.resolve(),
		releaseAll: () => {
			for (const gate of gates.values()) gate.resolve();
		},
	};
}

async function openComposer(page: Page, pathname = "/create", locale?: "en" | "es") {
	const query = new URLSearchParams({ mode: "image", model: PRODUCT_KEY });
	if (locale) query.set("lang", locale);
	await page.goto(`${pathname}?${query}`, { waitUntil: "domcontentloaded" });
	await expect(page.locator('[data-test="landing-model-trigger"]')).toContainText(
		"Nano Banana 2 Lite",
	);
	await expect(page.locator('[data-test="landing-stage"]')).toHaveAttribute("data-stage", "ready");
}

async function expectInlineResult(
	page: Page,
	fixture: Awaited<ReturnType<typeof installGuestBoundaries>>,
	pathname: string,
) {
	await expect(
		page.locator('[data-test="landing-guest-trial"] #guest-result-region img'),
	).toBeVisible();
	expect(new URL(page.url()).pathname).toBe(pathname);
	expect(fixture.navigations.every((path) => path === pathname)).toBe(true);
	expect(fixture.submissions).toHaveLength(1);
	expect(fixture.submissions[0]?.prompt).toBe(fixture.completions.at(-1)?.prompt);
	await expect(page.getByRole("button", { name: "Start my image edit" })).toHaveCount(0);
	await test.info().attach(`inline-guest-${pathname === "/" ? "home" : "create"}`, {
		body: await page.locator('[data-test="landing-guest-trial"]').screenshot(),
		contentType: "image/png",
	});
}

function pngFile(name: string) {
	return { name, mimeType: "image/png", buffer: Buffer.from(ONE_PIXEL_PNG, "base64") };
}

async function coloredPng(page: Page, name: string) {
	const base64 = await page.evaluate(() => {
		const canvas = document.createElement("canvas");
		canvas.width = 2;
		canvas.height = 2;
		const context = canvas.getContext("2d");
		if (!context) throw new Error("BROWSER_CANVAS_REQUIRED");
		context.fillStyle = "#3165cd";
		context.fillRect(0, 0, 2, 2);
		return canvas.toDataURL("image/png").split(",")[1]!;
	});
	return { name, mimeType: "image/png", buffer: Buffer.from(base64, "base64") };
}

function hash(bytes: Buffer) {
	return createHash("sha256").update(bytes).digest("hex");
}

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((complete) => {
		resolve = complete;
	});
	return { promise, resolve };
}

function readyGuestResult(origin: string) {
	return {
		jobId: "fixture-guest-job",
		stage: "READY",
		resultAssetId: "fixture-result",
		previewUrl: `${origin}/__guest-inline-result.png`,
		projectedDispatchAt: new Date().toISOString(),
		estimateExpiresAt: new Date(Date.now() + 60_000).toISOString(),
		resultExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
		watermarked: true,
		trialConsumed: true,
		linkReady: true,
	};
}
