import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

const LOCALES = ["en", "de", "es", "fr"] as const;
const SAAS_KEYS = [
	"media.create.requiredCredits",
	"media.create.availableCredits",
	"media.create.upgrade",
	"media.create.concurrentJobs",
	"media.create.history",
	"media.create.restore.qualityUpgradeRequired",
	"media.create.restore.upgradeComplete",
	"media.create.errors.concurrentLimit",
	"media.create.errors.inputTooLarge",
	"media.upgradeDialog.title",
	"media.upgradeDialog.description",
	"media.upgradeDialog.modelDescription",
	"media.upgradeDialog.planNames.starter",
	"media.upgradeDialog.planNames.creator",
	"media.upgradeDialog.planNames.ultimate",
	"media.upgradeDialog.planNames.studio",
	"media.upgradeDialog.monthlyCredits",
	"media.upgradeDialog.planDetails",
	"media.create.modelMenu.upgradeNotice",
	"media.create.modelMenu.viewPlans",
	"media.create.modelMenu.paidPlan",
	"media.create.modelMenu.upToResolution",
	"media.upgradeDialog.storageUnavailable",
	"media.upgradeDialog.cancel",
	"media.upgradeDialog.continue",
] as const;

describe("subscription copy", () => {
	it.each(LOCALES)("provides the complete %s upgrade and entitlement UI", async (locale) => {
		const [saas, shared] = await Promise.all([
			readMessages(locale, "saas"),
			readMessages(locale, "shared"),
		]);

		for (const key of SAAS_KEYS) {
			expect(readKey(saas, key), `${locale}/saas:${key}`).toEqual(expect.any(String));
			expect(String(readKey(saas, key)).trim(), `${locale}/saas:${key}`).not.toBe("");
		}
		expect(readKey(saas, "media.uploader.limit")).toContain("{megabytes");
		expect(readKey(saas, "media.upgradeDialog.planDetails")).toContain("{megabytes");
		expect(readKey(saas, "media.upgradeDialog.planDetails")).not.toContain("{concurrency");
		expect(readKey(shared, "pricing.checkoutUnavailable")).toEqual(expect.any(String));
		for (const planId of ["free", "starter", "creator", "ultimate", "studio"] as const) {
			expect(readKey(shared, `pricing.products.${planId}.title`)).toEqual(expect.any(String));
			expect(readKey(shared, `pricing.products.${planId}.description`)).toEqual(expect.any(String));
			expect(readKey(shared, `pricing.products.${planId}.features.privateAssets`)).toEqual(
				expect.any(String),
			);
			expect(readKey(shared, `pricing.products.${planId}.features.editHistory`)).toEqual(
				expect.any(String),
			);
		}
	});
});

async function readMessages(locale: string, scope: "saas" | "shared") {
	const path = new URL(
		`../../../../../packages/i18n/translations/${locale}/${scope}.json`,
		import.meta.url,
	);
	return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

function readKey(value: Record<string, unknown>, key: string): unknown {
	return key.split(".").reduce<unknown>((current, segment) => {
		if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
		return (current as Record<string, unknown>)[segment];
	}, value);
}
