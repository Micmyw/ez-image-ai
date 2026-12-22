import { ImagePassPurchase } from "@payments/components/ImagePassPurchase";
import { IMAGE_PASS_OFFER_SUMMARY } from "@repo/config/image-pass-summary";
import { ConsentBanner } from "@shared/components/ConsentBanner";
import { NextIntlClientProvider } from "next-intl";
import { getMessages, getTranslations } from "next-intl/server";

import { LandingArtwork } from "../../../modules/landing/components/LandingArtwork";

import styles from "../../../modules/payments/components/ImagePassPurchase.module.css";

const examples = [
	"lunar-greenhouse",
	"emerald-fashion",
	"velvet-fox",
	"porcelain-tide",
	"tangerine-camera",
];

export const dynamic = "force-dynamic";
export const revalidate = 0;
type PageProps = {
	searchParams: Promise<{ intentId?: string | string[]; canceled?: string | string[] }>;
};
export async function generateMetadata({ searchParams }: PageProps) {
	const t = await getTranslations("imagePass");
	const params = await searchParams;
	const returning = params.intentId !== undefined || params.canceled !== undefined;
	return {
		title: returning ? t("returnTitle") : t("pageTitle", { units: IMAGE_PASS_OFFER_SUMMARY.units }),
		robots: { index: false, follow: false },
	};
}
export default async function ImagePassPage({ searchParams }: PageProps) {
	const params = await searchParams;
	const { imagePass } = await getMessages();
	const intentId = typeof params.intentId === "string" ? params.intentId.trim() : undefined;
	return (
		<div className={`ezpic-auth-shell ${styles.shell}`}>
			<ConsentBanner checkout />
			<main className={styles.page}>
				<NextIntlClientProvider messages={{ imagePass }}>
					<ImagePassPurchase
						artwork={examples.map((key) => (
							<LandingArtwork key={key} src={`/examples/case-${key}.webp`} alt="" sizes="106px" />
						))}
						intentId={intentId && intentId.length <= 128 ? intentId : undefined}
						canceled={params.canceled !== undefined}
					/>
				</NextIntlClientProvider>
			</main>
		</div>
	);
}
