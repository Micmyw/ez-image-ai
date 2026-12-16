import type { MediaJobEventsNamespace, MediaJobHub } from "./context";

async function unexpected(): Promise<never> {
	throw new Error("Unexpected job hub call");
}

export function jobEventsFixture(methods: Partial<MediaJobHub>): MediaJobEventsNamespace {
	const hub = {
		fetch: unexpected,
		imageResult: unexpected,
		publish: unexpected,
		offerGuestPreview: unexpected,
		...methods,
	};
	return { idFromName: (name) => name, get: () => hub };
}
