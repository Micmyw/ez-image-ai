// Workers builds use this module in Next's server bundle. The outer Worker installs
// one immutable set of module loaders. No user, database client or I/O lives here.
type ServerApi = {
	fetch(request: Request): Promise<Response>;
	loadAuth(): Promise<typeof import("@repo/auth")>;
};
const key = Symbol.for("ezpic.website.api.v1");
const runtime = globalThis as typeof globalThis & { [key]?: ServerApi };

export function installServerApi(api: ServerApi) {
	if (runtime[key] && runtime[key] !== api) throw new Error("WEBSITE_API_ALREADY_REGISTERED");
	if (!runtime[key]) Object.defineProperty(runtime, key, { value: Object.freeze(api) });
}

function serverApi() {
	const api = runtime[key];
	if (!api) throw new Error("WEBSITE_API_NOT_REGISTERED");
	return api;
}

export const app = {
	fetch: (request: Request) => serverApi().fetch(request),
};

// Only the async Better Auth calls used by server components and server-side
// procedures cross this boundary. Preserve headers, options, hooks and errors.
function method(name: keyof typeof import("@repo/auth").auth.api) {
	return async (...args: unknown[]) => {
		const { auth } = await serverApi().loadAuth();
		return Reflect.apply(auth.api[name], auth.api, args);
	};
}

export const auth = {
	api: {
		getSession: method("getSession"),
		getFullOrganization: method("getFullOrganization"),
		listOrganizations: method("listOrganizations"),
		listUserAccounts: method("listUserAccounts"),
		listPasskeys: method("listPasskeys"),
		getInvitation: method("getInvitation"),
	},
};
