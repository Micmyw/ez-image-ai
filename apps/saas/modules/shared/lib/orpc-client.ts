import { createORPCClient, onError } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import type { ApiRouterClient } from "@repo/api/orpc/router";

const link = new RPCLink({
	url: (_options, path, input) => {
		if (typeof window === "undefined") {
			throw new Error("RPCLink is not allowed on the server side.");
		}
		const claiming =
			path.join("/") === "media/submitGuestGeneration" &&
			input &&
			typeof input === "object" &&
			"claimDraft" in input &&
			input.claimDraft;
		return `${window.location.origin}${claiming ? "/draft/continue/rpc" : "/api/rpc"}`;
	},
	headers: async () => ({}),
	interceptors: [
		onError((error) => {
			if (error instanceof Error && error.name === "AbortError") {
				return;
			}

			console.error(error);
		}),
	],
});

export const orpcClient: ApiRouterClient = createORPCClient(link);
