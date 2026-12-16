import { QueryClient, type Query } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	client: null as QueryClient | null,
	user: { id: "owner-a", isAnonymous: false } as { id: string; isAnonymous: boolean } | null,
	options: null as {
		queryKey: unknown[];
		queryFn: () => unknown;
		enabled: boolean;
		retry: boolean;
		staleTime: (query: {
			state: { dataUpdatedAt: number; data?: { pricingValidUntil?: string | null } };
		}) => number;
		refetchInterval: (query: {
			state: { data?: { pricingValidUntil?: string | null } };
		}) => number | false;
		refetchIntervalInBackground: boolean;
	} | null,
	cleanups: [] as Array<() => void>,
}));
vi.mock("react", () => ({
	useEffect: (effect: () => void | (() => void)) => {
		const cleanup = effect();
		if (cleanup) fixture.cleanups.push(cleanup);
	},
}));
vi.mock("@auth/hooks/use-session", () => ({ useSession: () => ({ user: fixture.user }) }));
vi.mock("@shared/lib/orpc-query-utils", () => ({
	orpc: {
		payments: { listPurchases: { queryKey: () => [["payments", "listPurchases"], { input: {} }] } },
	},
}));
vi.mock("@tanstack/react-query", async (original) => ({
	...(await original<typeof import("@tanstack/react-query")>()),
	useQueryClient: () => fixture.client,
	useQuery: (options: typeof fixture.options) => {
		fixture.options = options;
		return {};
	},
}));
vi.mock("@shared/lib/orpc-client", () => ({
	orpcClient: {
		videoV1: { availability: vi.fn(async () => ({ available: true })), catalog: vi.fn() },
	},
}));

import { videoApi } from "./api";
import { useVideoAvailability } from "./use-video-availability";

beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers();
	fixture.client = new QueryClient();
	fixture.user = { id: "owner-a", isAnonymous: false };
	fixture.options = null;
	fixture.cleanups = [];
});
afterEach(() => {
	for (const cleanup of fixture.cleanups) cleanup();
	fixture.client?.clear();
	vi.useRealTimers();
});

describe("video navigation query", () => {
	it("loads only availability and scopes the cache to the signed-in owner", async () => {
		useVideoAvailability();
		expect(fixture.options?.queryKey).toEqual(["video-v1", "availability", "owner-a"]);
		await fixture.options?.queryFn();
		expect(videoApi.availability).toHaveBeenCalledOnce();
		expect(videoApi.catalog).not.toHaveBeenCalled();
		expect(fixture.options?.retry).toBe(false);
		fixture.user = { id: "owner-b", isAnonymous: false };
		useVideoAvailability();
		expect(fixture.options?.queryKey).toEqual(["video-v1", "availability", "owner-b"]);
	});
	it.each([null, { id: "guest", isAnonymous: true }])(
		"does not query for a visitor or anonymous principal",
		(user) => {
			fixture.user = user;
			useVideoAvailability();
			expect(fixture.options?.enabled).toBe(false);
		},
	);
	it("does not keep server-rendered availability fresh past a qualification deadline", () => {
		useVideoAvailability();
		const now = Date.now();
		for (const seconds of [-1, 5, 60]) {
			const state = {
				dataUpdatedAt: now,
				data: { pricingValidUntil: new Date(now + seconds * 1000).toISOString() },
			};
			expect(fixture.options!.staleTime({ state })).toBe(
				Math.min(30_000, Math.max(0, seconds * 1000)),
			);
		}
	});
	it("wakes only at a known future qualification expiry", () => {
		vi.useFakeTimers();
		useVideoAvailability();
		expect(fixture.options?.refetchInterval({ state: {} })).toBe(false);
		expect(
			fixture.options?.refetchInterval({
				state: { data: { pricingValidUntil: new Date(0).toISOString() } },
			}),
		).toBe(false);
		expect(
			fixture.options?.refetchInterval({
				state: { data: { pricingValidUntil: new Date(Date.now() + 5_000).toISOString() } },
			}),
		).toBe(5_025);
		expect(fixture.options?.refetchIntervalInBackground).toBe(false);
	});
	it("does not refetch for a public offer, initial personal badge or organization purchase", () => {
		const client = fixture.client!;
		const invalidate = vi.spyOn(client, "invalidateQueries");
		useVideoAvailability();
		client.setQueryData([["payments", "getImagePassOffer"]], { available: true });
		client.setQueryData([["payments", "listPurchases"], { input: {} }], []);
		const organization = [["payments", "listPurchases"], { input: { organizationId: "org" } }];
		client.setQueryData(organization, []);
		client.setQueryData(organization, [{ id: "changed-subscription" }]);
		expect(invalidate).not.toHaveBeenCalled();
	});
	it.each(["success", "invalidate"])(
		"refreshes this owner's availability on payment %s",
		(action) => {
			const client = fixture.client!;
			const key = [["payments", "listPurchases"], { input: {} }];
			client.setQueryData(key, []);
			const invalidate = vi.spyOn(client, "invalidateQueries");
			useVideoAvailability();
			client.setQueryData(["unrelated"], {});
			expect(invalidate).not.toHaveBeenCalled();
			if (action === "success") client.setQueryData(key, [{ id: "changed-subscription" }]);
			else (client.getQueryCache().find({ queryKey: key }) as Query).invalidate();
			expect(invalidate).toHaveBeenCalledWith(
				{ queryKey: ["video-v1", "availability", "owner-a"], exact: true },
				{ cancelRefetch: false },
			);
		},
	);
});
