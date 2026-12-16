import { onError } from "@orpc/client";
import { RPCHandler } from "@orpc/server/fetch";
import { logger } from "@repo/logs";

import { safeRpcError } from "./handler-support";
import type { ApiRequestContext } from "./procedures";

export function createRpcHandler(
	router: ConstructorParameters<typeof RPCHandler<ApiRequestContext>>[0],
) {
	return new RPCHandler<ApiRequestContext>(router, {
		clientInterceptors: [
			onError((error) => {
				logger.error("oRPC request failed", safeRpcError(error));
			}),
		],
	});
}
