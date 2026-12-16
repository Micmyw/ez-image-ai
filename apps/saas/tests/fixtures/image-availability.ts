import type { Page } from "@playwright/test";

import { imageCatalog } from "../../modules/media/lib/image-catalog";

// Tests select availability only. Use the same local model and pricing data as the UI.
export function disabledExcept(...keys: string[]) {
	return imageCatalog.products.map(({ key }) => key).filter((key) => !keys.includes(key));
}

export function observeGenerationSubmissions(page: Page) {
	const submissions: string[] = [];
	page.on("request", (request) => {
		if (
			request.method() === "POST" &&
			/\/api\/rpc\/media\/(submitGeneration|submitGuestGeneration)(?:\?|$)/.test(request.url())
		)
			submissions.push(request.url());
	});
	return submissions;
}
