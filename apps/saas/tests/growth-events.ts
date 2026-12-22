import type { Page } from "@playwright/test";
import { ANALYTICS_CONSENT_VERSION } from "@repo/utils/lib/analytics-policy";
import type { GrowthAnalyticsEvent } from "@repo/utils/lib/growth-analytics";

const saasUrl = process.env.NEXT_PUBLIC_SAAS_URL ?? "http://localhost:3000";

export type CapturedGrowthEvent = GrowthAnalyticsEvent;

export async function captureConsentedGrowthEvents(page: Page): Promise<CapturedGrowthEvent[]> {
	await page.context().addCookies([
		{ name: "consent", value: "true", url: saasUrl },
		{ name: "consent_version", value: ANALYTICS_CONSENT_VERSION, url: saasUrl },
	]);
	const events: CapturedGrowthEvent[] = [];
	await page.exposeFunction("__recordEzPicGrowthEvent", (event: CapturedGrowthEvent) => {
		events.push(event);
	});
	await page.addInitScript(() => {
		window.addEventListener("ezpic:growth-event", (event) => {
			const record = (
				window as typeof window & {
					__recordEzPicGrowthEvent: (detail: unknown) => Promise<void>;
				}
			).__recordEzPicGrowthEvent;
			void record((event as CustomEvent).detail);
		});
	});
	return events;
}

export async function captureStarterEvents(page: Page, baseURL: string) {
	const clicks: { path: string; entry: string; id: string }[] = [];
	const views: string[] = [];
	const actions: [string, string][] = [];
	const origin = new URL(baseURL).origin;
	await page.route(
		(url) => url.origin !== origin,
		(route) => route.abort(),
	);
	await page.route("**/api/analytics/policy", (route) =>
		route.fulfill({ json: { requiresOptIn: true, privacySignal: false } }),
	);
	await page.route("**/api/analytics/traffic", (route) => route.fulfill({ status: 204 }));
	await page.route("**/api/analytics/events", (route) => {
		const { path, observations } = route.request().postDataJSON();
		for (const { id, event } of observations) {
			const entry = event.properties.starterEntry;
			if (event.name === "starter_plan_clicked") clicks.push({ path, entry, id });
			else if (event.name === "starter_plan_viewed") views.push(entry);
			else if (event.name.startsWith("starter_")) actions.push([event.name, entry]);
		}
		return route.fulfill({ json: { accepted: true } });
	});
	return { clicks, views, actions };
}
