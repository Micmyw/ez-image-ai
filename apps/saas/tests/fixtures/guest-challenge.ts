import type { Page } from "@playwright/test";

// Do not contact Turnstile or reuse a challenge between upload and Generate.
export async function mockGuestChallenge(page: Page) {
	await page.addInitScript(() => {
		const live = new Set<string>();
		let nextId = 0;
		const actions: string[] = [];
		Object.defineProperty(window, "guestChallengeActions", { value: actions });
		Object.defineProperty(window, "liveGuestChallenges", { get: () => live.size });
		Object.defineProperty(window, "turnstile", {
			value: {
				render(
					_container: HTMLElement,
					options: { action: string; callback: (token: string) => void },
				) {
					actions.push(options.action);
					const id = `fixture-widget-${++nextId}`;
					live.add(id);
					queueMicrotask(() => {
						if (live.has(id)) options.callback(`fixture-turnstile-${id}`);
					});
					return id;
				},
				remove(id: string) {
					live.delete(id);
				},
			},
			configurable: true,
		});
	});
}
