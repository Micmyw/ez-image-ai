import { editorProcedure } from "./editor-routes";
import { apiDocsPath, apiSpecPath, initializeOnce } from "./handler-support";
import type { ApiRequestContext } from "./procedures";

type RouterModule = { router: Parameters<typeof import("./rpc-handler").createRpcHandler>[0] };

function handlers(loadRouter: () => Promise<RouterModule>) {
	return {
		rpc: initializeOnce(async () => {
			const [protocol, { router }] = await Promise.all([import("./rpc-handler"), loadRouter()]);
			return protocol.createRpcHandler(router);
		}),
		rest: initializeOnce(async () => {
			const [protocol, { router }] = await Promise.all([import("./openapi-handler"), loadRouter()]);
			return protocol.createOpenApiHandler(router);
		}),
	};
}

const application = handlers(() => import("./router"));
// Only the finite set of registered procedures can create handlers.
// A rejected construction retries through initializeOnce, never through another route.
const loaded = new Map<() => Promise<RouterModule>, ReturnType<typeof handlers>>();

function handlersFor(method: string, path: string) {
	const endpoint = editorProcedure(method, path);
	if (!endpoint) return application;
	let cached = loaded.get(endpoint);
	if (!cached) {
		cached = handlers(endpoint);
		loaded.set(endpoint, cached);
	}
	return cached;
}

const getOpenApiReferenceHandler = initializeOnce(async () =>
	(await import("./openapi-reference")).createOpenApiReferenceHandler(),
);

export async function handleProcedure(request: Request, path: string, context: ApiRequestContext) {
	const routes = handlersFor(request.method, path);
	if (path.startsWith("/api/rpc/")) {
		return (await routes.rpc()).handle(request, { prefix: "/api/rpc", context });
	}
	const options = { prefix: "/api", context } as const;
	const result = await (await routes.rest()).handle(request, options);
	if (result.matched || request.method !== "GET") return result;

	const pathname = path.replace(/\/$/, "");
	if (pathname !== `/api${apiDocsPath}` && pathname !== `/api${apiSpecPath}`) return result;
	return (await getOpenApiReferenceHandler()).handle(request, options);
}
