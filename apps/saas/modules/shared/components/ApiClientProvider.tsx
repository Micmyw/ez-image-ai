"use client";

import { sessionQueryKey } from "@auth/lib/api";
import { createQueryClient } from "@shared/lib/query-client";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PropsWithChildren } from "react";

let clientQueryClientSingleton: QueryClient;
function getQueryClient(initialNoSession: boolean) {
	if (typeof window !== "undefined" && clientQueryClientSingleton)
		return clientQueryClientSingleton;

	const client = createQueryClient();
	// Seed once before analytics and the header mount. Never overwrite a login
	// or repopulate an explicitly cleared cache on a later navigation.
	// A subsequent server session must win even when the browser clock runs ahead.
	if (initialNoSession) client.setQueryData(sessionQueryKey, null, { updatedAt: 0 });
	if (typeof window !== "undefined") clientQueryClientSingleton = client;
	return client;
}

export function ApiClientProvider({
	children,
	initialNoSession = false,
}: PropsWithChildren<{ initialNoSession?: boolean }>) {
	const queryClient = getQueryClient(initialNoSession);

	return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}
