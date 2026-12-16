import { sharedPhotoStyle } from "./quick-start-ideas";

const RECOVERY_KEY = "ezpic:inline-guest-trial:v2";

export function rememberInlineGuestTrial(): void {
	try {
		window.sessionStorage.setItem(
			RECOVERY_KEY,
			JSON.stringify({
				path: window.location.pathname,
				sharedStyle: sharedPhotoStyle(new URLSearchParams(window.location.search).get("example")),
				expiresAt: Date.now() + 24 * 60 * 60_000,
			}),
		);
	} catch {
		// The current mounted trial and its server-side result remain available.
	}
}

export function shouldRestoreInlineGuestTrial(): boolean {
	try {
		const saved = JSON.parse(window.sessionStorage.getItem(RECOVERY_KEY) ?? "null");
		return (
			saved?.path === window.location.pathname &&
			saved.sharedStyle ===
				sharedPhotoStyle(new URLSearchParams(window.location.search).get("example")) &&
			saved.expiresAt > Date.now()
		);
	} catch {
		return false;
	}
}
