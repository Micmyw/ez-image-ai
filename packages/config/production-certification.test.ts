import { describe, expect, it } from "vitest";

import { EZPIC_STAGING_SCENARIOS } from "./launch-evidence";
import {
	assertEzPicProductionCertificationComplete,
	buildEzPicProductionCertification,
	type EzPicProductionCertification,
} from "./production-certification";

function incompleteEvidence() {
	return {
		version: 1,
		deploymentRevision: null,
		scenarios: EZPIC_STAGING_SCENARIOS.map((id) => ({
			id,
			status: "NOT_COMPLETED",
			evidence: "Requires a protected staging evidence artifact.",
		})),
	};
}

function placeholderMatrix() {
	return {
		version: 1,
		environments: (["development", "test", "staging", "production"] as const).map(
			(environment) => ({
				environment,
				environmentId: `not-completed/${environment}/environment`,
				resources: {
					database: `not-completed/${environment}/database`,
					mediaBucket: `not-completed/${environment}/bucket`,
					stripeWebhookScope: `not-completed/${environment}/stripe-webhook`,
					workflowEnvironment: `not-completed/${environment}/workflows`,
					posthogProject: `not-completed/${environment}/posthog`,
					sentryEnvironment: `not-completed/${environment}/sentry`,
					mailProvider: `not-completed/${environment}/mail`,
				},
			}),
		),
	};
}

describe("EzPic production certification", () => {
	it("keeps guest launch incomplete until every production guest boundary has recorded evidence", () => {
		const report = buildEzPicProductionCertification({
			environment: {},
			matrix: placeholderMatrix(),
			evidence: incompleteEvidence(),
		});

		expect(report.status).toBe("NOT_COMPLETED");
		expect(
			report.checks
				.filter((check) => check.id.startsWith("guest-"))
				.map(({ id, status }) => ({ id, status })),
		).toEqual([
			{ id: "guest-billed-sku-cost", status: "NOT_COMPLETED" },
			{ id: "guest-provider-hard-budget", status: "NOT_COMPLETED" },
			{ id: "guest-privacy-cleanup", status: "NOT_COMPLETED" },
			{ id: "guest-production-configuration", status: "NOT_COMPLETED" },
		]);
	});

	it("reports every unavailable external boundary as NOT_COMPLETED without echoing secrets", () => {
		const report = buildEzPicProductionCertification({
			environment: {
				NODE_ENV: "production",
				DATABASE_URL: "postgresql://operator:do-not-leak@private.invalid/production",
				BETTER_AUTH_SECRET: "do-not-leak",
			},
			matrix: placeholderMatrix(),
			evidence: incompleteEvidence(),
		});

		expect(report.status).toBe("NOT_COMPLETED");
		expect(report.checks.map((check) => check.id)).toEqual([
			"launch-environment",
			"environment-isolation",
			"staging-scenarios",
			"deployment-revision",
			"guest-billed-sku-cost",
			"guest-provider-hard-budget",
			"guest-privacy-cleanup",
			"guest-production-configuration",
		]);
		expect(report.checks.every((check) => check.status === "NOT_COMPLETED")).toBe(true);
		expect(JSON.stringify(report)).not.toContain("do-not-leak");
		expect(() => assertEzPicProductionCertificationComplete(report)).toThrow(/NOT_COMPLETED/);
	});

	it("binds guest billed-cost evidence to the exact legal public product and SKU", () => {
		const report = buildEzPicProductionCertification({
			environment: {
				GUEST_BILLED_SKU_COST_EVIDENCE_ID: "guest-cost-run-2026-09-07",
				GUEST_BILLED_SKU_COST_MICROS: "20000",
				GUEST_BILLED_SKU_PRODUCT_KEY: "image-gpt-image-2",
				GUEST_BILLED_SKU_KEY: "gpt-image-2-1k",
			},
			matrix: placeholderMatrix(),
			evidence: incompleteEvidence(),
		});

		expect(report.checks.find((check) => check.id === "guest-billed-sku-cost")).toMatchObject({
			id: "guest-billed-sku-cost",
			status: "PASS",
			evidence: "guest-cost-run-2026-09-07",
			productKey: "image-gpt-image-2",
			skuKey: "gpt-image-2-1k",
		});
		expect(JSON.stringify(report)).not.toContain("20000");
	});

	it.each([
		["image-nano-banana-2-lite", "gpt-image-2-1k"],
		["image-gpt-image-2", "gpt-image-2-2k"],
		["image-nano-banana-2-lite", "nano-banana-2-lite-1k"],
		["image-fast", "nano-banana-2-lite-1k"],
		["image-nano-banana-2-lite", "not-a-real-sku"],
	] as const)(
		"rejects mismatched or non-public guest cost evidence %s/%s",
		(productKey, skuKey) => {
			const report = buildEzPicProductionCertification({
				environment: {
					GUEST_BILLED_SKU_COST_EVIDENCE_ID: "guest-cost-run-2026-09-07",
					GUEST_BILLED_SKU_COST_MICROS: "20000",
					GUEST_BILLED_SKU_PRODUCT_KEY: productKey,
					GUEST_BILLED_SKU_KEY: skuKey,
				},
				matrix: placeholderMatrix(),
				evidence: incompleteEvidence(),
			});

			expect(report.checks.find((check) => check.id === "guest-billed-sku-cost")).toMatchObject({
				id: "guest-billed-sku-cost",
				status: "NOT_COMPLETED",
			});
		},
	);

	it("accepts only a report whose checks all passed", () => {
		const report: EzPicProductionCertification = {
			version: 1,
			status: "PASS",
			checks: [
				{ id: "launch-environment", status: "PASS", evidence: "validated" },
				{ id: "environment-isolation", status: "PASS", evidence: "validated" },
				{ id: "staging-scenarios", status: "PASS", evidence: "validated" },
				{ id: "deployment-revision", status: "PASS", evidence: "validated" },
				{ id: "guest-billed-sku-cost", status: "PASS", evidence: "validated" },
				{ id: "guest-provider-hard-budget", status: "PASS", evidence: "validated" },
				{ id: "guest-privacy-cleanup", status: "PASS", evidence: "validated" },
				{ id: "guest-production-configuration", status: "PASS", evidence: "validated" },
			],
		};
		expect(() => assertEzPicProductionCertificationComplete(report)).not.toThrow();
	});

	it("rejects a forged PASS report that omits a required guest boundary", () => {
		const report: EzPicProductionCertification = {
			version: 1,
			status: "PASS",
			checks: [
				{ id: "launch-environment", status: "PASS", evidence: "validated" },
				{ id: "environment-isolation", status: "PASS", evidence: "validated" },
				{ id: "staging-scenarios", status: "PASS", evidence: "validated" },
				{ id: "deployment-revision", status: "PASS", evidence: "validated" },
				{ id: "guest-billed-sku-cost", status: "PASS", evidence: "validated" },
				{ id: "guest-provider-hard-budget", status: "PASS", evidence: "validated" },
				{ id: "guest-privacy-cleanup", status: "PASS", evidence: "validated" },
			],
		};

		expect(() => assertEzPicProductionCertificationComplete(report)).toThrow(
			/guest-production-configuration/,
		);
	});
});
