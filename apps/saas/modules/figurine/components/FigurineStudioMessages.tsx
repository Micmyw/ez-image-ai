"use client";

import type { UnifiedAppMessages } from "@repo/i18n";
import { NextIntlClientProvider, useLocale, useMessages } from "next-intl";
import type { PropsWithChildren } from "react";

export function FigurineStudioMessages({
	studio,
	children,
}: PropsWithChildren<{ studio: UnifiedAppMessages["figurine"]["studio"] }>) {
	const messages = useMessages();
	const locale = useLocale();
	return (
		<NextIntlClientProvider
			locale={locale}
			messages={{ ...messages, figurine: { ...messages.figurine, studio } }}
		>
			{children}
		</NextIntlClientProvider>
	);
}
