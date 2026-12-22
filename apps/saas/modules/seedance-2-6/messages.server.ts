import de from "@repo/i18n/translations/de/seedance-2-6.json";
import en from "@repo/i18n/translations/en/seedance-2-6.json";
import es from "@repo/i18n/translations/es/seedance-2-6.json";
import fr from "@repo/i18n/translations/fr/seedance-2-6.json";

import { magiMessages } from "../magi-2/messages.server";

// Reuse the shared video action dialog and uploader in the requested language.
export function seedanceActions(locale: string, invalidSize: string) {
	const shared = magiMessages(locale);
	const { generate, signIn, unavailable } = seedanceMessages(locale).studio;
	const keys = [
		"copy",
		"copied",
		"copyFail",
		"undo",
		"uploadLocal",
		"referenceHint",
		"imageLoad",
		"imageError",
		"oneImage",
		"reselect",
		"localOnly",
		"unavailableRef",
		"cancel",
		"estimate",
		"cost",
		"unit",
		"unsignedLogin",
		"shorter",
		"longer",
		"previous",
		"next",
		"seconds",
		"pending",
		"safety",
		"priceDetail",
		"tryPrompt",
		"soundOn",
		"soundOff",
		"viewCredits",
		"shorterOption",
		"shortfall",
		"remainder",
		"refresh",
	] as const;
	return {
		...Object.fromEntries(keys.map((key) => [key, shared[key]])),
		invalidSize,
		generate,
		signIn,
		unavailable,
	};
}

const dictionaries: Record<string, typeof en> = { en, de, es, fr };

export function seedanceMessages(locale: string) {
	return dictionaries[locale] ?? en;
}

export type StudioCopy = typeof en.studio;
