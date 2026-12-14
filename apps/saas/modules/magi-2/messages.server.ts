import de from "@repo/i18n/translations/de/magi-2.json";
import en from "@repo/i18n/translations/en/magi-2.json";
import es from "@repo/i18n/translations/es/magi-2.json";
import fr from "@repo/i18n/translations/fr/magi-2.json";

const dictionaries: Record<string, typeof en> = { en, de, es, fr };

export function magiMessages(locale: string) {
	return dictionaries[locale] ?? en;
}
