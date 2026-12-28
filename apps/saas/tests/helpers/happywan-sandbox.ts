import type { Page } from "@playwright/test";
import {
	getVideoModelOptions,
	HAPPYWAN_VIDEO_KEYS,
	type HappyWanVideoKey,
} from "@repo/config/video-models";
import {
	HAPPYWAN_RETAIL_PRICE_VERSION,
	resolveHappyWanRetailCredits,
	VIDEO_RETAIL_PRICE_VERSION,
} from "@repo/config/video-pricing.server";

import { addSessionCookieHint } from "./session-cookie";

type Request = {
	productKey: HappyWanVideoKey;
	resolution: string;
	duration: number;
	mode: "text-to-video" | "image-to-video";
	sound: boolean;
};
function costs(
	input: Request | (Omit<Request, "productKey"> & { productKey: "video-minimax-h3" }),
	annual: boolean,
) {
	const { standardCredits, annualCredits } =
		input.productKey === "video-minimax-h3"
			? input.resolution === "768p"
				? { standardCredits: 181n, annualCredits: 132n }
				: { standardCredits: 511n, annualCredits: 293n }
			: resolveHappyWanRetailCredits(input);
	const credits = annual ? annualCredits : standardCredits;
	return {
		credits: String(credits),
		pricing: {
			policyVersion:
				input.productKey === "video-minimax-h3"
					? VIDEO_RETAIL_PRICE_VERSION
					: HAPPYWAN_RETAIL_PRICE_VERSION,
			audience: annual ? "annual" : "standard",
			credits: String(credits),
			standardCredits: String(standardCredits),
			annualCredits: String(annualCredits),
			savedCredits: String(standardCredits - credits),
			annualSavingsCredits: String(standardCredits - annualCredits),
		},
	};
}

export async function happyWanSandbox(
	page: Page,
	signedIn = false,
	studio: "happywan" | "hungry-cat" = "happywan",
) {
	if (signedIn) await addSessionCookieHint(page);
	const products = studio === "hungry-cat" ? (["video-minimax-h3"] as const) : HAPPYWAN_VIDEO_KEYS;
	const state = {
		signedIn,
		balance: "5000",
		annual: false,
		failedClip: false,
		loseResponse: false,
		uploads: 0,
		price: "82",
		width: 1600,
		height: 900,
		errors: [] as string[],
		clips: [] as string[],
		received: [] as Record<string, unknown>[],
	};
	page.on("pageerror", (error) => state.errors.push(error.message));
	await page.context().route("**/*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return route.abort();
		if (url.pathname.startsWith("/videos/happywan/") && url.pathname.endsWith(".mp4")) {
			state.clips.push(url.pathname);
			if (state.failedClip) return route.fulfill({ status: 503 });
		}
		if (url.pathname === "/happywan-test-upload") return route.fulfill({ status: 200 });
		if (!url.pathname.startsWith("/api/")) return route.continue();
		if (url.pathname === "/api/auth/get-session")
			return route.fulfill({
				json: state.signedIn
					? {
							session: {
								id: "happywan-session",
								userId: "happywan-owner",
								token: "fixture",
								expiresAt: new Date(Date.now() + 3600000).toISOString(),
							},
							user: {
								id: "happywan-owner",
								name: "Test Editor",
								email: "editor@example.test",
								emailVerified: true,
								isAnonymous: false,
								onboardingComplete: true,
								role: "user",
								image: null,
							},
						}
					: null,
			});
		const rpc = url.pathname.split("/api/rpc/")[1];
		const reply = (json: unknown) => route.fulfill({ json: { json } });
		switch (rpc) {
			case "notifications/unreadCount":
				return reply({ count: 0 });
			case "notifications/getPreferences":
				return reply({ disabled: [] });
			case "payments/listPurchases":
				return reply([]);
			case "payments/getPendingSubscriptionCheckout":
				return reply(null);
			case "payments/getProviderAvailability":
			case "payments/getCreditPackProviderAvailability":
				return reply({ providers: [] });
			case "media/getCreditAccount":
				return reply({ spendableCredits: state.balance, reservedCredits: "0" });
			case "media/getDailyCheckIn":
				return reply({ day: "2026-12-13", checkedIn: false, streakDays: 0, rewardCredits: 2 });
			case "videoV1/availability":
				return reply({ available: true });
			case "videoV1/catalog":
				return reply({
					available: true,
					accessAllowed: true,
					maxInputBytes: 10_000_000,
					reasons: [],
					pricingValidUntil: null,
					models: products.map((productKey) => ({
						productKey,
						available: true,
						reasons: [],
						options: (["text-to-video", "image-to-video"] as const).flatMap((mode) =>
							getVideoModelOptions(productKey, mode)
								.filter((option) =>
									studio === "hungry-cat"
										? mode === "image-to-video" &&
											option.aspectRatio === "source" &&
											option.duration === 15
										: option.aspectRatio === "16:9",
								)
								.map((option) => ({
									...option,
									mode,
									available: true,
									reasons: [],
									...costs({ ...option, productKey, mode }, state.annual),
								})),
						),
					})),
				});
			case "videoV1/uploads/create":
				state.uploads++;
				return reply({
					sessionId: "happywan-test",
					uploadUrl: url.origin + "/happywan-test-upload",
					method: "PUT",
					expiresAt: new Date(Date.now() + 60000).toISOString(),
				});
			case "videoV1/uploads/complete":
				return reply({
					assetId: "sealed-frame",
					status: "VERIFYING",
					mimeType: "image/png",
					width: state.width,
					height: state.height,
				});
		}
		const job = {
			jobId: studio + "-accepted",
			stage: "GENERATING",
			credits: state.price,
			creditState: "RESERVED",
			canPlay: false,
			failureCode: null,
			updatedAt: new Date().toISOString(),
		};
		if (rpc === "videoV1/jobs/get") return reply(job);
		if (rpc === "videoV1/jobs/submit" || rpc === "videoV1/jobs/create") {
			const body = request.postDataJSON().json;
			state.received.push(body);
			if (state.loseResponse) {
				state.loseResponse = false;
				return route.abort("connectionreset");
			}
			const current = costs(body.request, state.annual);
			state.price = current.credits;
			if (rpc === "videoV1/jobs/create") return reply({ ...job, ...current });
			if (body.expectedCredits !== current.credits)
				return reply({
					kind: "quote_only",
					quote: {
						quoteId: "updated",
						...current,
						expiresAt: new Date(Date.now() + 60000).toISOString(),
						requestFingerprint: "fixture",
					},
				});
			return reply({ kind: "created", state: { ...job, ...current } });
		}
		return route.fulfill({ status: 503 });
	});
	return state;
}
