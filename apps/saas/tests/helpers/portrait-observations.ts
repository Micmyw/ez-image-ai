import { expect, type Page } from "@playwright/test";

import { captureConsentedGrowthEvents, type CapturedGrowthEvent } from "../growth-events";

export async function portraitObservations(page: Page, consent = true, catPreviews: string[] = []) {
	if (consent) await captureConsentedGrowthEvents(page);
	const events: string[] = [];
	await page.route("**/api/analytics/events", (route) => {
		const request = route.request();
		const { path, observations } = request.postDataJSON();
		for (const { event } of observations as { event: CapturedGrowthEvent }[]) {
			const { portrait, generation, homepageIdea, homepagePlacement } = event.properties;
			if (
				portrait ||
				event.name === "portrait_showcase_viewed" ||
				homepageIdea === "animal-twin" ||
				homepageIdea === "front-row" ||
				(event.name === "generation_action_observed" &&
					generation?.mediaKind === "video" &&
					["quote", "confirm"].includes(generation.phase))
			) {
				expect(observations).toHaveLength(1);
				expect(request.headers().referer).toBeUndefined();
				expect(request.postData()).not.toMatch(
					/five-am-pov|starving|Five more minutes|Can I eat now|It can wait|water can wait|fox-photo|\.webp|local-animal-job|videoResume|look=|happywan-owner|sealed-frame|original-v1|Image1|@example|instagram\.com|tiktok\.com|almushlily|pisukhd|7722848069514988807|DhNiZkwh5Jv/,
				);
				if (
					portrait?.tool === "hungry-cat" &&
					![
						"clicked",
						"upload_clicked",
						"photo_selected",
						"sign_in_clicked",
						"generate_clicked",
					].includes(portrait.step)
				) {
					catPreviews.push(
						[
							path,
							portrait.step,
							...("reference" in portrait
								? [portrait.reference]
								: "quality" in portrait
									? [portrait.quality]
									: []),
						].join(" "),
					);
					continue;
				}
				if (portrait)
					events.push(
						[
							path,
							portrait.tool,
							portrait.step,
							...(portrait.step === "clicked" ? [portrait.entry] : []),
						].join(" "),
					);
				else if (homepageIdea)
					events.push([path, homepageIdea, event.name, homepagePlacement].join(" "));
				else if (generation) events.push([path, generation.phase].join(" "));
				else events.push([path, event.name].join(" "));
			}
		}
		return route.fulfill({ json: { accepted: true } });
	});
	return events;
}
