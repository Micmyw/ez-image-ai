import { createHash } from "node:crypto";

import { expect, test } from "@playwright/test";
import { growthAnalyticsEventSchema } from "@repo/utils/lib/growth-analytics";
import pg from "pg";

import { captureConsentedGrowthEvents } from "./growth-events";

const pool = new pg.Pool({ connectionString: requiredEnvironment("TEST_DATABASE_URL") });

const runId = requiredEnvironment("E2E_RUN_ID");
const fundedEmail = `media-e2e-funded-${runId}@example.test`;
const emptyEmail = `media-e2e-empty-${runId}@example.test`;

if (process.env.E2E_TEST_MEDIA_ADAPTERS !== "true") {
	throw new Error("E2E_TEST_MEDIA_ADAPTERS=true is required; core scenarios never skip");
}

test.describe("creator workspace through real oRPC, database, storage, and local Outbox pump", () => {
	test.describe.configure({ timeout: 90_000 });
	test.afterAll(async () => pool.end());

	test("direct image library pages reuse the editor account and still require a login", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 1000 });
		const reads: string[] = [];
		page.on("request", (request) => {
			const path = new URL(request.url()).pathname;
			if (
				path === "/api/auth/get-session" ||
				/\/(?:getCreditAccount|availability|unreadCount|listPurchases|organization\/list)$/.test(
					path,
				)
			)
				reads.push(path);
		});
		for (const [path, endpoint] of [
			["/assets", "listAssets"],
			["/edits", "listEditSessions"],
			["/history", "listJobs"],
		] as const) {
			const response = page.waitForResponse(
				(request) => new URL(request.url()).pathname === "/api/rpc/media/" + endpoint,
			);
			await page.goto(path);
			expect((await response).ok()).toBe(true);
			await expect(page.locator('[data-test="header-credits"]')).toContainText(/\d/);
			await expect(page.locator(".studio-sidebar")).toBeVisible();
			await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
		}
		expect(reads).toEqual([]);
		await page.context().clearCookies();
		for (const path of ["/assets", "/edits/private", "/history/private"]) {
			await page.goto(path);
			await expect(page).toHaveURL(/\/login(?:\?|$)/);
			await expect(page.locator('[data-test="header-credits"]')).toHaveCount(0);
		}
	});

	test("history filters only request the selected list and keep the URL and account", async ({
		page,
	}) => {
		const renders: string[] = [];
		const filters: string[] = [];
		page.on("request", (request) => {
			const path = new URL(request.url()).pathname;
			if (path === "/history" && (request.isNavigationRequest() || request.headers().rsc))
				renders.push(path);
			if (path === "/api/rpc/media/listJobs")
				filters.push(request.postDataJSON().json.status ?? "all");
		});
		const nextList = () => page.waitForResponse((r) => r.url().endsWith("/api/rpc/media/listJobs"));
		const initial = nextList();
		await page.goto("/history?full=true&status=unknown#saved");
		expect((await initial).ok()).toBe(true);
		const filter = page.locator("select").filter({ has: page.locator('option[value="active"]') });
		await expect(filter).toHaveValue("all");
		const response = nextList();
		await filter.selectOption("succeeded");
		expect((await response).ok()).toBe(true);
		await expect(page).toHaveURL(/\/history\?full=true&status=succeeded#saved$/);
		await expect(filter).toHaveValue("succeeded");
		await filter.selectOption("all");
		await expect(page).toHaveURL(/\/history\?full=true#saved$/);
		await expect(filter).toHaveValue("all");
		expect(filters).toEqual(["all", "succeeded"]);
		expect(renders).toEqual(["/history"]);
	});

	test("opening history from a GTA image editor keeps the current workspace mounted", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1440, height: 1000 });
		await page.goto("/gta-6-wallpaper");
		const editor = page.locator("#registered-generator");
		await expect(editor).toHaveAttribute("data-editor-ready", "true");
		const original = await editor.elementHandle();
		const address = page.url();
		await page.locator('.studio-sidebar a[href="/history"]').click();
		await expect(page.locator(".studio-panel")).toBeVisible();
		await expect(page).toHaveURL(address);
		await page.keyboard.press("Escape");
		await expect(page.locator(".studio-panel")).toBeHidden();
		expect(await original.evaluate((node) => node.isConnected)).toBe(true);
	});

	test("resumes the owner draft and removes the pointer without rendering the editor twice", async ({
		page,
	}) => {
		await page.goto("/create");
		const prompt = page.getByRole("textbox", { name: /edit instruction|image prompt/i });
		await expect(page.locator("#registered-generator")).toHaveAttribute(
			"data-editor-ready",
			"true",
		);
		const text = "Add a blue ribbon above the basket";
		await prompt.fill(text);
		await expect
			.poll(() =>
				page.evaluate(() => {
					const key = sessionStorage.getItem("ezpic.workspace-draft-return.v1");
					return key ? sessionStorage.getItem(key) : null;
				}),
			)
			.toContain(text);
		const renders: string[] = [];
		page.on("request", (request) => {
			const url = new URL(request.url());
			if (url.pathname !== "/create") return;
			const headers = request.headers();
			// A dev-server module rebuild can refresh the previous document.
			// Count all navigations and every application-initiated RSC read.
			if (
				request.isNavigationRequest() ||
				(headers.rsc === "1" && headers["next-hmr-refresh"] !== "1")
			)
				renders.push(url.pathname);
		});
		await page.goto("/create?resume=workspace&lang=en#image-editor");
		await expect(page).toHaveURL(/\/create\?lang=en#image-editor$/);
		await expect(prompt).toHaveValue(text);
		await expect(page.locator("#registered-generator")).toHaveAttribute(
			"data-editor-ready",
			"true",
		);
		expect(renders).toEqual(["/create"]);
	});

	test("recent images and history share progress and stop on a denied read until retry", async ({
		page,
	}, testInfo) => {
		// Give this account its own real local job even when this test runs alone.
		const prompt = marker("recent", "A silver bottle in morning light", testInfo.retry);
		await createScenario(page, prompt);
		await waitForJob(prompt, "SUCCEEDED");
		// A short phone viewport keeps the entire queue outside the prefetch margin.
		await page.setViewportSize({ width: 390, height: 320 });
		const job = {
			id: "shared-progress",
			productKey: "image-gpt-image-2",
			skuKey: "gpt-image-2-1k",
			aspectRatio: "1:1",
			version: 1,
			status: "PROVIDER_RUNNING",
			creditsReserved: "5",
			creditsCharged: "0",
			creditsReleased: "0",
			fundingSource: "CREDITS",
			outputCount: 0,
			createdAt: new Date().toISOString(),
		};
		const batches: string[][] = [];
		const previews: string[] = [];
		const draftReads: string[] = [];
		const pending = { ...job, id: "pending-progress" };
		const done = { ...job, version: 2, status: "SUCCEEDED", creditsCharged: "5", outputCount: 1 };
		let pages = 0;
		let retry = false;
		page.on("request", (request) => {
			if (request.url().endsWith("/media/getJob")) previews.push(request.url());
			if (/\/media\/(?:createQuote|saveReferencePrompt)$/.test(request.url()))
				draftReads.push(request.url());
		});
		await page.route("**/api/rpc/media/listJobs", (route) => {
			const { jobIds } = route.request().postDataJSON().json;
			if (!jobIds) {
				pages++;
				const items = retry ? [done] : [job, pending];
				return route.fulfill({ json: { json: { items, nextCursor: null } } });
			}
			batches.push(jobIds);
			if (batches.length === 1)
				return route.fulfill({ json: { json: { items: [done, pending] } } });
			return route.fulfill({
				status: 401,
				json: {
					json: { defined: false, code: "UNAUTHORIZED", status: 401, message: "Unauthorized" },
				},
			});
		});
		await page.goto("/create");
		await expect(page.locator("#registered-generator")).toHaveAttribute(
			"data-editor-ready",
			"true",
		);
		await expect(page.locator("#generation-prompt")).toHaveValue(prompt);
		const queue = page.getByRole("region", { name: "Recent registered edits" });
		const distance = await queue.evaluate(async (node) => {
			await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			return node.getBoundingClientRect().top - window.innerHeight;
		});
		expect(distance).toBeGreaterThan(240);
		expect(pages).toBe(0);
		await queue.evaluate((node) => node.scrollIntoView({ block: "center" }));
		const recent = page.locator(".studio-recent button").first();
		await expect(recent).toContainText("Creating");
		expect(pages).toBe(1);
		await page.setViewportSize({ width: 1440, height: 1000 });
		await recent.scrollIntoViewIfNeeded();
		await page.locator('.studio-sidebar a[href="/history"]').click();
		const row = page.locator('.studio-panel a[href="/history/shared-progress"]');
		await expect(row).toContainText("Creating");
		await expect(recent).toContainText("Ready", { timeout: 10_000 });
		await expect(row).toContainText("Ready");
		expect(batches).toEqual([[job.id, pending.id]]);
		const alert = page.locator('.studio-panel [role="alert"]');
		await expect(alert).toBeVisible({ timeout: 10_000 });
		await expect(recent).toHaveCount(0);
		await expect(row).toHaveCount(0);
		expect(batches).toEqual([[job.id, pending.id], [pending.id]]);
		expect(pages).toBe(2);
		// The restored submission is editable, but reopening it must not
		// automatically send the same prompt for moderation or capture again.
		expect(draftReads).toEqual([]);
		retry = true;
		await alert.getByRole("button").click();
		await expect(row).toContainText("Ready");
		expect(pages).toBe(3);
		expect(previews).toEqual([]);
	});

	test("shows provider rejection credit policy before a mobile credit submission", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto("/create?model=image-nano-banana-2-lite");
		const submit = page.locator('[data-test="generation-submit"]');
		await expect(submit).toContainText("5 credits", { timeout: 30_000 });
		const disclosure = page.locator("details").filter({
			has: page.getByText("Provider content rejections after submission can still cost credits.", {
				exact: true,
			}),
		});
		const summary = disclosure.locator("summary");
		await expect(summary).toBeVisible();
		const details = disclosure.getByText(/technical safety-check failures cost no credits/i);
		await expect(details).toBeHidden();
		await summary.focus();
		await summary.press("Enter");
		await expect(details).toBeVisible();
	});

	test("translated button text survives generation and download loading states", async ({
		page,
	}, testInfo) => {
		const failures: string[] = [];
		page.on("pageerror", (error) => failures.push(error.message));
		const prompt = marker(
			"translated-button",
			"Keep the product on a blue background",
			testInfo.retry,
		);
		await openCreator(page, prompt, fundedEmail);
		const submit = page.locator('[data-test="generation-submit"]');
		await replaceTextLikeBrowserTranslation(submit);
		await submit.click();
		await waitForJob(prompt, "SUCCEEDED");
		const downloadButton = page.getByRole("button", { name: "Download", exact: true });
		await expect(downloadButton).toBeEnabled({ timeout: 30_000 });
		await replaceTextLikeBrowserTranslation(downloadButton);
		const download = page.waitForEvent("download");
		await downloadButton.click();
		expect((await download).suggestedFilename()).toBeTruthy();
		await expect(downloadButton).toBeEnabled();
		expect(failures).toEqual([]);
		await page
			.locator("section[aria-live='polite']")
			.filter({ has: downloadButton })
			.screenshot({
				path: testInfo.outputPath("translated-generation-result.png"),
			});
	});

	test("generated preview remains visible when the original reference access fails", async ({
		page,
	}, testInfo) => {
		const prompt = marker("output-first", "Keep the product on a warm background", testInfo.retry);
		const jobId = await createScenario(page, prompt);
		await waitForJob(prompt, "SUCCEEDED");
		const source = (
			await rows<{ assetId: string }>(
				'SELECT "assetId" FROM generation_job_asset WHERE "jobId"=$1 AND role=\'INPUT\'',
				[jobId],
			)
		)[0]!;
		await page.route("**/api/rpc/media/getAssetAccessUrl**", async (route) => {
			const request = route.request();
			if (decodeURIComponent(request.url() + (request.postData() ?? "")).includes(source.assetId))
				await route.abort();
			else await route.continue();
		});
		await page.goto(`/create?job=${jobId}`);
		const output = page.getByRole("img", { name: "Generated image", exact: true });
		await expect(output).toBeVisible({ timeout: 30_000 });
		await expect
			.poll(() => output.evaluate((image) => (image as HTMLImageElement).naturalWidth))
			.toBeGreaterThan(0);
		await expect(page.getByRole("button", { name: "Download", exact: true })).toBeEnabled();
		await page
			.locator("section[aria-live='polite']")
			.filter({ has: output })
			.screenshot({
				path: testInfo.outputPath("output-without-original.png"),
			});
	});

	test("approved images are visible and downloadable before background credit settlement", async ({
		page,
	}, testInfo) => {
		const paths: string[] = [];
		const details: boolean[] = [];
		const previews: Promise<boolean[]>[] = [];
		page.on("response", (response) => {
			if (new URL(response.url()).pathname.endsWith("/media/getJob") && response.ok())
				previews.push(
					response
						.json()
						.then(({ json }) => json.assets.map((asset: { preview: unknown }) => !!asset.preview)),
				);
		});
		let recentReads = 0;
		page.on("request", (request) => {
			const path = new URL(request.url()).pathname;
			paths.push(path);
			if (path.endsWith("/media/listJobs") && request.postDataJSON().json.recent) recentReads++;
			if (path.endsWith("/media/getJob"))
				details.push(request.postDataJSON().json.knownInput === true);
		});
		const prompt = marker(
			"settlement-delay",
			"A ceramic vase in warm afternoon light",
			testInfo.retry,
		);
		const owner = await userByEmail(fundedEmail);
		const hasJobs = await count('SELECT count(*) FROM generation_job WHERE "ownerId"=$1', [
			owner.id,
		]);
		const jobId = await createScenario(page, prompt);
		const approvedImage = page.getByRole("img", { name: "Edited result image", exact: true });
		await expectApprovedPreviewInView(approvedImage);
		await expect(page.getByRole("button", { name: "Download", exact: true })).toBeEnabled();
		await expect(page.getByText(/credits are being settled in the background/i)).toBeVisible();
		expect(paths.filter((path) => path.endsWith("/media/getAssetAccessUrl"))).toHaveLength(1);
		expect(paths).not.toContain("/api/auth/get-session");
		expect(paths).not.toContain("/api/rpc/notifications/unreadCount");
		expect(paths).not.toContain("/api/rpc/payments/listPurchases");
		await page
			.getByRole("region", { name: "Recent registered edits" })
			.evaluate((node) => node.scrollIntoView());
		await expect(page.locator(".studio-recent button").first()).toHaveAttribute(
			"aria-current",
			"true",
		);
		expect(recentReads).toBe(hasJobs ? 1 : 0);
		expect(paths).not.toContain("/api/auth/organization/list");
		expect(
			(await rows<{ status: string }>("SELECT status FROM generation_job WHERE id=$1", [jobId]))[0]
				?.status,
		).toBe("FINALIZING");
		expect((await reservationFor(jobId)).settledAmount).toBe("0");
		const download = page.waitForEvent("download");
		await page.getByRole("button", { name: "Download", exact: true }).click();
		expect((await download).suggestedFilename()).toBeTruthy();
		await page.screenshot({
			path: testInfo.outputPath("approved-before-settlement.png"),
			fullPage: false,
		});
		await expect
			.poll(async () => (await reservationFor(jobId)).status, { timeout: 45_000 })
			.toBe("SETTLED");
		await expect(page.getByText(/credits are being settled in the background/i)).toHaveCount(0);
		expect(paths).not.toContain("/api/rpc/media/saveReferencePrompt");
		expect(details[0]).toBe(false);
		expect(details.slice(1)).toContain(true);
		const signed = (await Promise.all(previews)).flat();
		expect(signed[0]).toBe(true);
		expect(signed.slice(1)).toContain(false);
		expect(signed.filter(Boolean)).toHaveLength(1);
		await expect(approvedImage).toBeVisible();
		expect(
			await approvedImage.evaluate((image) => (image as HTMLImageElement).naturalWidth),
		).toBeGreaterThan(0);
		expect(paths).not.toContain("/api/auth/organization/list");
		const menu = page.locator(".studio-sidebar").getByRole("button", { name: /personal account/i });
		await menu.click();
		await expect
			.poll(() => paths.filter((path) => path === "/api/auth/organization/list").length)
			.toBe(1);
		await page.keyboard.press("Escape");
		expect(paths).not.toContain("/api/rpc/videoV1/availability");
		await expect(page.getByRole("link", { name: /edit again/i })).toBeVisible();
		expect(await count('SELECT count(*) FROM generation_attempt WHERE "jobId"=$1', [jobId])).toBe(
			1,
		);
	});

	test("text generation uses credits, has no input binding, and can become a reference edit", async ({
		page,
	}, testInfo) => {
		const pageErrors: string[] = [];
		const accountReads: string[] = [];
		page.on("request", (request) => {
			const path = new URL(request.url()).pathname;
			if (path === "/api/auth/get-session" || path === "/api/rpc/media/getCreditAccount")
				accountReads.push(path);
		});
		page.on("pageerror", (error) => {
			pageErrors.push(`${new URL(page.url()).pathname}: ${error.message}`);
			void testInfo.attach("page-error", {
				body: error.stack ?? error.message,
				contentType: "text/plain",
			});
		});
		const prompt = marker("text-image", "A ceramic vase in warm afternoon light", testInfo.retry);
		page.on("requestfailed", (request) => {
			if (request.resourceType() === "image")
				testInfo.annotations.push({
					type: "image-load",
					description: `${new URL(request.url()).origin}: ${request.failure()?.errorText}`,
				});
		});
		await page.goto("/models/gpt-image-2");
		// Role queries exclude the hidden placeholder retained during streamed hydration.
		await expect(page.getByRole("button", { name: /^Model: / })).toContainText("GPT Image 2", {
			timeout: 30_000,
		});
		await expect(page.locator('[data-test="generation-submit"]')).toHaveAccessibleName(
			"Generate image 5 credits",
		);
		// The shell and the streamed editor must hydrate from the same account snapshot.
		await expect(page.locator("#registered-generator")).toHaveAttribute(
			"data-editor-ready",
			"true",
		);
		expect(pageErrors).toEqual([]);
		expect(accountReads).toEqual([]);
		await page
			.locator('[data-test="registered-generator"]')
			.getByLabel(/image prompt/i)
			.fill(prompt);
		await page.locator('[data-test="generation-submit"]').dblclick();
		const job = await waitForJob(prompt, "SUCCEEDED");
		expect(
			await count(`SELECT count(*) FROM generation_job_asset WHERE "jobId"=$1 AND role='INPUT'`, [
				job.id,
			]),
		).toBe(0);
		expect(await count(`SELECT count(*) FROM credit_reservation WHERE "jobId"=$1`, [job.id])).toBe(
			1,
		);
		const stored = (
			await rows<{
				inputSnapshot: { kind: string };
				editSessionId: string | null;
				credits: string;
			}>(
				`SELECT j."inputSnapshot", j."editSessionId", r."settledAmount"::text AS credits FROM generation_job j JOIN credit_reservation r ON r."jobId"=j.id WHERE j.id=$1`,
				[job.id],
			)
		)[0]!;
		expect(stored.inputSnapshot.kind).toBe("text-to-image");
		expect(stored.inputSnapshot).not.toHaveProperty("sourceAssetId");
		expect(stored.editSessionId).toBeNull();
		expect(stored.credits).toBe("5");
		await expectApprovedPreviewInView(page.getByRole("img", { name: /generated image/i }));
		await expect(page.getByRole("slider", { name: /compare original/i })).toHaveCount(0);
		const editAgain = page.getByRole("link", { name: /edit again/i });
		await expect(editAgain).not.toHaveAttribute("href", /parentJob=/);
		await page.screenshot({ path: testInfo.outputPath("text-result.png"), fullPage: false });
		await editAgain.click();
		await expect(page.getByRole("img", { name: /selected source image/i })).toBeVisible();
		await page.goto(`/create?reuseJob=${job.id}`);
		await expect(page.getByRole("textbox", { name: /edit instruction|image prompt/i })).toHaveValue(
			prompt,
		);
		await expect(page.getByRole("img", { name: /selected source image/i })).toHaveCount(0);
		await expect(page.locator('[data-test="generation-submit"]')).toBeEnabled();
		expect(pageErrors).toEqual([]);
	});

	test("a generation click during upload submits once with that exact reference", async ({
		page,
	}, testInfo) => {
		await page.setViewportSize({ width: 390, height: 844 });
		const prompt = marker("upload-click", "A small bouquet by the window", testInfo.retry);
		await page.goto("/create?model=image-nano-banana-2-lite");
		const submit = page.locator('[data-test="generation-submit"]');
		await expect(submit).toContainText("5 credits", { timeout: 30_000 });
		await page.getByRole("textbox", { name: /edit instruction|image prompt/i }).fill(prompt);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const submitted: string[] = [];
		let uploadedHash: string | undefined;
		let uploads = 0;
		page.on("request", (request) => {
			if (new URL(request.url()).pathname.endsWith("/media/submitGeneration"))
				submitted.push(request.postDataJSON().json.input.sourceAssetId);
		});
		await page.route("**/api/media/temporary-references", async (route) => {
			uploads++;
			uploadedHash = createHash("sha256").update(route.request().postDataBuffer()!).digest("hex");
			await gate;
			await route.continue();
		});
		const uploaded = page.waitForResponse("**/api/media/temporary-references");
		try {
			await page
				.locator('[data-test="registered-generator"] input[type="file"]')
				.setInputFiles("public/examples/case-tangerine-camera.webp");
			await expect.poll(() => uploads).toBe(1);
			await submit.dblclick();
			await expect(page.getByRole("button", { name: "Cancel edit", exact: true })).toBeVisible();
			await expect(submit).toBeDisabled();
			expect(submitted).toEqual([]);
		} finally {
			release();
		}
		expect((await uploaded).ok()).toBe(true);
		const image = page.getByRole("img", { name: "Edited result image", exact: true });
		await expectApprovedPreviewInView(image);
		const job = await waitForJob(prompt, "SUCCEEDED");
		expect(uploads).toBe(1);
		expect(submitted).toEqual([expect.any(String)]);
		// Check the immutable binding, without re-reading a response body after navigation.
		expect(
			await count(
				`SELECT count(*) FROM generation_job_asset b JOIN media_asset a ON a.id=b."assetId"
			 WHERE b."jobId"=$1 AND b.role='INPUT' AND a.id=$2 AND a.checksum=$3`,
				[job.id, submitted[0], uploadedHash],
			),
		).toBe(1);
		expect(await count('SELECT count(*) FROM generation_attempt WHERE "jobId"=$1', [job.id])).toBe(
			1,
		);
		expect(await reservationFor(job.id)).toMatchObject({
			status: "SETTLED",
			settledAmount: job.creditsReserved,
		});
	});

	test("a failed upload clears the generation click and blocks submission through retry", async ({
		page,
	}) => {
		await page.goto("/create?model=image-nano-banana-2-lite");
		await expect(page.getByRole("button", { name: /^Model: / })).toContainText(
			"Nano Banana 2 Lite",
			{ timeout: 30_000 },
		);
		await expect(page.locator('[data-test="generation-submit"]')).toContainText("5 credits", {
			timeout: 30_000,
		});
		await page
			.getByRole("textbox", { name: /edit instruction|image prompt/i })
			.fill("A ceramic vase in soft daylight");
		const review = page.locator('[data-test="generation-submit"]');
		await expect(review).toBeEnabled({ timeout: 30_000 });
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let attempts = 0;
		let submissions = 0;
		page.on("request", (request) => {
			if (new URL(request.url()).pathname.endsWith("/media/submitGeneration")) submissions++;
		});
		await page.route("**/api/media/temporary-references", async (route) => {
			attempts++;
			await gate;
			await route.fulfill({ status: 503, contentType: "application/json", body: "{}" });
		});
		try {
			await page.locator('[data-test="registered-generator"] input[type="file"]').setInputFiles({
				name: "pending-reference.png",
				mimeType: "image/png",
				buffer: Buffer.from(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
					"base64",
				),
			});
			await expect(page.getByText("pending-reference.png")).toBeAttached();
			const preview = page.getByRole("img", { name: "Selected source image", exact: true });
			await expect(preview).toBeVisible();
			await expect(preview).toHaveAttribute("src", /^blob:/);
			await expect
				.poll(() => preview.evaluate((image) => (image as HTMLImageElement).naturalWidth))
				.toBeGreaterThan(0);
			await review.click();
			await expect(page.getByRole("button", { name: "Cancel edit", exact: true })).toBeVisible();
			await expect(review).toBeDisabled();
		} finally {
			release();
		}
		await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
		await expect(
			page.getByRole("img", { name: "Selected source image", exact: true }),
		).toBeVisible();
		await expect(review).toBeDisabled();
		await page.getByRole("button", { name: "Retry", exact: true }).click();
		await expect.poll(() => attempts).toBe(2);
		await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
		await expect(review).toBeDisabled();
		await page.getByRole("button", { name: "Remove", exact: true }).click();
		expect(submissions).toBe(0);
		await expect(page.getByRole("img", { name: "Selected source image", exact: true })).toHaveCount(
			0,
		);
		await expect(review).toBeEnabled();
	});

	test("upload preview ignores removed completions and observes only the replacement review", async ({
		page,
	}) => {
		await page.goto("/create?model=image-nano-banana-2-lite");
		await expect(page.getByRole("button", { name: /^Model: / })).toContainText(
			"Nano Banana 2 Lite",
			{ timeout: 30_000 },
		);
		await expect(page.locator('[data-test="generation-submit"]')).toContainText("5 credits", {
			timeout: 30_000,
		});
		await page
			.getByRole("textbox", { name: /edit instruction|image prompt/i })
			.fill("A ceramic vase in soft daylight");
		const review = page.locator('[data-test="generation-submit"]');
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let uploads = 0;
		let firstCompleted = false;
		const accesses: string[] = [];
		const reviewRequests: Array<{ assetId: string; token: string }> = [];
		const replacementAssetId = "0f447af8-8cf3-4a79-83dd-c9c831e2c732";
		page.on("request", (request) => {
			// Quote preparation may run before Generate; paid submission and asset access may not.
			if (/getAssetAccessUrl|submitGeneration/.test(request.url())) accesses.push(request.url());
		});
		await page.route("**/api/rpc/media/getTemporaryReferenceStatus**", async (route) => {
			reviewRequests.push(route.request().postDataJSON().json);
			await route.fulfill({ json: { json: { status: "APPROVED", moderationReason: null } } });
		});
		await page.route("**/api/media/temporary-references", async (route) => {
			const sequence = ++uploads;
			if (sequence === 1) await gate;
			try {
				await route.fulfill({
					json: {
						assetId: sequence === 1 ? "0f447af8-8cf3-4a79-83dd-c9c831e2c731" : replacementAssetId,
						token: `receipt-${sequence}`,
						expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
					},
				});
			} finally {
				if (sequence === 1) firstCompleted = true;
			}
		});
		const preview = page.getByRole("img", { name: "Selected source image", exact: true });
		try {
			await page
				.locator('[data-test="registered-generator"] input[type="file"]')
				.setInputFiles("public/examples/case-tangerine-camera.webp");
			await expect(preview).toBeVisible();
			await expect.poll(() => uploads).toBe(1);
			const removedUrl = await preview.getAttribute("src");
			await review.click();
			await expect(page.getByRole("button", { name: "Cancel edit", exact: true })).toBeVisible();
			await page.getByRole("button", { name: "Remove source", exact: true }).click();
			await expect(preview).toHaveCount(0);
			await page
				.locator('[data-test="registered-generator"] input[type="file"]')
				.setInputFiles("public/examples/case-tangerine-camera.webp");
			await expect(page.getByText("Source image ready", { exact: true })).toBeVisible();
			const replacementUrl = await preview.getAttribute("src");
			expect(replacementUrl).not.toBe(removedUrl);
			release();
			await expect.poll(() => firstCompleted).toBe(true);
			await expect(preview).toHaveAttribute("src", replacementUrl!);
			await expect(review).toBeEnabled();
			expect(reviewRequests.length).toBeGreaterThan(0);
			expect(reviewRequests).toEqual(
				reviewRequests.map(() => ({ assetId: replacementAssetId, token: "receipt-2" })),
			);
			expect(accesses).toEqual([]);
			await expect
				.poll(() =>
					page.evaluate(async (url) => {
						try {
							await fetch(url);
							return false;
						} catch {
							return true;
						}
					}, removedUrl!),
				)
				.toBe(true);
		} finally {
			release();
		}
	});

	test("upload preview restores readiness when switching cached library sources", async ({
		page,
	}) => {
		await page.goto("/create?model=image-nano-banana-2-lite");
		await expect(page.getByRole("button", { name: /^Model: / })).toContainText(
			"Nano Banana 2 Lite",
			{ timeout: 30_000 },
		);
		await expect(page.locator('[data-test="generation-submit"]')).toContainText("5 credits", {
			timeout: 30_000,
		});
		await page
			.getByRole("textbox", { name: /edit instruction|image prompt/i })
			.fill("A ceramic vase in soft daylight");
		const review = page.locator('[data-test="generation-submit"]');
		await expect(review).toBeEnabled();
		await page.route("**/api/rpc/media/getAssetAccessUrl**", (route) =>
			route.fulfill({
				json: {
					json: {
						url: `${new URL(page.url()).origin}/examples/case-tangerine-camera.webp?asset=${route.request().postDataJSON().json.assetId}`,
						expiresAt: "2099-01-01T00:00:00Z",
					},
				},
			}),
		);
		for (const assetId of ["library-a", "library-b", "library-a"]) {
			// Assets uses this event to select a source without replacing the editor.
			await page.evaluate(
				(id) =>
					window.dispatchEvent(
						new CustomEvent("ezpic:studio-asset-selected", { detail: { assetId: id } }),
					),
				assetId,
			);
			await expect(
				page.getByRole("img", { name: "Selected source image", exact: true }),
			).toHaveAttribute("src", new RegExp(`asset=${assetId}$`));
			await expect(review).toBeEnabled();
		}
	});

	for (const { width, verdict } of [
		{ width: 1280, verdict: "APPROVED" },
		{ width: 1280, verdict: "REJECTED" },
		{ width: 390, verdict: "REJECTED" },
		{ width: 320, verdict: "REJECTED" },
	] as const) {
		test(`upload preview observes pending review then ${verdict.toLowerCase()} at ${width}px`, async ({
			page,
		}, testInfo) => {
			await page.setViewportSize({ width, height: 900 });
			await page.goto("/create?model=image-nano-banana-2-lite");
			await expect(page.getByRole("button", { name: /^Model: / })).toContainText(
				"Nano Banana 2 Lite",
				{ timeout: 30_000 },
			);
			await expect(page.locator('[data-test="generation-submit"]')).toContainText("5 credits", {
				timeout: 30_000,
			});
			await page
				.getByRole("textbox", { name: /edit instruction|image prompt/i })
				.fill("A ceramic vase in soft daylight");
			const review = page.locator('[data-test="generation-submit"]');
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const unexpectedRequests: string[] = [];
			const reviewRequests: Array<{ assetId: string; token: string }> = [];
			let reviewStatus: "PENDING" | "APPROVED" | "REJECTED" = "PENDING";
			const receipt = {
				assetId: "0f447af8-8cf3-4a79-83dd-c9c831e2c735",
				token: "receipt",
				expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
			};
			const replacementReceipt = {
				...receipt,
				assetId: "16c9279d-9ac7-4166-9fdd-89bb8d3d2cb2",
				token: "replacement-receipt",
			};
			let uploadReceipt = receipt;
			page.on("request", (request) => {
				if (/getAssetAccessUrl|submitGeneration/.test(request.url()))
					unexpectedRequests.push(request.url());
			});
			await page.route("**/api/rpc/media/getTemporaryReferenceStatus**", async (route) => {
				reviewRequests.push(route.request().postDataJSON().json);
				await route.fulfill({
					json: {
						json: {
							status: reviewStatus,
							moderationReason: reviewStatus === "REJECTED" ? "restrictedContent" : null,
						},
					},
				});
			});
			await page.route("**/api/media/temporary-references", async (route) => {
				await gate;
				await route.fulfill({ json: uploadReceipt });
			});
			try {
				await page
					.locator('[data-test="registered-generator"] input[type="file"]')
					.setInputFiles("public/examples/case-tangerine-camera.webp");
				const preview = page.getByRole("img", { name: "Selected source image", exact: true });
				await expect(preview).toBeVisible();
				await expect(preview).toHaveAttribute("src", /^blob:/);
				await expect
					.poll(() => preview.evaluate((image) => (image as HTMLImageElement).naturalWidth))
					.toBeGreaterThan(0);
				const localUrl = await preview.getAttribute("src");
				const [photoBox, promptBox] = await Promise.all([
					page.locator(".composer-reference-image").boundingBox(),
					page.locator("#generation-prompt").boundingBox(),
				]);
				expect(Math.abs(photoBox!.y - promptBox!.y)).toBeLessThan(1);
				expect(Math.abs(photoBox!.height - promptBox!.height)).toBeLessThan(1);
				await review.click();
				const cancel = page.getByRole("button", { name: "Cancel edit", exact: true });
				await expect(cancel).toBeVisible();
				if (width === 390)
					await page
						.getByRole("textbox", { name: /edit instruction|image prompt/i })
						.fill("Changed after the click");
				else await cancel.click();
				await expect(cancel).toBeHidden();
				await expect(review).toBeEnabled();
				release();
				await expect(page.getByText("Uploaded · checking image…", { exact: true })).toBeVisible();
				await expect.poll(() => reviewRequests.length).toBeGreaterThan(0);
				// A cancelled click cannot submit when the receipt arrives.
				await expect(review).toBeEnabled();
				await expect(preview).toHaveAttribute("src", localUrl!);
				reviewStatus = verdict;
				if (verdict === "APPROVED") {
					await expect(page.getByText("Source image ready", { exact: true })).toBeVisible();
					await expect(review).toBeEnabled();
					await expect(preview).toHaveAttribute("src", localUrl!);
				} else {
					const notice = page.locator('[data-test="content-safety-notice"]');
					await expect(
						notice.getByRole("heading", { name: "Please choose another image", exact: true }),
					).toBeVisible();
					await expect(
						notice.getByRole("button", { name: "Choose another image", exact: true }),
					).toBeEnabled();
					await expect(notice.getByRole("button", { name: "Portrait Packs" })).toHaveCount(0);
					await expect(notice.getByRole("button", { name: "Try an outfit portrait" })).toHaveCount(
						0,
					);
					await expect(
						page.getByRole("dialog", { name: "Want to open a portrait pack?" }),
					).toBeHidden();
					await expect(notice).toContainText(
						"The safety check flagged content restricted by our policy.",
					);
					await expect(notice).toContainText("No generation credits were charged.");
					expect(
						await notice.evaluate((element) => {
							const grid = element.closest(".studio-prompt")!;
							return (
								element.clientWidth >= grid.clientWidth - 3 &&
								element.scrollWidth <= element.clientWidth
							);
						}),
					).toBe(true);
					await expect(review).toBeDisabled();
					await expect(preview).toHaveCount(0);
				}
				expect(reviewRequests.length).toBeGreaterThanOrEqual(2);
				expect(reviewRequests).toEqual(
					reviewRequests.map(() => ({ assetId: receipt.assetId, token: receipt.token })),
				);
				expect(unexpectedRequests).toEqual([]);
				expect(
					await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
				).toBe(true);
				await page
					.locator('[data-test="registered-generator"]')
					.screenshot({ path: testInfo.outputPath("temporary-upload-preview.png") });
				if (verdict === "REJECTED") {
					const replace = page.getByRole("button", { name: "Choose another image", exact: true });
					const openPicker = async () => {
						const choosing = page.waitForEvent("filechooser");
						await replace.click();
						return choosing;
					};
					if (width === 320) {
						expect(
							await replace.evaluate((button) => {
								const box = button.getBoundingClientRect();
								return button.contains(
									document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2),
								);
							}),
						).toBe(true);
						await (await openPicker()).setFiles([]);
						await expect(replace).toBeVisible();
						await expect(review).toBeDisabled();
						await expect(preview).toHaveCount(0);
					}
					const picker = await openPicker();
					await expect(review).toBeDisabled();
					reviewStatus = "APPROVED";
					uploadReceipt = replacementReceipt;
					await picker.setFiles("public/examples/case-cobalt-product.webp");
					await expect(page.getByText("Source image ready", { exact: true })).toBeVisible();
					await expect(preview).toBeVisible();
					await expect(preview).not.toHaveAttribute("src", localUrl!);
					expect(reviewRequests.at(-1)).toEqual({
						assetId: replacementReceipt.assetId,
						token: replacementReceipt.token,
					});
					await expect(review).toBeEnabled();
					expect(unexpectedRequests).toEqual([]);
				} else {
					await page.getByRole("button", { name: "Remove source", exact: true }).click();
					await expect(preview).toHaveCount(0);
				}
				await expect(page.locator('[data-test="content-safety-notice"]')).toBeHidden();
				await expect
					.poll(() =>
						page.evaluate(async (url) => {
							try {
								await fetch(url);
								return false;
							} catch {
								return true;
							}
						}, localUrl!),
					)
					.toBe(true);
			} finally {
				release();
			}
		});
	}

	test("the result panel alone follows a pending and approved input until its binding disappears", async ({
		page,
	}) => {
		const prompt = "A basket of apricots in morning light";
		const receipt = { assetId: "96c9279d-9ac7-4166-9fdd-89bb8d3d2cb2", token: "test-receipt" };
		const expiresAt = new Date(Date.now() + 600_000).toISOString();
		const { id: ownerId } = await userByEmail(fundedEmail);
		const job = {
			id: "shared-review",
			status: "RESERVED",
			version: 0,
			createdAt: new Date().toISOString(),
			fundingSource: "CREDITS",
			creditsReserved: "5",
			imagePassUnits: 0,
		};
		const quote = { id: "test-quote", productKey: "image-gpt-image-2", credits: "5", expiresAt };
		let firstContact: "events" | "detail" | undefined;
		await page.routeWebSocket(/\/api\/media\/jobs\/shared-review\/events/, (socket) => {
			firstContact ??= "events";
			// Even a healthy socket can miss an event. Only the independent poll
			// can pick up the new decision in this case.
			const ticket = { jobId: job.id, protocol: 2, latest: null, expiresAt: Date.now() + 60_000 };
			socket.onMessage((data) => {
				const { type, nonce } = JSON.parse(String(data));
				if (type === "heartbeat")
					socket.send(
						JSON.stringify({ ...ticket, type, nonce, expiresInMs: ticket.expiresAt - Date.now() }),
					);
			});
			socket.send(JSON.stringify({ ...ticket, type: "ready", expiresInMs: 60_000 }));
		});
		let following = 0;
		let ready = false;
		let bound = true;
		const approved = {
			id: receipt.assetId,
			kind: "INPUT",
			mimeType: "image/webp",
			visibleUntil: Date.parse(expiresAt),
		};
		const checks: unknown[] = [];
		await page.route("**/api/media/temporary-references", (route) =>
			route.fulfill({ json: { ...receipt, expiresAt } }),
		);
		await page.route("**/api/rpc/media/getTemporaryReferenceStatus", (route) => {
			checks.push(route.request().postDataJSON().json);
			return route.fulfill({
				json: { json: { status: ready ? "APPROVED" : "PENDING", moderationReason: null } },
			});
		});
		await page.route("**/api/rpc/media/createQuote", (route) =>
			route.fulfill({ json: { json: quote } }),
		);
		await page.route("**/api/rpc/media/submitGeneration", (route) =>
			route.fulfill({
				json: {
					json: {
						job,
						quote,
						replayed: false,
						progress: {
							ownerId,
							observedAt: Date.now(),
							eventsEnabled: true,
							inputReferenceState: "VERIFYING",
						},
					},
				},
			}),
		);
		await page.route("**/api/rpc/media/getJob", (route) => {
			firstContact ??= "detail";
			const { knownInput } = route.request().postDataJSON().json;
			if (knownInput) following++;
			return route.fulfill({
				json: {
					json: {
						...job,
						eventsEnabled: true,
						version: ready ? 2 : 1,
						productKey: quote.productKey,
						...(!knownInput && {
							skuKey: "gpt-image-2-1k",
							aspectRatio: "1:1",
							input: { kind: "image-to-image", prompt, sourceAssetId: receipt.assetId },
						}),
						inputReferenceState: ready ? "READY" : "VERIFYING",
						creditsReserved: "5",
						creditsCharged: "0",
						creditsReleased: "0",
						inputAssets: ready && bound ? [approved] : [],
						assets: [],
					},
				},
			});
		});
		await page.goto("/create");
		await expectDefaultLiteModel(page);
		await page.getByRole("textbox", { name: /edit instruction|image prompt/i }).fill(prompt);
		await page
			.locator('[data-test="registered-generator"] input[type="file"]')
			.setInputFiles("public/examples/case-tangerine-camera.webp");
		await expect(page.getByText("Uploaded · checking image…", { exact: true })).toBeVisible();
		await page.locator('[data-test="generation-submit"]').click();
		await expect(
			page.getByRole("heading", { name: "Checking your reference image" }),
		).toBeVisible();
		await expect.poll(() => firstContact).toBe("events");
		const before = checks.length;
		// Let two real job polling cycles complete without a parallel reference poll.
		await expect.poll(() => following, { timeout: 12_000 }).toBeGreaterThanOrEqual(2);
		expect(checks).toHaveLength(before);
		ready = true;
		await expect(page.getByText("Source image ready", { exact: true })).toBeVisible({
			timeout: 10_000,
		});
		expect(checks).toHaveLength(before);
		// A READY label without the individually authorized binding is insufficient.
		bound = false;
		await expect.poll(() => checks.slice(before), { timeout: 10_000 }).toEqual([receipt]);
	});

	test("recovers a lost upload reply by checking the original private file once", async ({
		page,
	}) => {
		const owner = await userByEmail(fundedEmail);
		await page.goto("/create");
		await expectDefaultLiteModel(page);
		const uploads: Array<{ id: string; body: number; probe?: string; checksum?: string }> = [];
		let first: { assetId: string; token: string } | undefined;
		let digest: string | undefined;
		await page.route("**/api/media/temporary-references", async (route) => {
			const request = route.request();
			const headers = request.headers();
			const body = request.postDataBuffer();
			uploads.push({
				id: headers["x-upload-id"]!,
				body: body?.byteLength ?? 0,
				probe: headers["x-ezpic-upload-status"],
				checksum: headers["x-upload-sha256"],
			});
			if (uploads.length !== 1) return route.continue();
			digest = createHash("sha256").update(body!).digest("hex");
			const saved = await route.fetch();
			expect(saved.status()).toBe(200);
			first = await saved.json();
			await route.abort("failed");
		});
		const receipt = await captureUploadedReferenceReceipt(page, () =>
			page
				.locator('[data-test="registered-generator"] input[type="file"]')
				.setInputFiles("public/examples/case-tangerine-camera.webp"),
		);
		expect(first).toMatchObject(receipt);
		expect(uploads).toHaveLength(2);
		expect(uploads[0]!.body).toBeGreaterThan(0);
		expect(uploads[0]!.checksum).toBeUndefined();
		expect(uploads[1]).toEqual({ id: uploads[0]!.id, body: 0, probe: "1", checksum: digest });
		await expect(page.getByText("Source image ready", { exact: true })).toBeVisible({
			timeout: 30_000,
		});
		expect(
			await count(
				`SELECT count(*) FROM storage_usage_reservation WHERE "ownerId"=$1 AND "referenceKey"=$2 AND status='COMMITTED'`,
				[owner.id, "temporary-reference:" + receipt.assetId],
			),
		).toBe(1);
		expect(
			await count(`SELECT count(*) FROM asset_moderation_result WHERE "assetId"=$1`, [
				receipt.assetId,
			]),
		).toBe(1);
		expect(
			await count(
				`SELECT count(*) FROM outbox_event WHERE "aggregateId"=$1 AND "eventType"='MEDIA_ASSET_VERIFY' AND "dedupeKey"=$2`,
				[receipt.assetId, "media-asset-verify:" + receipt.assetId + ":g1:poll"],
			),
		).toBe(1);
	});

	test("temporary reference pre-review is reused when generating once from the approved bytes", async ({
		page,
	}, testInfo) => {
		await page.setViewportSize({ width: 390, height: 844 });
		const prompt = marker("temporary-reference", "A ceramic vase in soft daylight", testInfo.retry);
		const user = await userByEmail(fundedEmail);
		const creditReservationsBefore = await count(
			`SELECT count(*) FROM credit_reservation r JOIN credit_account a ON a.id=r."accountId" WHERE a."ownerId"=$1`,
			[user.id],
		);
		await page.goto("/create?model=image-nano-banana-2-lite");
		await expect(page.getByRole("button", { name: /^Model: / })).toContainText(
			"Nano Banana 2 Lite",
			{ timeout: 30_000 },
		);
		await expect(page.locator('[data-test="generation-submit"]')).toContainText("5 credits", {
			timeout: 30_000,
		});
		await page.getByRole("textbox", { name: /edit instruction|image prompt/i }).fill(prompt);
		const accesses: string[] = [];
		page.on("request", (request) => {
			if (request.url().includes("/api/rpc/media/getAssetAccessUrl")) accesses.push(request.url());
		});
		const receipt = await captureUploadedReferenceReceipt(page, () =>
			page
				.locator('[data-test="registered-generator"] input[type="file"]')
				.setInputFiles("public/examples/case-tangerine-camera.webp"),
		);
		// Upload now creates a private input and durable review intent. Observe the
		// actual status endpoint/pump completion before checking reuse at Generate.
		await expect(page.getByText("Source image ready", { exact: true })).toBeVisible({
			timeout: 30_000,
		});
		const source = (
			await rows<{ ownerId: string; kind: string; status: string; checksum: string }>(
				`SELECT "ownerId", kind, status, checksum FROM media_asset WHERE id=$1`,
				[receipt.assetId],
			)
		)[0]!;
		expect(source).toMatchObject({ ownerId: user.id, kind: "INPUT", status: "READY" });
		expect(
			await count(
				`SELECT count(*) FROM storage_usage_reservation WHERE "ownerId"=$1 AND "referenceKey"=$2 AND status='COMMITTED'`,
				[user.id, `temporary-reference:${receipt.assetId}`],
			),
		).toBe(1);
		expect(
			await count(
				`SELECT count(*) FROM outbox_event WHERE "aggregateId"=$1 AND "eventType"='MEDIA_ASSET_VERIFY' AND "dedupeKey"=$2`,
				[receipt.assetId, `media-asset-verify:${receipt.assetId}:g1:poll`],
			),
		).toBe(1);
		const reviewQuery = `SELECT id, status, "assetChecksum", "verificationGeneration", "attemptNumber" FROM asset_moderation_result WHERE "assetId"=$1 ORDER BY id`;
		const preReview = await rows<{
			id: string;
			status: string;
			assetChecksum: string;
			verificationGeneration: number;
			attemptNumber: number;
		}>(reviewQuery, [receipt.assetId]);
		expect(preReview).toHaveLength(1);
		expect(preReview[0]).toMatchObject({
			status: "APPROVED",
			assetChecksum: source.checksum,
			verificationGeneration: 1,
			attemptNumber: 1,
		});
		expect(await jobsForPrompt(user.id, prompt)).toHaveLength(0);
		expect(
			await count(
				`SELECT count(*) FROM credit_reservation r JOIN credit_account a ON a.id=r."accountId" WHERE a."ownerId"=$1`,
				[user.id],
			),
		).toBe(creditReservationsBefore);
		const submit = page.locator('[data-test="generation-submit"]');
		await expect(submit).toBeEnabled();
		await submit.dblclick();
		const job = await waitForJob(prompt, "SUCCEEDED");
		expect(await jobsForPrompt(user.id, prompt)).toHaveLength(1);
		expect(await count('SELECT count(*) FROM generation_attempt WHERE "jobId"=$1', [job.id])).toBe(
			1,
		);
		// The exact immutable verdict survives admission and double-click replay;
		// a second review or new generation would change these identities/counts.
		expect(await rows(reviewQuery, [receipt.assetId])).toEqual(preReview);
		expect(
			await count(
				`SELECT count(*) FROM generation_job_asset WHERE "jobId"=$1 AND "assetId"=$2 AND role='INPUT'`,
				[job.id, receipt.assetId],
			),
		).toBe(1);
		await expect(page.getByRole("heading", { name: /your edit is ready/i })).toBeVisible({
			timeout: 30_000,
		});
		await expectApprovedPreviewInView(
			page.getByRole("img", { name: "Edited result image", exact: true }),
		);
		const local = await page
			.getByRole("img", { name: "Selected source image", exact: true })
			.getAttribute("src");
		expect(local).toMatch(/^blob:/);
		const original = page.getByRole("img", { name: "Original source image", exact: true });
		await expect(original).toHaveAttribute("src", local!);
		await expect
			.poll(() => original.evaluate((el) => (el as HTMLImageElement).naturalWidth))
			.toBeGreaterThan(0);
		expect(accesses).toEqual([]);
		const download = page.waitForEvent("download");
		await page.getByRole("button", { name: /^download$/i }).click();
		expect((await download).suggestedFilename()).toBeTruthy();
		// Reference expiry never hides a completed output or changes its credit settlement.
		await pool.query(`UPDATE media_asset SET "deleteAfter"=now()-interval '1 second' WHERE id=$1`, [
			receipt.assetId,
		]);
		await page.reload();
		await expect(page.getByRole("img", { name: "Generated image", exact: true })).toBeVisible({
			timeout: 30_000,
		});
		await expect(page.getByRole("button", { name: /^download$/i })).toBeEnabled();
		await page.screenshot({
			path: testInfo.outputPath("temporary-reference-result.png"),
			fullPage: false,
		});
	});

	test("successful edit is idempotent and shows the job-bound before, after, and private download", async ({
		page,
	}, testInfo) => {
		const growthEvents = await captureConsentedGrowthEvents(page);
		const prompt = marker("duplicate", "A ceramic lamp on a quiet desk", testInfo.retry);
		await openCreator(page, prompt, fundedEmail);
		await expect(page.locator('[data-test="generation-submit"]')).toHaveAccessibleName(
			"Start edit 5 credits",
		);
		await page.locator('[data-test="generation-submit"]').dblclick();
		const job = await waitForJob(prompt, "SUCCEEDED");
		const user = await userByEmail(fundedEmail);
		expect(await jobsForPrompt(user.id, prompt)).toHaveLength(1);
		expect(
			await count(`SELECT count(*) FROM credit_reservation WHERE "jobId" = $1`, [job.id]),
		).toBe(1);
		expect(
			await count(`SELECT count(*) FROM outbox_event WHERE "dedupeKey" = $1`, [
				`generation-dispatch:${job.id}:0`,
			]),
		).toBe(1);
		await expect(page.getByText(job.id)).toBeVisible();
		await expect(page.getByRole("heading", { name: /your edit is ready/i })).toBeVisible({
			timeout: 30_000,
		});
		const originalPreviewUrl = await page
			.getByRole("img", { name: /original source image/i })
			.getAttribute("src");
		await page.getByRole("button", { name: "Slider", exact: true }).click();
		const comparison = page.getByRole("slider", {
			name: /compare original and edited image/i,
		});
		await expect(comparison).toBeVisible();
		await comparison.focus();
		await page.keyboard.press("End");
		await expect(comparison).toHaveValue("100");
		await page
			.getByLabel("Private result", { exact: true })
			.getByRole("button", { name: "Show result", exact: true })
			.click();
		await expect(comparison).toHaveValue("0");
		const download = page.waitForEvent("download");
		await page.getByRole("button", { name: /^download$/i }).click();
		expect((await download).suggestedFilename()).toBeTruthy();

		const editAgain = page.getByRole("link", { name: /edit again/i });
		await expect(editAgain).toHaveAttribute(
			"href",
			new RegExp(`/create\\?asset=.*&parentJob=${job.id}`),
		);
		await editAgain.click();
		await expect(page).toHaveURL(/\/create\?asset=/);
		const reusedSource = page.getByRole("img", { name: /selected source image/i });
		await expect(reusedSource).toBeVisible({ timeout: 30_000 });
		await expect.poll(() => reusedSource.getAttribute("src")).not.toBe(originalPreviewUrl);
		// Global observations can interleave, but funnel order and deduplication remain exact.
		const observationEvents = new Set([
			"page_viewed",
			"identity_observed",
			"generation_action_observed",
			"generation_input_observed",
			"generation_journey_observed_v1",
			"result_viewed",
			"experiment_exposed",
		]);
		await expect
			.poll(() =>
				growthEvents.map(({ name }) => name).filter((name) => !observationEvents.has(name)),
			)
			.toEqual([
				"editor_quote_created",
				"editor_generation_confirmed",
				"editor_generation_succeeded",
				"result_compared",
				"result_downloaded",
				"edit_again_started",
			]);
		expect(growthEvents.filter(({ name }) => name === "result_viewed")).toHaveLength(1);
		for (const event of growthEvents) {
			// The strict schema allows public product keys, never raw provider/model identifiers.
			expect(growthAnalyticsEventSchema.parse(event)).toEqual(event);
		}
		const serializedGrowthEvents = JSON.stringify(growthEvents);
		expect(serializedGrowthEvents).not.toContain(prompt);
		expect(serializedGrowthEvents).not.toContain(job.id);
		expect(serializedGrowthEvents).not.toMatch(
			/assetId|signed|https?:|provider|modelId|cost|email|token/i,
		);
	});

	test("creates a second edit and branches again from the older successful version", async ({
		page,
	}, testInfo) => {
		const growthEvents = await captureConsentedGrowthEvents(page);
		const rootPrompt = marker("session-root", "A warm editorial background", testInfo.retry);
		await createScenario(page, rootPrompt);
		const rootJob = await waitForJob(rootPrompt, "SUCCEEDED");
		const rootVersion = await editVersion(rootJob.id);
		expect(rootVersion.editSessionId).toBeTruthy();
		expect(rootVersion.parentJobId).toBeNull();

		await page.goto(`/edits/${rootVersion.editSessionId}`);
		const rootCard = page.getByRole("listitem").filter({ hasText: rootPrompt });
		await expect(rootCard).toContainText(/GPT Image 2 · 1K · Automatic · 5 credits/i);
		await rootCard.getByRole("link", { name: /edit again/i }).click();
		await expect(page).toHaveURL(
			new RegExp(`/create\\?asset=${rootVersion.outputAssetId}&parentJob=${rootJob.id}`),
		);

		const childPrompt = marker("session-child", "Add a soft shadow", testInfo.retry);
		await page.getByRole("textbox", { name: /edit instruction|image prompt/i }).fill(childPrompt);
		await page.locator('[data-test="generation-submit"]').click();
		const childJob = await waitForJob(childPrompt, "SUCCEEDED");
		const childVersion = await editVersion(childJob.id);
		expect(childVersion.editSessionId).toBe(rootVersion.editSessionId);
		expect(childVersion.parentJobId).toBe(rootJob.id);

		await page.goto(`/edits/${rootVersion.editSessionId}`);
		await expect(page.getByText(childPrompt)).toBeVisible();
		await rootCard.getByRole("link", { name: /edit again/i }).click();
		const branchPrompt = marker("session-branch", "Try a cooler background", testInfo.retry);
		await page.getByRole("textbox", { name: /edit instruction|image prompt/i }).fill(branchPrompt);
		await page.locator('[data-test="generation-submit"]').click();
		const branchJob = await waitForJob(branchPrompt, "SUCCEEDED");
		const branchVersion = await editVersion(branchJob.id);

		expect(branchVersion.editSessionId).toBe(rootVersion.editSessionId);
		expect(branchVersion.parentJobId).toBe(rootJob.id);
		expect(
			new Set([rootVersion.quoteId, childVersion.quoteId, branchVersion.quoteId]),
		).toHaveProperty("size", 3);
		expect(
			new Set([
				rootVersion.idempotencyKey,
				childVersion.idempotencyKey,
				branchVersion.idempotencyKey,
			]),
		).toHaveProperty("size", 3);
		expect(
			await count(`SELECT count(*) FROM credit_reservation WHERE "jobId" = ANY($1::text[])`, [
				[rootJob.id, childJob.id, branchJob.id],
			]),
		).toBe(3);
		expect(
			await count(`SELECT count(*) FROM outbox_event WHERE "dedupeKey" = ANY($1::text[])`, [
				[rootJob.id, childJob.id, branchJob.id].map((jobId) => `generation-dispatch:${jobId}:0`),
			]),
		).toBe(3);

		let timelineReads = 0;
		page.on("request", (request) => {
			if (new URL(request.url()).pathname.endsWith("/media/getEditSession")) timelineReads++;
		});
		await page.goto(`/edits/${rootVersion.editSessionId}`);
		await expect(page.locator("ol > li")).toHaveCount(3);
		await expect(page.getByText(branchPrompt)).toBeVisible();
		await page.getByRole("textbox", { name: "Session title" }).fill("Three versions");
		await page.getByRole("button", { name: "Rename", exact: true }).click();
		await expect(page.getByRole("heading", { name: "Three versions", exact: true })).toBeVisible();
		expect(timelineReads).toBe(1);
		await expect.poll(() => growthEvents.map(({ name }) => name)).toContain("edit_session_opened");
		expect(growthEvents.map(({ name }) => name)).toContain("edit_again_started");
	});

	test("insufficient credits creates no quote, job, reservation, or ledger entry", async ({
		page,
	}, testInfo) => {
		const prompt = marker("insufficient", "A long cinematic sequence", testInfo.retry);
		const user = await userByEmail(emptyEmail);
		const historyReads: string[] = [];
		page.on("request", (request) => {
			if (request.url().endsWith("/media/listJobs")) historyReads.push(request.url());
		});
		await openCreator(page, prompt, emptyEmail);
		await page
			.getByRole("region", { name: "Recent registered edits" })
			.evaluate((node) => node.scrollIntoView());
		// First sign-in grants eight credits; select an allowed nineteen-credit SKU.
		await page.getByRole("button", { name: /^Model: / }).click();
		await page.getByRole("button", { name: "Nano Banana", exact: true }).click();
		await page.locator('[data-test="editor-model-image-nano-banana-pro"]').click();
		const submit = page.locator('[data-test="generation-submit"]');
		await expect(submit).toHaveAccessibleName("Start edit 19 credits");
		await expect(submit).toBeEnabled();
		await expect(page.locator('[data-test="editor-model-access-notice"]')).toBeHidden();
		expect(historyReads).toEqual([]);
		const account = (
			await rows<{ spendableCredits: string }>(
				`SELECT "spendableCredits" FROM credit_account WHERE "ownerType"='USER' AND "ownerId"=$1`,
				[user.id],
			)
		)[0]!;
		expect(account.spendableCredits).toBe("8");
		const before = await count(
			`SELECT count(*) FROM credit_ledger_entry l JOIN credit_account a ON a.id=l."accountId" WHERE a."ownerId"=$1`,
			[user.id],
		);
		const reservationsBefore = await count(
			`SELECT count(*) FROM credit_reservation r JOIN credit_account a ON a.id=r."accountId" WHERE a."ownerId"=$1`,
			[user.id],
		);
		const rejected = page.waitForResponse((response) =>
			response.url().includes("/api/rpc/media/submitGeneration"),
		);
		await submit.click();
		expect(await (await rejected).text()).toContain("INSUFFICIENT_CREDITS");
		await expect(
			page.locator('[data-test="registered-generator"]').getByRole("alert"),
		).toContainText("You do not have enough credits for this edit.");
		expect(await jobsForPrompt(user.id, prompt)).toHaveLength(0);
		expect(
			await count(
				`SELECT count(*) FROM generation_quote WHERE "ownerId"=$1 AND "inputSnapshot"->>'prompt'=$2`,
				[user.id, prompt],
			),
		).toBe(0);
		expect(
			await count(
				`SELECT count(*) FROM credit_ledger_entry l JOIN credit_account a ON a.id=l."accountId" WHERE a."ownerId"=$1`,
				[user.id],
			),
		).toBe(before);
		expect(
			await count(
				`SELECT count(*) FROM credit_reservation r JOIN credit_account a ON a.id=r."accountId" WHERE a."ownerId"=$1`,
				[user.id],
			),
		).toBe(reservationsBefore);
	});

	test("uses one private reference upload and never admits an invalid PNG", async ({
		page,
		baseURL,
	}) => {
		const { id: ownerId } = await userByEmail(fundedEmail);
		const requestId = crypto.randomUUID();
		const upload = (bytes: Buffer, id = crypto.randomUUID()) =>
			page.request.post("/api/media/temporary-references", {
				data: bytes,
				headers: {
					Origin: new URL(baseURL!).origin,
					"Content-Type": "image/png",
					"X-Upload-Size": String(bytes.length),
					"X-Upload-Id": id,
				},
			});
		const valid = await upload(validPng(), requestId);
		expect(valid.status()).toBe(200);
		expect(valid.headers()["cache-control"]).toContain("no-store");
		const { assetId, token } = await valid.json();
		const probe = (checksum: string) =>
			page.request.post("/api/media/temporary-references", {
				headers: {
					Origin: new URL(baseURL!).origin,
					"Content-Type": "image/png",
					"X-Upload-Id": requestId,
					"X-Upload-Size": String(validPng().length),
					"X-Ezpic-Upload-Status": "1",
					"X-Upload-Sha256": checksum,
				},
			});
		expect((await probe("b".repeat(64))).status()).toBe(400);
		expect(
			await (await probe(createHash("sha256").update(validPng()).digest("hex"))).json(),
		).toMatchObject({ assetId, token });
		expect(token).toBeTruthy();
		await expect
			.poll(
				async () => {
					const status = await page.request.post("/api/rpc/media/getTemporaryReferenceStatus", {
						data: { json: { assetId, token } },
					});
					expect(status.ok()).toBe(true);
					return (await status.json()).json.status;
				},
				{ timeout: 45_000 },
			)
			.toBe("APPROVED");
		expect(
			await count(`SELECT count(*) FROM media_upload_session WHERE "assetId"=$1`, [assetId]),
		).toBe(0);

		const active = () =>
			count(
				`SELECT count(*) FROM storage_usage_reservation WHERE "ownerId"=$1
			AND "referenceKey" LIKE 'temporary-reference:%' AND status='ACTIVE'`,
				[ownerId],
			);
		const before = await active();
		const invalid = await upload(Buffer.alloc(validPng().length, 0x41));
		expect(invalid.status()).toBe(400);
		expect(await invalid.json()).not.toHaveProperty("token");
		// An uncertain storage write must not free the reservation prematurely.
		expect(await active()).toBe(before + 1);
		expect(
			await count(
				`SELECT count(*) FROM storage_usage_reservation r JOIN media_asset a
				ON r."referenceKey"='temporary-reference:' || a.id
				WHERE r."ownerId"=$1 AND r.status='ACTIVE' AND a.status='READY'`,
				[ownerId],
			),
		).toBe(0);
	});

	test("provider failure settles the exact job at zero charge", async ({ page }, testInfo) => {
		const growthEvents = await captureConsentedGrowthEvents(page);
		const prompt = marker("provider-failure", "Provider failure", testInfo.retry);
		await createScenario(page, prompt);
		const job = await waitForJob(prompt, "FAILED");
		const reservation = await reservationFor(job.id);
		expect(job.failureCode).toBe("PROVIDER_UNAVAILABLE");
		expect(reservation.settledAmount).toBe("0");
		expect(reservation.releasedAmount).toBe(job.creditsReserved);
		await expect(page.getByRole("heading", { name: /could not finish/i })).toBeVisible();
		await expect(page.getByText(/generation service was temporarily unavailable/i)).toBeVisible();
		await expect(
			page.getByText(
				new RegExp(
					`all ${job.creditsReserved} of ${job.creditsReserved} reserved credits were returned`,
					"i",
				),
			),
		).toBeVisible();
		await expect
			.poll(() => growthEvents.map(({ name }) => name))
			.toContain("editor_generation_failed");
		expect(growthEvents.map(({ name }) => name)).not.toContain("editor_generation_succeeded");
	});

	test("unclassified moderation rejection quarantines the exact output and charges zero", async ({
		page,
	}, testInfo) => {
		const prompt = marker("moderation-rejection", "Unsafe output fixture", testInfo.retry);
		await createScenario(page, prompt);
		const job = await waitForJob(prompt, "FAILED");
		const bindings = await rows<{
			assetId: string;
			status: string;
			moderationStatus: string;
			moderationReason: string;
		}>(
			`SELECT b."assetId", a.status, m.status AS "moderationStatus", m."reasonCode" AS "moderationReason" FROM generation_job_asset b JOIN media_asset a ON a.id=b."assetId" LEFT JOIN asset_moderation_result m ON m."assetId"=a.id WHERE b."jobId"=$1 AND b.role='OUTPUT'`,
			[job.id],
		);
		expect(bindings).toHaveLength(1);
		expect(bindings[0]!.status).toBe("QUARANTINED");
		expect(bindings[0]!.moderationStatus).toBe("REJECTED");
		// The generic fixture has no classifier evidence of a policy violation.
		expect(bindings[0]!.moderationReason).toBe("TEST_DECISION");
		const reservation = await reservationFor(job.id);
		expect(reservation.settledAmount).toBe("0");
		await expect(
			page
				.locator('[data-test="content-safety-notice"]')
				.filter({ hasText: /not a confirmed content violation/i }),
		).toBeVisible({
			timeout: 30_000,
		});
		await expect(page.locator('[data-test="content-safety-notice"]')).toContainText(
			"not a confirmed content violation",
		);
		await page.goto("/assets");
		await expect(page.locator(`[data-asset-id="${bindings[0]!.assetId}"]`)).toHaveCount(0);
	});

	test("refresh follows the same in-flight job through success", async ({ page }, testInfo) => {
		const prompt = marker("delayed-success", "Refresh recovery", testInfo.retry);
		const jobId = await createScenario(page, prompt);
		await expect(page).toHaveURL(
			(url) => url.pathname === "/create" && url.searchParams.get("job") === jobId,
		);
		await page.reload();
		await expect(page.getByText(jobId)).toBeVisible({ timeout: 30_000 });
		const job = await waitForJob(prompt, "SUCCEEDED");
		expect(job.id).toBe(jobId);
		await expect(page.getByRole("heading", { name: /edit is ready/i })).toBeVisible({
			timeout: 30_000,
		});
	});

	test("an accepted non-cancellable provider task keeps its reservation and rejects cancellation", async ({
		page,
	}, testInfo) => {
		const prompt = marker("cancel-pending", "Cancel this generation", testInfo.retry);
		const jobId = await createScenario(page, prompt);
		const job = (await jobsForPrompt((await userByEmail(fundedEmail)).id, prompt))[0]!;
		expect(job.id).toBe(jobId);
		await expect
			.poll(() => providerCancellationReadiness(jobId), { timeout: 30_000 })
			.toBe("PROVIDER_PENDING:SUBMITTED:false:task-bound");
		expect(
			(
				await rows<{ provider: string }>(
					`SELECT provider FROM generation_attempt WHERE "jobId"=$1`,
					[jobId],
				)
			)[0]?.provider,
		).toBe("kie");
		// Reload after the accepted state so the assertion cannot observe the
		// earlier pre-submission Cancel button while the next status poll is pending.
		await page.reload();
		await expect(page.getByText(jobId)).toBeVisible();
		await expect(page.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
		const cancellation = await page.request.post("/api/rpc/media/cancelGeneration", {
			data: { json: { jobId } },
		});
		expect(cancellation.status()).toBe(409);
		expect(await reservationFor(jobId)).toEqual({
			status: "ACTIVE",
			settledAmount: "0",
			releasedAmount: "0",
		});
		expect(await providerCancellationReadiness(jobId)).toBe(
			"PROVIDER_PENDING:SUBMITTED:false:task-bound",
		);
		expect(
			await count(`SELECT count(*) FROM outbox_event WHERE "dedupeKey"=$1`, [
				`generation-cancel:${jobId}`,
			]),
		).toBe(0);
		await expect(page.getByRole("heading", { name: /edit was canceled/i })).toHaveCount(0);
	});

	test("reuse binds the seeded READY asset into the new job", async ({ page }, testInfo) => {
		const user = await userByEmail(fundedEmail);
		const asset = (
			await rows<{ id: string }>(
				`SELECT id FROM media_asset WHERE "ownerId"=$1 AND "sourceUrl"=$2 AND status='READY'`,
				[user.id, `e2e-seed:${runId}`],
			)
		)[0]!;
		await page.goto("/assets");
		const card = page.locator(`[data-asset-id="${asset.id}"]`);
		// Older originals can be past the first page after a long editing session.
		const cards = page.locator("[data-asset-id]");
		const more = page.getByRole("button", { name: "Load more", exact: true });
		await expect(cards.first()).toBeVisible();
		while (!(await card.count()) && (await more.isVisible())) {
			const previous = await cards.count();
			await more.click();
			await expect(cards.nth(previous)).toBeAttached();
		}
		await card.getByRole("link", { name: /reuse/i }).click();
		await expect(page).toHaveURL(new RegExp(`/create\\?asset=${asset.id}`));
		await expectDefaultLiteModel(page);
		const prompt = marker("reuse", "Turn the reference into a watercolor scene", testInfo.retry);
		await page.getByRole("textbox", { name: /edit instruction|image prompt/i }).fill(prompt);
		await page.locator('[data-test="generation-submit"]').click();
		const job = await waitForJob(prompt, "SUCCEEDED");
		const binding = (
			await rows<{ assetId: string }>(
				`SELECT "assetId" FROM generation_job_asset WHERE "jobId"=$1 AND "assetId"=$2 AND role='INPUT'`,
				[job.id, asset.id],
			)
		)[0];
		expect(binding?.assetId).toBe(asset.id);
	});

	test("mobile editor keeps the required source, prompt, model and SKU controls, and generation action keyboard accessible", async ({
		page,
	}) => {
		await page.setViewportSize({ width: 390, height: 844 });
		const prompt = marker("mobile", "Warm the evening light", 0);
		await openCreator(page, prompt, fundedEmail);

		await expect(page.getByRole("img", { name: /selected source image/i })).toBeVisible();
		const promptInput = page.getByRole("textbox", { name: "Edit instruction", exact: true });
		await expect(promptInput).toHaveValue(prompt);
		await promptInput.focus();
		await expect(promptInput).toBeFocused();
		const modelTrigger = page.getByRole("button", { name: /^Model: / });
		await expect(modelTrigger).toBeEnabled();
		await modelTrigger.focus();
		await page.keyboard.press("Enter");
		const seedreamFamily = page.getByRole("button", { name: "Seedream", exact: true });
		await seedreamFamily.focus();
		await page.keyboard.press("Enter");
		const seedream = page.locator('[data-test="editor-model-image-seedream-5-pro"]');
		await seedream.focus();
		await page.keyboard.press("Space");
		await expect(modelTrigger).toContainText("Seedream 5 Pro");

		const settingsTrigger = page.locator('[data-test="editor-output-settings-trigger"]');
		await settingsTrigger.focus();
		await page.keyboard.press("Enter");
		const settings = page.locator('[data-test="editor-output-settings-panel"]');
		await expect(settings).toBeVisible();
		const quality = settings.getByRole("group", { name: "Quality", exact: true });
		const basic = quality.getByRole("button", { name: "Basic", exact: true });
		const high = quality.getByRole("button", { name: "High", exact: true });
		await expect(basic).toHaveAttribute("aria-pressed", "true");
		await basic.focus();
		await page.keyboard.press("Tab");
		await expect(high).toBeFocused();
		await page.keyboard.press("Space");
		await expect(high).toHaveAttribute("aria-pressed", "true");
		await expect(
			settings
				.getByRole("group", { name: "Resolution", exact: true })
				.getByRole("button", { name: "2K", exact: true }),
		).toHaveAttribute("aria-pressed", "true");
		await expect(settings.locator('[data-test="editor-settings-credits"]')).toHaveText(
			"2K · High · 15 EzImageAI Credits",
		);
		await page.keyboard.press("Escape");
		await expect(settings).toBeHidden();
		await expect(settingsTrigger).toBeFocused();
		const generate = page.locator('[data-test="generation-submit"]');
		await expect(generate).toHaveAccessibleName("Start edit 15 credits");
		await expect(generate).toBeEnabled();
		await page.keyboard.press("Tab");
		await expect(generate).toBeFocused();
		await expect(promptInput).toHaveValue(prompt);
		expect(
			await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
		).toBe(true);
	});
});

// Check before any action that might scroll the result into view for us.
async function expectApprovedPreviewInView(image: import("@playwright/test").Locator) {
	await expect(image).toBeInViewport({ ratio: 0.99 });
	await expect
		.poll(() =>
			image.evaluate((element: HTMLImageElement) => {
				const rect = element.getBoundingClientRect();
				return (
					element.naturalWidth > 0 &&
					[rect.top + 1, rect.bottom - 1].every(
						(y) => document.elementFromPoint(rect.left + rect.width / 2, y) === element,
					)
				);
			}),
		)
		.toBe(true);
}

async function captureUploadedReferenceReceipt(
	page: import("@playwright/test").Page,
	upload: () => Promise<void>,
): Promise<{ assetId: string; token: string }> {
	const origin = new URL(page.url()).origin;
	const [statusRequest] = await Promise.all([
		page.waitForRequest((request) => {
			const url = new URL(request.url());
			return (
				request.method() === "POST" &&
				url.origin === origin &&
				url.pathname === "/api/rpc/media/getTemporaryReferenceStatus"
			);
		}),
		page
			.waitForResponse((response) => {
				const url = new URL(response.url());
				return (
					response.request().method() === "POST" &&
					url.origin === origin &&
					url.pathname === "/api/media/temporary-references"
				);
			})
			.then((response) => expect(response.ok()).toBe(true)),
		upload(),
	]);
	// The UI parsed the real upload receipt before issuing this owner-bound read.
	// Request payloads are retained by Playwright; re-reading the upload response
	// body would depend on Chromium's evictable Network.getResponseBody cache.
	const receipt = statusRequest.postDataJSON().json;
	expect(receipt).toEqual({ assetId: expect.any(String), token: expect.any(String) });
	return receipt;
}

async function openCreator(page: import("@playwright/test").Page, prompt: string, email: string) {
	const user = await userByEmail(email);
	const source = (
		await rows<{ id: string }>(
			`SELECT id FROM media_asset WHERE "ownerId"=$1 AND "sourceUrl"=$2 AND status='READY' AND "deletedAt" IS NULL`,
			[user.id, `e2e-seed:${runId}`],
		)
	)[0];
	if (!source) throw new Error(`Seed source image missing for ${email}`);
	await page.goto(`/create?asset=${source.id}`);
	await expectDefaultLiteModel(page);
	await page.getByRole("textbox", { name: /edit instruction|image prompt/i }).fill(prompt);
}

async function expectDefaultLiteModel(page: import("@playwright/test").Page) {
	await expect(page.getByRole("button", { name: /^Model: / })).toContainText("GPT Image 2", {
		timeout: 30_000,
	});
	await expect(page.locator('[data-test="generation-submit"]')).toContainText("5 credits", {
		timeout: 30_000,
	});
}

async function replaceTextLikeBrowserTranslation(target: import("@playwright/test").Locator) {
	await target.evaluate((element) => {
		const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
		const textNodes: Node[] = [];
		while (walker.nextNode()) textNodes.push(walker.currentNode);
		for (const node of textNodes) {
			const translated = document.createElement("font");
			translated.textContent = node.textContent;
			node.parentNode?.replaceChild(translated, node);
		}
	});
}

async function createScenario(
	page: import("@playwright/test").Page,
	prompt: string,
): Promise<string> {
	await openCreator(page, prompt, fundedEmail);
	await page.locator('[data-test="generation-submit"]').click();
	const user = await userByEmail(fundedEmail);
	const job = await expect
		.poll(async () => (await jobsForPrompt(user.id, prompt))[0] ?? null)
		.not.toBeNull()
		.then(async () => (await jobsForPrompt(user.id, prompt))[0]!);
	await expect(page.getByText(job.id)).toBeVisible();
	return job.id;
}

async function waitForJob(prompt: string, status: "SUCCEEDED" | "FAILED") {
	const user = await userByEmail(fundedEmail);
	await expect
		.poll(async () => (await jobsForPrompt(user.id, prompt))[0]?.status, { timeout: 30_000 })
		.toBe(status);
	return (await jobsForPrompt(user.id, prompt))[0]!;
}

async function jobsForPrompt(userId: string, prompt: string) {
	return rows<Job>(
		`SELECT id, status, "failureCode", "creditsReserved" FROM generation_job WHERE "ownerId"=$1 AND "inputSnapshot"->>'prompt'=$2 ORDER BY "createdAt" DESC`,
		[userId, prompt],
	);
}

async function editVersion(jobId: string) {
	const version = (
		await rows<{
			editSessionId: string | null;
			parentJobId: string | null;
			quoteId: string;
			idempotencyKey: string;
			outputAssetId: string;
		}>(
			`SELECT j."editSessionId", j."parentJobId", j."quoteId", j."idempotencyKey", b."assetId" AS "outputAssetId"
			 FROM generation_job j
			 JOIN generation_job_asset b ON b."jobId"=j.id AND b.role='OUTPUT'
			 WHERE j.id=$1
			 ORDER BY b.position ASC
			 LIMIT 1`,
			[jobId],
		)
	)[0];
	if (!version) throw new Error(`Edit version missing for ${jobId}`);
	return version;
}

async function providerCancellationReadiness(jobId: string): Promise<string> {
	const state = (
		await rows<{
			jobStatus: string;
			attemptStatus: string;
			uncertainSubmission: boolean;
			providerTaskId: string | null;
		}>(
			`SELECT j.status AS "jobStatus", a.status AS "attemptStatus", a."uncertainSubmission", a."providerTaskId" FROM generation_job j JOIN generation_attempt a ON a."jobId"=j.id WHERE j.id=$1 ORDER BY a."attemptNumber" DESC LIMIT 1`,
			[jobId],
		)
	)[0];
	return state
		? `${state.jobStatus}:${state.attemptStatus}:${state.uncertainSubmission}:${state.providerTaskId ? "task-bound" : "task-missing"}`
		: "missing";
}

async function userByEmail(email: string) {
	const user = (await rows<{ id: string }>(`SELECT id FROM "user" WHERE email=$1`, [email]))[0];
	if (!user) throw new Error(`Seed user missing: ${email}`);
	return user;
}

interface Job {
	id: string;
	status: string;
	failureCode: string | null;
	creditsReserved: string;
}
interface Reservation {
	status: string;
	settledAmount: string;
	releasedAmount: string;
}

async function reservationFor(jobId: string): Promise<Reservation> {
	const reservation = (
		await rows<Reservation>(
			`SELECT status, "settledAmount", "releasedAmount" FROM credit_reservation WHERE "jobId"=$1`,
			[jobId],
		)
	)[0];
	if (!reservation) throw new Error(`Reservation missing for ${jobId}`);
	return reservation;
}

async function rows<T>(sql: string, values: unknown[] = []): Promise<T[]> {
	return (await pool.query(sql, values)).rows as T[];
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
	return Number((await rows<{ count: string }>(sql, values))[0]?.count ?? 0);
}

function marker(scenario: string, text: string, retry: number): string {
	return `[e2e:${scenario}] [run:${runId}] [retry:${retry}] ${text}`;
}

function validPng(): Buffer {
	return Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
		"base64",
	);
}

function requiredEnvironment(name: string): string {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is required for media E2E`);
	return value;
}
