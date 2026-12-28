import { validVideoJobId } from "@media/lib/generator-navigation";
import { HUNGRY_CAT_SELECTION } from "@repo/config/hungry-cat";
import common from "@repo/i18n/translations/en/magi-2.json";
import { StudioShell } from "@shared/components/studio/StudioShell";
import { getMessages } from "next-intl/server";

import { HungryCatStudio } from "../../../modules/hungry-cat/HungryCatStudio";
import { hungryCatPlan } from "../../../modules/hungry-cat/plan.server";
import { TrendPage, trendMetadata } from "../../../modules/portrait-trends/components/TrendPage";
import type { PublicMetadataProps } from "../../../modules/public-content/lib/indexing";
import { applyPublicVideoSwitches } from "../../../modules/video-v1/public-availability.server";

export async function generateMetadata({ searchParams }: PublicMetadataProps) {
	return trendMetadata("cat", await searchParams);
}

export default async function HungryCatPage({ searchParams }: PublicMetadataProps) {
	const search = (await searchParams) ?? {};
	const { productKey } = HUNGRY_CAT_SELECTION;
	const [{ videoV1 }, plans] = await Promise.all([
		getMessages({ locale: "en" }),
		applyPublicVideoSwitches({ [productKey]: hungryCatPlan() }),
	]);
	return (
		<StudioShell>
			<TrendPage trend="cat" search={search}>
				<HungryCatStudio
					initialJobId={validVideoJobId(
						typeof search.videoJob === "string" ? search.videoJob : null,
					)}
					resume={search.videoResume === "1"}
					available={plans[productKey].ready}
					prices={plans[productKey].prices}
					messages={{
						videoV1,
						magi: {
							...common,
							invalidSize:
								"Use a photo with each side between 256 and 5,760 pixels. The long side can be up to 2.5 times the short side.",
							generate: "Make my cat video",
							soundOn: "English dialogue and sound effects",
						},
					}}
				/>
			</TrendPage>
		</StudioShell>
	);
}
