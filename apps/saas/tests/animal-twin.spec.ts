import path from "node:path";

import { expect, test } from "@playwright/test";
import pg from "pg";

import { assertLocalMediaE2E } from "../../../tooling/e2e/src/guard";
import { animalPrompt } from "../modules/portrait-trends/lib/animal";
import { ANIMAL_PATH } from "../modules/portrait-trends/lib/paths";

test("a signed-in creator can download a twin and use the original portrait for a different animal", async ({
	page,
}, testInfo) => {
	test.setTimeout(150_000);
	const { databaseUrl, runId } = assertLocalMediaE2E();
	const db = new pg.Client({ connectionString: databaseUrl });
	await db.connect();
	try {
		const submissions: { input: { sourceAssetId: string; prompt: string; aspectRatio: string } }[] =
			[];
		let uploads = 0;
		page.on("request", (request) => {
			const url = new URL(request.url());
			if (url.pathname === "/api/media/temporary-references" && request.method() === "POST")
				uploads++;
			if (url.pathname === "/api/rpc/media/submitGeneration")
				submissions.push(request.postDataJSON().json);
		});
		const snapshot = async (name: string) => {
			if (process.env.PORTRAIT_TRENDS_CAPTURE === "true")
				await page.screenshot({
					path: testInfo.outputPath(name + ".png"),
					fullPage: false,
					style: "nextjs-portal {display:none!important}",
				});
		};
		await page.setViewportSize({ width: 1440, height: 900 });
		await page.goto(ANIMAL_PATH + "?look=deer");
		const form = page.locator('[data-test="registered-generator"]');
		const generate = form.locator('[data-test="generation-submit"]');
		await expect(form).toHaveAttribute("data-editor-ready", "true", { timeout: 30000 });
		await expect(form.locator("textarea:visible")).toHaveCount(0);
		await expect(page.getByRole("radio", { name: "Deer" })).toBeChecked();
		await snapshot("registered-editor");
		await form
			.locator('input[type="file"]')
			.setInputFiles(path.resolve(__dirname, "../public/images/animal-twin/fox-photo.webp"));
		await expect(generate).toContainText("5 credits", { timeout: 30000 });
		await expect(generate).toBeEnabled();
		await snapshot("registered-upload");
		await generate.click();
		const result = page.locator("#current-editor-result");
		await expect(result.getByRole("img", { name: "Edited result image", exact: true })).toBeVisible(
			{ timeout: 60000 },
		);
		await expect(result.getByRole("button", { name: "Download", exact: true })).toBeEnabled();
		const jobId = new URL(page.url()).searchParams.get("job");
		expect(jobId).toBeTruthy();
		expect(submissions).toHaveLength(1);
		expect(submissions[0]!.input).toMatchObject({
			prompt: animalPrompt("deer"),
			aspectRatio: "9:16",
			sourceAssetId: expect.any(String),
		});
		const source = submissions[0]!.input.sourceAssetId;
		const check = async (id: string | null) =>
			(
				await db.query(
					`SELECT j.status,r."settledAmount"::text AS credits,b."assetId" AS source
			FROM generation_job j JOIN generation_job_asset b ON b."jobId"=j.id AND b.role='INPUT'
			JOIN credit_reservation r ON r."jobId"=j.id AND r.status='SETTLED'
			JOIN "user" u ON u.id=j."ownerId" WHERE j.id=$1 AND u.email=$2`,
					[id, "media-e2e-funded-" + runId + "@example.test"],
				)
			).rows;
		await expect
			.poll(() => check(jobId), { timeout: 30000 })
			.toEqual([{ status: "SUCCEEDED", credits: "5", source }]);
		await snapshot("registered-result");
		await expect(result.locator('[data-test="continue-image-edit"]')).toBeInViewport();
		await page.getByRole("button", { name: "Use Cat style" }).click();
		await expect(result).toBeHidden();
		await expect(page.getByText("Cat · Style preview")).toBeVisible();
		await page.getByRole("button", { name: "Back to my portrait" }).click();
		await expect(result).toBeVisible();
		await expect(page.getByText("Cat · Style preview")).toBeHidden();
		expect(new URL(page.url()).searchParams.get("job")).toBe(jobId);
		expect(submissions).toHaveLength(1);
		const file = page.waitForEvent("download");
		await result.getByRole("button", { name: "Download", exact: true }).click();
		expect(await (await file).failure()).toBeNull();
		const again = result.locator('[data-test="continue-image-edit"]');
		await expect(again).toHaveText("Try another animal");
		await expect(again).toHaveAttribute(
			"href",
			ANIMAL_PATH + "?reuseJob=" + jobId + "#image-editor",
		);
		await again.click();
		await expect(form).toHaveAttribute("data-editor-ready", "true", { timeout: 30000 });
		await page.setViewportSize({ width: 390, height: 844 });
		await page.getByRole("radio", { name: "Fox", exact: true }).check();
		await expect(generate).toContainText("5 credits");
		await expect(generate).toBeEnabled();
		await snapshot("registered-again");
		expect(submissions).toHaveLength(1);
		await generate.click();
		await expect.poll(() => submissions.length, { timeout: 30000 }).toBe(2);
		expect(submissions[1]!.input).toMatchObject({
			prompt: animalPrompt("fox"),
			aspectRatio: "9:16",
			sourceAssetId: source,
		});
		expect(uploads).toBe(1);
		await expect(result.getByRole("img", { name: "Edited result image", exact: true })).toBeVisible(
			{ timeout: 45000 },
		);
		const secondJobId = new URL(page.url()).searchParams.get("job");
		expect(secondJobId).not.toBe(jobId);
		await expect
			.poll(() => check(secondJobId), { timeout: 30000 })
			.toEqual([{ status: "SUCCEEDED", credits: "5", source }]);
		await expect(result.locator('[data-test="continue-image-edit"]')).toBeInViewport();
		await snapshot("registered-phone-result");
		await page.getByRole("button", { name: "Close preview" }).click();
		await expect(result).toHaveCount(0);
		await expect(page.getByText("Fox · Style preview")).toBeVisible();
		expect(new URL(page.url()).searchParams.has("job")).toBe(false);
		expect(uploads).toBe(1);
		expect(submissions).toHaveLength(2);
	} finally {
		await db.end();
	}
});
