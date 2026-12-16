import { sessionQueryKey } from "@auth/lib/api";
import { dehydrate, hydrate, QueryClient, useQueryClient } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiClientProvider } from "./ApiClientProvider";

function renderClient(initialNoSession: boolean) {
	let client!: QueryClient;
	function Probe() {
		client = useQueryClient();
		return null;
	}
	renderToStaticMarkup(
		<ApiClientProvider initialNoSession={initialNoSession}>
			<Probe />
		</ApiClientProvider>,
	);
	return client;
}

describe("first document session", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("keeps the anonymous hint scoped to one server render", () => {
		expect(renderClient(true).getQueryData(sessionQueryKey)).toBeNull();
		expect(renderClient(false).getQueryState(sessionQueryKey)).toBeUndefined();
	});

	it("allows a registered workspace to hydrate even if the browser clock runs ahead", () => {
		const client = renderClient(true);
		const server = new QueryClient();
		const member = { user: { id: "member" } };
		server.setQueryData(sessionQueryKey, member, { updatedAt: Date.now() - 60_000 });
		hydrate(client, dehydrate(server));
		expect(client.getQueryData(sessionQueryKey)).toEqual(member);
	});

	it("skips the initial read but respects invalidation, login and clearing in one document", async () => {
		vi.stubGlobal("window", {});
		const client = renderClient(true);
		const member = { user: { id: "member" } };
		const queryFn = vi.fn(async () => member);
		const options = { queryKey: sessionQueryKey, queryFn, staleTime: Infinity };
		expect(await client.fetchQuery(options)).toBeNull();
		expect(queryFn).not.toHaveBeenCalled();
		await client.invalidateQueries({ queryKey: sessionQueryKey });
		expect(await client.fetchQuery(options)).toEqual(member);
		expect(queryFn).toHaveBeenCalledOnce();
		expect(renderClient(true).getQueryData(sessionQueryKey)).toEqual(member);
		client.clear();
		expect(renderClient(true).getQueryState(sessionQueryKey)).toBeUndefined();
	});
});
