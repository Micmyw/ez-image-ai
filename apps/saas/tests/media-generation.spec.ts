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
		const prompt = marker(
			"settlement-delay",
			"A ceramic vase in warm afternoon light",
			testInfo.retry,
		);
		const jobId = await createScenario(page, prompt);
		const approvedImage = page.getByRole("img", { name: "Edited result image", exact: true });
		await expect(approvedImage).toBeVisible();
		await expect
			.poll(() => approvedImage.evaluate((image) => (image as HTMLImageElement).naturalWidth))
			.toBeGreaterThan(0);
		await expect(page.getByRole("button", { name: "Download", exact: true })).toBeEnabled();
		await expect(page.getByText(/credits are being settled in the background/i)).toBeVisible();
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
		await expect(page.getByRole("link", { name: /edit again/i })).toBeVisible();
		expect(await count('SELECT count(*) FROM generation_attempt WHERE "jobId"=$1', [jobId])).toBe(
			1,
		);
	});

	test("text generation uses credits, has no input binding, and can become a reference edit", async ({
		page,
	}, testInfo) => {
		const pageErrors: string[] = [];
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
		// Report a streamed model-page hydration failure before doing paid workflow work.
		expect(pageErrors).toEqual([]);
		// The streamed form is visible before its live catalog and handlers are ready.
		// Match openCreator: wait for the live credit price before entering the prompt.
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
		await expect(page.getByRole("img", { name: /generated image/i })).toBeVisible();
		await expect
			.poll(() =>
				page
					.getByRole("img", { name: /generated image/i })
					.evaluate((image) => (image as HTMLImageElement).naturalWidth),
			)
			.toBeGreaterThan(0);
		await expect(page.getByRole("slider", { name: /compare original/i })).toHaveCount(0);
		const editAgain = page.getByRole("link", { name: /edit again/i });
		await expect(editAgain).not.toHaveAttribute("href", /parentJob=/);
		await page.screenshot({ path: testInfo.outputPath("text-result.png"), fullPage: false });
		await editAgain.click();
		await expect(page.getByRole("img", { name: /selected source image/i })).toBeVisible();
		await page.goto(`/create?reuseJob=${job.id}`);
		await expect(page.getByLabel(/edit instruction|image prompt/i)).toHaveValue(prompt);
		await expect(page.getByRole("img", { name: /selected source image/i })).toHaveCount(0);
		await expect(page.locator('[data-test="generation-submit"]')).toBeEnabled();
		expect(pageErrors).toEqual([]);
	});

	test("upload preview blocks generation during pending and failed uploads", async ({ page }) => {
		await page.goto("/create?model=image-nano-banana-2-lite");
		await expect(page.getByRole("button", { name: /^Model: / })).toContainText(
			"Nano Banana 2 Lite",
			{ timeout: 30_000 },
		);
		await expect(page.locator('[data-test="generation-submit"]')).toContainText("5 credits", {
			timeout: 30_000,
		});
		await page.getByLabel(/edit instruction|image prompt/i).fill("A ceramic vase in soft daylight");
		const review = page.locator('[data-test="generation-submit"]');
		await expect(review).toBeEnabled({ timeout: 30_000 });
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let attempts = 0;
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
		await page.getByLabel(/edit instruction|image prompt/i).fill("A ceramic vase in soft daylight");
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
			// Quote preparation may run before Generate; paid submission and legacy access may not.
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
		await page.getByLabel(/edit instruction|image prompt/i).fill("A ceramic vase in soft daylight");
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
				.getByLabel(/edit instruction|image prompt/i)
				.fill("A ceramic vase in soft daylight");
			const review = page.locator('[data-test="generation-submit"]');
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const legacyRequests: string[] = [];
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
				if (
					/createUploadSession|completeUploadSession|getAssetAccessUrl|submitGeneration/.test(
						request.url(),
					)
				)
					legacyRequests.push(request.url());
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
				await expect(review).toBeDisabled();
				release();
				await expect(page.getByText("Uploaded · checking image…", { exact: true })).toBeVisible();
				await expect.poll(() => reviewRequests.length).toBeGreaterThan(0);
				// Pending review may be reused by Generate; only an unfinished upload blocks it.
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
					await expect(review).toBeDisabled();
					await expect(preview).toHaveCount(0);
				}
				expect(reviewRequests.length).toBeGreaterThanOrEqual(2);
				expect(reviewRequests).toEqual(
					reviewRequests.map(() => ({ assetId: receipt.assetId, token: receipt.token })),
				);
				expect(legacyRequests).toEqual([]);
				expect(
					await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
				).toBe(true);
				await page
					.locator('[data-test="registered-generator"]')
					.screenshot({ path: testInfo.outputPath("temporary-upload-preview.png") });
				await page
					.getByRole("button", {
						name: verdict === "REJECTED" ? "Choose another image" : "Remove source",
						exact: true,
					})
					.click();
				await expect(page.locator('[data-test="content-safety-notice"]')).toBeHidden();
				await expect(preview).toHaveCount(0);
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
				if (verdict === "REJECTED") {
					reviewStatus = "APPROVED";
					uploadReceipt = replacementReceipt;
					await page
						.locator('[data-test="registered-generator"] input[type="file"]')
						.setInputFiles("public/examples/case-cobalt-product.webp");
					await expect(page.getByText("Source image ready", { exact: true })).toBeVisible();
					expect(reviewRequests.at(-1)).toEqual({
						assetId: replacementReceipt.assetId,
						token: replacementReceipt.token,
					});
					await expect(review).toBeEnabled();
					await expect(page.locator('[data-test="content-safety-notice"]')).toBeHidden();
				}
			} finally {
				release();
			}
		});
	}

	test("temporary reference pre-review is reused when generating once from the approved bytes", async ({
		page,
	}, testInfo) => {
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
		await page.getByLabel(/edit instruction|image prompt/i).fill(prompt);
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
				[receipt.assetId, `temporary-reference-verify:${receipt.assetId}:g1`],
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
				`job:${job.id}:created`,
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
		await page.getByLabel(/edit instruction|image prompt/i).fill(childPrompt);
		await page.locator('[data-test="generation-submit"]').click();
		const childJob = await waitForJob(childPrompt, "SUCCEEDED");
		const childVersion = await editVersion(childJob.id);
		expect(childVersion.editSessionId).toBe(rootVersion.editSessionId);
		expect(childVersion.parentJobId).toBe(rootJob.id);

		await page.goto(`/edits/${rootVersion.editSessionId}`);
		await expect(page.getByText(childPrompt)).toBeVisible();
		await rootCard.getByRole("link", { name: /edit again/i }).click();
		const branchPrompt = marker("session-branch", "Try a cooler background", testInfo.retry);
		await page.getByLabel(/edit instruction|image prompt/i).fill(branchPrompt);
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
				[rootJob.id, childJob.id, branchJob.id].map((jobId) => `job:${jobId}:created`),
			]),
		).toBe(3);

		await page.goto(`/edits/${rootVersion.editSessionId}`);
		await expect(page.locator("ol > li")).toHaveCount(3);
		await expect(page.getByText(branchPrompt)).toBeVisible();
		await expect.poll(() => growthEvents.map(({ name }) => name)).toContain("edit_session_opened");
		expect(growthEvents.map(({ name }) => name)).toContain("edit_again_started");
	});

	test("insufficient credits creates no quote, job, reservation, or ledger entry", async ({
		page,
	}, testInfo) => {
		const prompt = marker("insufficient", "A long cinematic sequence", testInfo.retry);
		const user = await userByEmail(emptyEmail);
		await openCreator(page, prompt, emptyEmail);
		// First sign-in grants eight credits; select an allowed nineteen-credit SKU.
		await page.getByRole("button", { name: /^Model: / }).click();
		await page.getByRole("button", { name: "Nano Banana", exact: true }).click();
		await page.locator('[data-test="editor-model-image-nano-banana-pro"]').click();
		const submit = page.locator('[data-test="generation-submit"]');
		await expect(submit).toHaveAccessibleName("Start edit 19 credits");
		await expect(submit).toBeEnabled();
		await expect(page.locator('[data-test="editor-model-access-notice"]')).toBeHidden();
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

	test("legacy upload API verifies permanent images and retains invalid uploads during the deletion pause", async ({
		page,
	}) => {
		const user = await userByEmail(fundedEmail);
		const before = new Set(
			(await rows<{ id: string }>(`SELECT id FROM media_asset WHERE "ownerId"=$1`, [user.id])).map(
				(asset) => asset.id,
			),
		);
		expect(await uploadLegacyFile(page, validPng())).toBe(true);
		const validAsset = await waitForNewAsset(user.id, before, "READY");
		expect(validAsset.status).toBe("READY");

		const beforeInvalid = new Set(
			(await rows<{ id: string }>(`SELECT id FROM media_asset WHERE "ownerId"=$1`, [user.id])).map(
				(asset) => asset.id,
			),
		);
		expect(await uploadLegacyFile(page, Buffer.alloc(validPng().length, 0x41))).toBe(false);
		const invalidAsset = await waitForNewAsset(user.id, beforeInvalid, "DELETED");
		const session = (
			await rows<{ id: string; status: string }>(
				`SELECT id, status FROM media_upload_session WHERE "assetId"=$1`,
				[invalidAsset.id],
			)
		)[0];
		expect(session?.status).toBe("ABORTED");
		const reservation = (
			await rows<{ status: string }>(
				`SELECT status FROM storage_usage_reservation WHERE "referenceKey"=$1`,
				[`media-upload:${session!.id}`],
			)
		)[0];
		expect(reservation?.status).toBe("ACTIVE");
		const cleanupDedupeKey = `media-upload-finalization-failure-cleanup:${session!.id}`;
		const cleanup = (
			await rows<{ status: string; attempts: number; availableAt: Date; createdAt: Date }>(
				`SELECT status, attempts, "availableAt", "createdAt" FROM outbox_event WHERE "dedupeKey"=$1`,
				[cleanupDedupeKey],
			)
		)[0];
		expect(cleanup?.status).toBe("PENDING");
		expect(cleanup!.availableAt.getTime()).toBeGreaterThan(cleanup!.createdAt.getTime());
		const cleanupRequestedAt = new Date();
		await pool.query(`UPDATE outbox_event SET "availableAt"=$2 WHERE "dedupeKey"=$1`, [
			cleanupDedupeKey,
			cleanupRequestedAt,
		]);
		await expect
			.poll(async () =>
				count(
					`SELECT count(*) FROM outbox_event WHERE "dedupeKey"=$1 AND status='PENDING'
					 AND "processedAt" IS NULL AND "leaseToken" IS NULL AND attempts=$3
					 AND "availableAt" > $2`,
					[
						cleanupDedupeKey,
						new Date(cleanupRequestedAt.getTime() + 30 * 60_000),
						cleanup!.attempts,
					],
				),
			)
			.toBe(1);
		await expect
			.poll(
				async () =>
					(
						await rows<{ status: string }>(
							`SELECT status FROM storage_usage_reservation WHERE "referenceKey"=$1`,
							[`media-upload:${session!.id}`],
						)
					)[0]?.status,
			)
			.toBe("ACTIVE");
	});

	async function uploadLegacyFile(page: import("@playwright/test").Page, buffer: Buffer) {
		const created = await page.request.post("/api/rpc/media/createUploadSession", {
			data: { json: { contentType: "image/png", byteSize: buffer.length } },
		});
		expect(created.ok()).toBe(true);
		const session = (await created.json()).json;
		const stored = await page.request.put(session.uploadUrl, {
			data: buffer,
			headers: { "Content-Type": "image/png" },
		});
		expect(stored.ok()).toBe(true);
		const completed = await page.request.post("/api/rpc/media/completeUploadSession", {
			data: { json: { sessionId: session.sessionId } },
		});
		return completed.ok();
	}

	async function waitForNewAsset(userId: string, before: Set<string>, status: "READY" | "DELETED") {
		await expect
			.poll(
				async () => {
					const asset = (
						await rows<{ status: string }>(
							`SELECT status FROM media_asset WHERE "ownerId"=$1 AND NOT (id = ANY($2::text[])) ORDER BY "createdAt" DESC LIMIT 1`,
							[userId, [...before]],
						)
					)[0];
					return asset?.status;
				},
				{ timeout: 45_000 },
			)
			.toBe(status);
		return (
			await rows<{ id: string; status: string }>(
				`SELECT id, status FROM media_asset WHERE "ownerId"=$1 AND NOT (id = ANY($2::text[])) ORDER BY "createdAt" DESC LIMIT 1`,
				[userId, [...before]],
			)
		)[0]!;
	}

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
		await card.getByRole("link", { name: /reuse/i }).click();
		await expect(page).toHaveURL(new RegExp(`/create\\?asset=${asset.id}`));
		await expectDefaultLiteModel(page);
		const prompt = marker("reuse", "Turn the reference into a watercolor scene", testInfo.retry);
		await page.getByLabel(/edit instruction|image prompt/i).fill(prompt);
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
	await page.getByLabel(/edit instruction|image prompt/i).fill(prompt);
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
