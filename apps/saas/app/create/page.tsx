import { getSession } from "@auth/lib/server";
import {
	RegisteredEditor,
	type CreatePageFilters,
} from "@media/components/editor/RegisteredEditor";
import { isAnonymousUser } from "@repo/auth/lib/anonymous-boundary";
import { MainAccountBoundary } from "@shared/components/MainAccountBoundary";
import { RegisteredWorkspaceBoundary } from "@shared/components/RegisteredWorkspaceBoundary";
import { getLocale, getTranslations } from "next-intl/server";

import { LandingPage } from "../../modules/landing/components/LandingPage";
import { SharedPhotoStyleVisit } from "../../modules/landing/components/SharePhotoStyle";
import { sharedPhotoStyle } from "../../modules/landing/lib/quick-start-ideas";
import type { PublicMetadataProps } from "../../modules/public-content/lib/indexing";
import { createPublicPageMetadata } from "../../modules/public-content/lib/metadata";

export async function generateMetadata(props: PublicMetadataProps) {
	const { searchParams } = props ?? {};
	const locale = await getLocale();
	const t = await getTranslations();
	return createPublicPageMetadata({
		searchParams: await searchParams,
		path: "/create",
		title: locale === "en" ? "AI Image to Image Editor" : t("home.hero.title"),
		description:
			locale === "en"
				? "Upload a reference image, choose an available AI model, and describe your edit."
				: t("home.hero.subtitle"),
		index: true,
	});
}

export default async function CreatePage({
	searchParams = Promise.resolve({}),
}: {
	searchParams?: Promise<CreatePageFilters>;
}) {
	const [session, filters] = await Promise.all([getSession(), searchParams]);
	const styleId = sharedPhotoStyle(filters.example);
	const visit = styleId ? <SharedPhotoStyleVisit styleId={styleId} /> : null;
	if (!session || isAnonymousUser(session.user))
		return (
			<>
				{visit}
				<LandingPage workspace />
			</>
		);
	return (
		<RegisteredWorkspaceBoundary>
			<MainAccountBoundary editor={{ path: "/create", params: filters }}>
				{visit}
				<LandingPage workspace editor={<RegisteredEditor searchParams={searchParams} />} />
			</MainAccountBoundary>
		</RegisteredWorkspaceBoundary>
	);
}
