import { ImageStudioShell } from "@shared/components/ImageEditorSession";
import { getBaseUrl } from "@shared/lib/base-url";
import { getTranslations } from "next-intl/server";
import Link from "next/link";
import { Suspense } from "react";

import { FigurineStudio } from "../../../modules/figurine/components/FigurineStudio";
import { FigurineStudioMessages } from "../../../modules/figurine/components/FigurineStudioMessages";
import { FIGURINE_PATH, parseFigurinePreset } from "../../../modules/figurine/lib/presets";
import { ImageToolWorkspace } from "../../../modules/image-tools/components/ImageToolWorkspace";
import { PublicFooterLinks } from "../../../modules/public-content/components/PublicFooterLinks";
import {
	publicPageIndexing,
	type PublicMetadataProps,
} from "../../../modules/public-content/lib/indexing";
import { createPublicPageMetadata } from "../../../modules/public-content/lib/metadata";

export async function generateMetadata({ searchParams }: PublicMetadataProps) {
	const search = await searchParams;
	const { locale } = publicPageIndexing(FIGURINE_PATH, search);
	const t = await getTranslations({ locale, namespace: "figurine.meta" });
	const metadata = createPublicPageMetadata({
		path: FIGURINE_PATH,
		title: t("title"),
		description: t("description"),
		searchParams: search,
		index: true,
	});
	const image = new URL("/images/figurine/camera.webp", getBaseUrl()).href;
	return {
		...metadata,
		openGraph: { ...metadata.openGraph, images: [image] },
		twitter: { ...metadata.twitter, images: [image] },
	};
}

export default async function PhotoToFigurinePage({ searchParams }: PublicMetadataProps) {
	const search = (await searchParams) ?? {};
	const { locale } = publicPageIndexing(FIGURINE_PATH, search);
	const t = await getTranslations({ locale });
	const editorFilters = Object.fromEntries(
		Object.entries(search).filter(
			(entry): entry is [string, string] => typeof entry[1] === "string",
		),
	);
	return (
		<ImageStudioShell>
			<main lang={locale}>
				<FigurineStudioMessages studio={t.raw("figurine.studio")}>
					<FigurineStudio
						variant="tool"
						locale={locale}
						initialPreset={parseFigurinePreset(search.look)}
					>
						<Suspense fallback={<output aria-live="polite">{t("imageToImage.loading")}</output>}>
							<ImageToolWorkspace
								searchParams={Promise.resolve(editorFilters)}
								preferExplicitBrowserDraft
							/>
						</Suspense>
						<Link
							className="mt-3 text-sm inline-block underline underline-offset-4"
							href="/terms#prohibited-content"
							prefetch={false}
						>
							{t("home.contentPolicyNotice.label")}
						</Link>
					</FigurineStudio>
				</FigurineStudioMessages>
			</main>
			<footer className="py-10 container">
				<PublicFooterLinks />
			</footer>
		</ImageStudioShell>
	);
}
