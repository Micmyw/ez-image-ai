import { EFFECT_EDITOR_RETURN_COOKIE } from "@repo/config/guest-trial";

export { EFFECT_EDITOR_RETURN_COOKIE };

export function readEffectEditorReturnCookie(header: string | null): string | null {
	try {
		const entry = header
			?.split(";")
			.find((value) => value.trim().startsWith(`${EFFECT_EDITOR_RETURN_COOKIE}=`));
		return entry
			? decodeURIComponent(entry.trim().slice(EFFECT_EDITOR_RETURN_COOKIE.length + 1))
			: null;
	} catch {
		return null;
	}
}
