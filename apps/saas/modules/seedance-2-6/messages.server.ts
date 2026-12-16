import de from "@repo/i18n/translations/de/seedance-2-6.json";
import en from "@repo/i18n/translations/en/seedance-2-6.json";
import es from "@repo/i18n/translations/es/seedance-2-6.json";
import fr from "@repo/i18n/translations/fr/seedance-2-6.json";

const dictionaries: Record<string, typeof en> = { en, de, es, fr };

export function seedanceMessages(locale: string) {
	return dictionaries[locale] ?? en;
}

export type StudioCopy = typeof en.studio;
