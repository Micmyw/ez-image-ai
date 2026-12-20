import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const translate = Object.assign(
	(key: string, values?: Record<string, unknown>) => {
		if (key === "pricing.monthlyCredits") return `Localized credits ${String(values?.credits)}`;
		if (key === "pricing.monthlyImageAllowance")
			return `Localized images ${String(values?.minimum)}-${String(values?.maximum)} at ${String(values?.minimumCredits)}-${String(values?.maximumCredits)}`;
		if (key === "pricing.monthlyFixedImageAllowance")
			return `Localized images ${String(values?.count)} at ${String(values?.credits)}`;
		if (key === "pricing.creditExpiry") return "Localized monthly expiry";
		if (key === "pricing.welcomeCredits")
			return `Localized lifetime credits ${String(values?.credits)}`;
		if (key === "pricing.welcomeImageAllowance")
			return `Localized lifetime images ${String(values?.count)} at ${String(values?.credits)}`;
		if (key === "pricing.welcomeCreditExpiry") return "Localized no monthly refill";
		if (key === "pricing.concurrentEdits") return `Localized concurrency ${String(values?.count)}`;
		if (key === "pricing.maximumInputSize") return `Localized size ${String(values?.megabytes)}`;
		return `Localized ${key}`;
	},
	{ raw: (key: string) => ({ contract: `Localized ${key}.contract` }) },
);

vi.mock("next-intl", () => ({ useTranslations: () => translate }));

import { usePlanData } from "./plan-data";

describe("SaaS plan data", () => {
	it("localizes every plan's canonical credits and input limit", () => {
		let planData: ReturnType<typeof usePlanData>["planData"] | undefined;
		function Probe() {
			planData = usePlanData().planData;
			return null;
		}

		renderToStaticMarkup(<Probe />);

		expect(planData?.free?.features.slice(0, 5)).toEqual([
			"Localized lifetime credits 8",
			"Localized lifetime images 2 at 5",
			"Localized no monthly refill",
			"Localized size 10",
			"Localized pricing.products.free.features.contract",
		]);
		expect(planData?.starter?.features.slice(0, 5)).toEqual([
			"Localized credits 250",
			"Localized images 2-50 at 5-100",
			"Localized monthly expiry",
			"Localized size 20",
			"Localized pricing.products.starter.features.contract",
		]);
		expect(planData?.creator?.features.slice(0, 5)).toEqual([
			"Localized credits 700",
			"Localized images 7-140 at 5-100",
			"Localized monthly expiry",
			"Localized size 20",
			"Localized pricing.products.creator.features.contract",
		]);
		expect(planData?.ultimate?.features.slice(0, 5)).toEqual([
			"Localized credits 1800",
			"Localized images 18-360 at 5-100",
			"Localized monthly expiry",
			"Localized size 20",
			"Localized pricing.products.ultimate.features.contract",
		]);
		expect(planData?.studio?.features.slice(0, 5)).toEqual([
			"Localized credits 3000",
			"Localized images 30-600 at 5-100",
			"Localized monthly expiry",
			"Localized size 20",
			"Localized pricing.products.studio.features.contract",
		]);
	});
});
