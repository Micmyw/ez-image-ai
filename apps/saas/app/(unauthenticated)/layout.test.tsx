import { sessionQueryKey } from "@auth/lib/api";
import { hydrate, HydrationBoundary, QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

import AuthLayout from "./layout";

const request = vi.hoisted(() => vi.fn<() => Promise<Headers>>());
vi.mock("next/headers", () => ({ headers: request }));
vi.mock("next-intl/server", () => ({
	getTranslations: async () => (key: string) => key,
	getMessages: async () => ({ auth: {} }),
}));
vi.mock("@auth/components/AuthProviders", () => ({ AuthProviders: "providers" }));
vi.mock("@shared/components/AuthWrapper", () => ({ AuthWrapper: "wrapper" }));

describe("initial sign-in document", () => {
	it("hydrates only an empty session which never overwrites a newer login", async () => {
		request.mockResolvedValueOnce(new Headers({ cookie: "NEXT_LOCALE=fr; consent=false" }));
		const form = await AuthLayout({ children: "login" });
		expect(form.type).toBe(HydrationBoundary);
		const client = new QueryClient();
		hydrate(client, form.props.state);
		expect(client.getQueryCache().getAll()).toHaveLength(1);
		expect(client.getQueryData(sessionQueryKey)).toBeNull();
		client.setQueryData(sessionQueryKey, { user: { id: "member" } }, { updatedAt: 1 });
		hydrate(client, form.props.state);
		expect(client.getQueryData(sessionQueryKey)).toEqual({ user: { id: "member" } });
	});

	it.each([
		["rsc", "1"],
		["next-router-state-tree", "[]"],
		["cookie", "__Secure-better-auth.session_token=guest"],
		["cookie", "better-auth.session_data.0=encrypted"],
		["cookie", "__Host-better-auth.state=oauth"],
		["authorization", "Bearer example"],
	])("keeps the live read for %s", async (key, value) => {
		request.mockResolvedValueOnce(new Headers({ [key]: value }));
		expect((await AuthLayout({ children: "signup" })).type).toBe("providers");
	});
});
