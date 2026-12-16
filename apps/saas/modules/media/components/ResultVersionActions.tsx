"use client";

import { Button } from "@repo/ui/components/button";
import { trackBrowserGrowthEvent } from "@repo/utils/lib/growth-analytics-browser";
import { orpcClient } from "@shared/lib/orpc-client";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { useRef, useState } from "react";

import type { GenerationFormValues } from "../lib/form-schema";
import { imageCatalog } from "../lib/image-catalog";
import { resultVersionSelection } from "../lib/result-version";

export function ResultVersionActions({
	jobId,
	assetId,
	input,
	textResult,
	guest,
}: {
	jobId: string;
	assetId: string;
	input: Pick<
		GenerationFormValues,
		"productKey" | "skuKey" | "aspectRatio" | "outputFormat" | "background"
	>;
	textResult?: boolean;
	guest?: { registered: boolean; onSignIn: (draftId: string) => Promise<void> };
}) {
	const t = useTranslations("studio.photoStyles");
	const busy = useRef(false);
	const [preparing, setPreparing] = useState(false);
	const [failed, setFailed] = useState(false);
	return (
		<div className="mt-3 gap-2 flex flex-wrap items-center">
			{(["variation", "print"] as const).map((version) => {
				const selection = resultVersionSelection(
					imageCatalog.products,
					input.productKey,
					input,
					version,
				);
				if (!selection) return null;
				const label = t(version === "print" ? "printVersion" : "newVersion");
				const recordChoice = () =>
					void trackBrowserGrowthEvent({
						name: "result_version_selected",
						properties: { resultVersion: version },
					});
				if (!guest) {
					const query = new URLSearchParams({
						asset: assetId,
						[textResult ? "reuseJob" : "parentJob"]: jobId,
						resultVersion: version,
					});
					return (
						<Button
							key={version}
							variant="secondary"
							onClick={recordChoice}
							render={(props) => (
								<Link {...props} prefetch={false} href={`/create?${query}`}>
									{label}
								</Link>
							)}
						>
							{label}
						</Button>
					);
				}
				async function prepareGuestVersion() {
					if (busy.current || !guest || !selection) return;
					busy.current = true;
					recordChoice();
					setPreparing(true);
					setFailed(false);
					try {
						const [{ saveAuthDraft }, { readColoringSourceImage }] = await Promise.all([
							import("@auth/lib/auth-draft-storage"),
							import("../../coloring/lib/source-image"),
						]);
						const access = await orpcClient.media.getGuestAssetAccessUrl({
							assetId,
							jobId,
							disposition: "inline",
						});
						const file = await readColoringSourceImage(access.url, {
							signal: AbortSignal.timeout(20_000),
						});
						const draft = await saveAuthDraft({
							file,
							values: {
								...selection,
								productKey: input.productKey,
								sourceAssetId: "",
								prompt: t(version === "print" ? "printPrompt" : "variationPrompt"),
							},
							returnPath: "/create",
							sourceOwnerId: null,
							parentJobId: null,
						});
						if (!draft) throw new Error("Draft unavailable");
						if (guest.registered) window.location.assign(draft.returnPath);
						else await guest.onSignIn(draft.id);
					} catch {
						setFailed(true);
					} finally {
						busy.current = false;
						setPreparing(false);
					}
				}
				return (
					<Button
						key={version}
						type="button"
						variant="secondary"
						disabled={preparing}
						onClick={() => void prepareGuestVersion()}
					>
						{label}
					</Button>
				);
			})}
			{failed && (
				<span role="alert" className="text-sm">
					{t("versionFailed")}
				</span>
			)}
		</div>
	);
}
