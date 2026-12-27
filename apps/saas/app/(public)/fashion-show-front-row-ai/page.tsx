import { validVideoJobId } from "@media/lib/generator-navigation";
import { FRONT_ROW_SELECTION } from "@repo/config/front-row";
import shared from "@repo/i18n/translations/en/magi-2.json";
import { StudioShell } from "@shared/components/studio/StudioShell";
import { getMessages } from "next-intl/server";

import { happyWanPlan } from "../../../modules/happywan/plan.server";
import { estimate } from "../../../modules/happywan/studio";
import { FrontRowStudio } from "../../../modules/portrait-trends/components/FrontRowStudio";
import { TrendPage, trendMetadata } from "../../../modules/portrait-trends/components/TrendPage";
import type { PublicMetadataProps } from "../../../modules/public-content/lib/indexing";
import { applyPublicVideoSwitches } from "../../../modules/video-v1/public-availability.server";

export async function generateMetadata({ searchParams }: PublicMetadataProps) {
	return trendMetadata("fashion", await searchParams);
}

export default async function FashionShowPage({ searchParams }: PublicMetadataProps) {
	const search = (await searchParams) ?? {};
	const { videoV1 } = await getMessages({ locale: "en" });
	const { productKey, resolution, duration } = FRONT_ROW_SELECTION;
	const plans = await applyPublicVideoSwitches({ [productKey]: happyWanPlan()[productKey] });
	const plan = plans[productKey];
	return (
		<StudioShell>
			<TrendPage trend="fashion" search={search}>
				<FrontRowStudio
					initialJobId={validVideoJobId(
						typeof search.videoJob === "string" ? search.videoJob : null,
					)}
					resume={search.videoResume === "1"}
					available={plan.ready}
					estimate={estimate(plan.rates[resolution]!, duration)}
					messages={{
						videoV1,
						magi: {
							...shared,
							invalidSize:
								"Choose a photo with both sides between 240 and 8,000 pixels and a ratio of at most 8:1.",
							generate: "Generate video",
							unavailable:
								"Video generation is currently unavailable. Save the directions to try later.",
						},
					}}
				/>
			</TrendPage>
		</StudioShell>
	);
}
