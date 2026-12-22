import type { AnyProcedure } from "@orpc/server";
import { GUEST_UPLOAD_PATH } from "@repo/config/guest-trial";

type AppRouter = typeof import("./router").router;
type Endpoint = () => Promise<{ router: Record<string, Record<string, AnyProcedure>> }>;
const post = new Map<string, Endpoint>();
const get = new Map<string, Endpoint>();

// The Worker and Hono share this exact allowlist. Keep every runtime import
// lazy. Reading one task must not initialize history, payments or submission.
function register<Group extends keyof AppRouter>(group: Group) {
	return <Key extends keyof AppRouter[Group] & string>(
		key: Key,
		load: () => Promise<Record<Key, AnyProcedure>>,
		rest?: { get: string } | { postOnly: string },
	) => {
		const endpoint = async () => ({ router: { [group]: { [key]: (await load())[key] } } });
		if (rest && "postOnly" in rest) post.set(rest.postOnly, endpoint);
		else {
			post.set(`/api/rpc/${group}/${key}`, endpoint);
			if (rest) get.set(rest.get, endpoint);
		}
	};
}

const media = register("media");
media("getDailyCheckIn", () => import("../modules/media/procedures/daily-check-in"));
media("claimDailyCheckIn", () => import("../modules/media/procedures/daily-check-in"));
media("getInviteRewards", () => import("../modules/media/procedures/invite-rewards"));
media("createInviteLink", () => import("../modules/media/procedures/invite-rewards"));
media("deleteAsset", () => import("../modules/media/procedures/delete-asset"));
media(
	"getAccountInputCopyStatus",
	() => import("../modules/media/procedures/get-account-input-copy-status"),
);
media("getAssetAccessUrl", () => import("../modules/media/procedures/get-asset-access-url"));
media("getCreditAccount", () => import("../modules/media/procedures/get-credit-account"));
media("getEditSession", () => import("../modules/media/procedures/get-edit-session"));
media("getGuestAssetAccessUrl", () => import("../modules/media/procedures/get-guest-job"));
media("getGuestEligibility", () => import("../modules/media/procedures/get-guest-eligibility"));
media("getGuestJob", () => import("../modules/media/procedures/get-guest-job"));
media("getImagePassBalance", () => import("../modules/media/procedures/get-image-pass-balance"));
media("getJob", () => import("../modules/media/procedures/get-job"));
media(
	"getTemporaryReferenceStatus",
	() => import("../modules/media/procedures/get-temporary-reference-status"),
);
media("listAssets", () => import("../modules/media/procedures/list-assets"));
media("listEditSessions", () => import("../modules/media/procedures/list-edit-sessions"));
media("listJobs", () => import("../modules/media/procedures/list-jobs"));
media("renameEditSession", () => import("../modules/media/procedures/rename-edit-session"));
media("createQuote", () => import("../modules/media/procedures/create-quote"));
media("submitGeneration", () => import("../modules/media/procedures/submit-generation"));
media("retryGeneration", () => import("../modules/media/procedures/retry-generation"));
media("cancelGeneration", () => import("../modules/media/procedures/cancel-generation"));
media("beginGuestLinkIntent", () => import("../modules/media/procedures/begin-guest-link-intent"));
media(
	"completeGuestLinkIntent",
	() => import("../modules/media/procedures/complete-guest-link-intent"),
);
media("submitGuestGeneration", () => import("../modules/media/procedures/submit-guest-generation"));
media("saveReferencePrompt", () => import("../modules/media/procedures/save-reference-prompt"));
media(
	"getGenerationDuration",
	() => import("../modules/media/procedures/get-generation-duration"),
	{ get: "/api/media/generation-duration" },
);
media("getGuestCapability", () => import("../modules/media/procedures/get-guest-capability"), {
	get: "/api/media/guest-capability",
});
media(
	"completeGuestDraftUpload",
	() => import("../modules/media/procedures/complete-guest-upload"),
	{ postOnly: "/api/media/guest-drafts/upload-completions" },
);

const payments = register("payments");
payments("listPurchases", () => import("../modules/payments/procedures/list-purchases"));
payments(
	"getCreditPackProviderAvailability",
	() => import("../modules/payments/procedures/get-credit-pack-provider-availability"),
);
payments(
	"getProviderAvailability",
	() => import("../modules/payments/procedures/get-provider-availability"),
);
payments(
	"getPendingSubscriptionCheckout",
	() => import("../modules/payments/procedures/pending-subscription-checkout"),
);
payments(
	"getSubscriptionCompensation",
	() => import("../modules/payments/procedures/subscription-compensation"),
);
payments("getImagePassOffer", () => import("../modules/payments/procedures/get-image-pass-offer"), {
	get: "/api/payments/image-pass-offer",
});

const portraits = register("portraitPacks");
const loadPortraits = async () =>
	(await import("../modules/portrait-packs/pack")).portraitPacksRouter;
portraits("status", loadPortraits);
portraits("open", loadPortraits);

const analytics = register("analytics");
analytics(
	"traffic",
	async () => ({ traffic: (await import("../modules/analytics/traffic")).ingestAggregateTraffic }),
	{ postOnly: "/api/analytics/traffic" },
);
analytics(
	"ingest",
	async () => ({ ingest: (await import("../modules/analytics/ingest")).ingestGrowthEvent }),
	{ postOnly: "/api/analytics/events" },
);
analytics("syncPvuvConsent", () => import("../modules/analytics/procedures/sync-pvuv-consent"));
register("notifications")(
	"unreadCount",
	() => import("../modules/notifications/procedures/unread-count"),
);
register("videoV1")("availability", () => import("../modules/video-v1/navigation"));
export const VIDEO_NAVIGATION_RPC_PATH = "/api/rpc/videoV1/availability";

export function editorProcedure(method: string, path: string) {
	return method === "POST" ? post.get(path) : method === "GET" ? get.get(path) : undefined;
}

// Only exact JSON actions. OAuth redirects, verification links and other
// browser navigations remain on the website.
const authActions = new Set([
	"/api/auth/sign-in/anonymous",
	"/api/auth/sign-in/email",
	"/api/auth/sign-in/social",
	"/api/auth/one-tap/callback",
	"/api/auth/update-user",
]);
export function editorRequestKind(method: string, path: string) {
	if ((method === "GET" || method === "HEAD") && path === "/api/ready") return "readiness";
	if (
		method === "POST" &&
		(path === GUEST_UPLOAD_PATH || path === "/api/media/temporary-references")
	)
		return "upload";
	if (
		(method === "GET" && path === "/api/auth/get-session") ||
		(method === "POST" && authActions.has(path)) ||
		editorProcedure(method, path) !== undefined
	)
		return "editor";
	return undefined;
}
