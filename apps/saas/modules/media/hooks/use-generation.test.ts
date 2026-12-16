import { EZPIC_PRODUCT_KEYS } from "@repo/config/client";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

import { refreshGenerationQueries, requireEditorProductKey } from "./use-generation";

describe("generation query refresh", () => {
	it("accepts every stable editor product key exposed by the public config", () => {
		for (const productKey of EZPIC_PRODUCT_KEYS) {
			expect(requireEditorProductKey(productKey)).toBe(productKey);
		}
		expect(() => requireEditorProductKey("image-provider-model-id")).toThrow("PRODUCT_UNAVAILABLE");
	});

	it("refreshes both balances and owner history when funding is unknown", async () => {
		const client = new QueryClient();
		const invalidateQueries = vi.spyOn(client, "invalidateQueries");

		await refreshGenerationQueries(client, "owner-a");

		expect(invalidateQueries).toHaveBeenCalledTimes(3);
		expect(invalidateQueries).toHaveBeenNthCalledWith(1, {
			queryKey: ["media-jobs", {}, "owner-a"],
		});
		expect(invalidateQueries).toHaveBeenNthCalledWith(2, {
			queryKey: ["media-credit-account", "owner-a"],
			exact: true,
		});
		expect(invalidateQueries).toHaveBeenNthCalledWith(3, {
			queryKey: ["media-image-pass-balance", "owner-a"],
			exact: true,
		});
	});

	it("invalidates all filters for only the submitting account", async () => {
		const client = new QueryClient();
		const active = ["media-jobs", { status: "active" }, "owner-a"];
		const all = ["media-jobs", {}, "owner-a"];
		const other = ["media-jobs", {}, "owner-b"];
		for (const key of [active, all, other]) client.setQueryData(key, []);
		await refreshGenerationQueries(client, "owner-a", true, "CREDITS");
		expect(client.getQueryState(active)?.isInvalidated).toBe(true);
		expect(client.getQueryState(all)?.isInvalidated).toBe(true);
		expect(client.getQueryState(other)?.isInvalidated).toBe(false);
		client.clear();
	});
});
