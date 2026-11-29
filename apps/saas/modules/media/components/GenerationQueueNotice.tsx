"use client";

import { useTranslations } from "next-intl";

export function GenerationQueueNotice({ wait }: { wait: { eligibleAt: string; seconds: number } }) {
	const t = useTranslations("media.status");
	return (
		<p className="mt-2 text-sm text-muted-foreground">
			<time dateTime={wait.eligibleAt}>{t("queueWait", { seconds: wait.seconds })}</time>
		</p>
	);
}
