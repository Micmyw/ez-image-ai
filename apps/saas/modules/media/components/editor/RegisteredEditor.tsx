import { getSession } from "@auth/lib/server";
import { AccountInputPreparation, CreatorWorkspace } from "@media/components/CreatorWorkspace";
import { getEditorAccount } from "@media/lib/editor-account.server";
import {
	hasEditorRecoveryRequest,
	resolveEditorAllowedProductKeys,
	resolveEditorAllowedImageSkuKeys,
} from "@media/lib/editor-recovery";
import {
	buildEditAgainRecoveryCandidate,
	resolveEditorRecovery,
} from "@media/lib/editor-recovery.server";
import { imageCatalog } from "@media/lib/image-catalog";
import { publicAccountInputCopyStatus } from "@repo/api/modules/media/lib/account-input-copy-status";
import { currentMediaAssetVerificationBoundary } from "@repo/api/modules/media/lib/asset-authorization";
import {
	EZPIC_PRODUCT_KEYS,
	getImageProductSelectionContract,
	IMAGE_SKU_KEYS,
} from "@repo/config/client";
import { DEFAULT_IMAGE_MODEL, NANO_BANANA_2_LITE_1K } from "@repo/config/guest-trial";
import { DEFAULT_REFERENCE_IMAGE_PRODUCT } from "@repo/config/reference-image-editor";
import { getSnapshotReader } from "@repo/database/client";
import {
	getEditorReference,
	getEditorJobInput,
	getEditorJobOutput,
	getClaimedGenerationDraft,
} from "@repo/database/media-editor";
import { getTranslations } from "next-intl/server";
import { cookies } from "next/headers";
import type { ReactNode } from "react";

import { sharedPhotoStyle } from "../../../landing/lib/quick-start-ideas";
import { resultVersionSelection } from "../../lib/result-version";

export interface CreatePageFilters {
	example?: string;
	model?: string;
	authDraft?: string;
	resume?: string;
	upgrade?: string;
	reuseJob?: string;
	asset?: string;
	draftError?: string;
	parentJob?: string;
	resultVersion?: string;
}

export async function RegisteredEditor({
	searchParams,
	withSidebar = true,
	requireReference = false,
	referencePair = false,
	preferExplicitBrowserDraft = false,
	sourceOnlyPrompt = "",
	sourceActions,
}: {
	searchParams: Promise<CreatePageFilters>;
	withSidebar?: boolean;
	requireReference?: boolean;
	referencePair?: boolean;
	preferExplicitBrowserDraft?: boolean;
	sourceOnlyPrompt?: string;
	sourceActions?: ReactNode;
}) {
	const [session, filters] = await Promise.all([getSession(), searchParams]);
	// Never let a stale server claim replace an explicit sign-in draft, even if its ID is invalid.
	const restoringBrowserDraft =
		filters.authDraft !== undefined ||
		(preferExplicitBrowserDraft &&
			(filters.resume === "workspace" || filters.upgrade === "complete"));
	const draftId =
		!session ||
		filters.draftError ||
		filters.asset ||
		filters.reuseJob ||
		restoringBrowserDraft ||
		sharedPhotoStyle(filters.example)
			? undefined
			: (await cookies()).get("media_claimed_draft")?.value;
	const requested = hasEditorRecoveryRequest(filters, draftId);
	let candidate: { productKey: string | null; input: Record<string, unknown> } | null = null;
	let sourceAsset: Awaited<ReturnType<typeof getEditorReference>> = null;
	let reusedJob: Awaited<ReturnType<typeof getEditorJobInput>> = null;
	let parentJobId: string | null = null;
	let claimedDraft = false;

	if (session && requested && !filters.draftError) {
		const ownerId = session.user.id;
		const reader = getSnapshotReader();
		const owner = { ownerId, verification: currentMediaAssetVerificationBoundary() };
		const jobId = filters.parentJob || filters.reuseJob;
		if (filters.asset && jobId) {
			const request = {
				...owner,
				jobId,
				assetId: filters.asset,
				parent: Boolean(filters.parentJob),
			};
			let output = await getEditorJobOutput(request, reader);
			if (output?.pending) {
				const { materializeImageResultForEdit } =
					await import("@repo/api/modules/media/lib/image-result");
				await materializeImageResultForEdit(jobId, ownerId, filters.asset);
				// The background import can win even if this action wrote nothing.
				output = await getEditorJobOutput(request, reader);
			}
			if (output?.asset) {
				sourceAsset = output.asset;
				parentJobId = filters.parentJob || null;
				candidate = buildEditAgainRecoveryCandidate(output, filters.asset);
			}
		} else if (filters.asset) {
			sourceAsset = await getEditorReference({ ...owner, assetId: filters.asset }, reader);
			const sourceModel = referencePair
				? {
						productKey: DEFAULT_REFERENCE_IMAGE_PRODUCT,
						skuKey: getImageProductSelectionContract(DEFAULT_REFERENCE_IMAGE_PRODUCT)!
							.defaultSkuKey,
					}
				: sourceOnlyPrompt
					? NANO_BANANA_2_LITE_1K
					: DEFAULT_IMAGE_MODEL;
			candidate = {
				productKey: sourceModel.productKey,
				input: {
					kind: "image-to-image",
					prompt: sourceOnlyPrompt,
					sourceAssetId: filters.asset,
					skuKey: sourceModel.skuKey,
					aspectRatio: "auto",
				},
			};
		} else if (filters.reuseJob) {
			reusedJob = await getEditorJobInput({ ...owner, jobId: filters.reuseJob }, reader);
			if (reusedJob) {
				candidate = { productKey: reusedJob.productKey, input: reusedJob.inputSnapshot };
				sourceAsset = reusedJob.asset;
			}
		} else if (draftId) {
			const draft = await getClaimedGenerationDraft({ draftId, userId: ownerId }, reader);
			// A pending input deliberately has no usable source asset. Keep it out of
			// recovery parsing and the generator until the account copy is approved.
			if (draft?.preparation && draft.preparation.status !== "READY") {
				return (
					<AccountInputPreparation
						key={`${session.user.id}:${draftId}`}
						draftId={draftId}
						ownerId={session.user.id}
						initialStatus={publicAccountInputCopyStatus(draft.preparation)}
					/>
				);
			}
			candidate = draft;
			claimedDraft = Boolean(candidate);
			const sourceAssetId = candidate?.input.sourceAssetId;
			if (typeof sourceAssetId === "string") {
				sourceAsset = await getEditorReference({ ...owner, assetId: sourceAssetId }, reader);
			}
		}
	}

	if (
		candidate?.productKey &&
		sourceAsset &&
		filters.asset &&
		(filters.parentJob || filters.reuseJob) &&
		(filters.resultVersion === "print" || filters.resultVersion === "variation")
	) {
		const selection = resultVersionSelection(
			imageCatalog.products,
			candidate.productKey,
			candidate.input,
			filters.resultVersion,
		);
		if (selection) {
			const t = await getTranslations("studio.photoStyles");
			candidate = {
				...candidate,
				input: {
					kind: "image-to-image",
					sourceAssetId: sourceAsset.id,
					...selection,
					prompt: t(filters.resultVersion === "print" ? "printPrompt" : "variationPrompt"),
				},
			};
		} else candidate = null;
	}
	const paid = (await getEditorAccount(withSidebar))?.account.hasPaidImageAccess;
	const allowedProductKeys = paid
		? [...EZPIC_PRODUCT_KEYS]
		: resolveEditorAllowedProductKeys(undefined, undefined);
	const allowedImageSkuKeys = paid
		? [...IMAGE_SKU_KEYS]
		: resolveEditorAllowedImageSkuKeys(undefined, undefined);
	const recovery = resolveEditorRecovery({
		requested,
		candidate,
		sourceAsset,
		referencePair:
			referencePair && session
				? {
						ownerId: session.user.id,
						referenceAsset: reusedJob?.referenceAsset ?? null,
						temporaryReference: reusedJob?.temporaryReference,
						referenceTemporary: reusedJob?.referenceTemporary,
					}
				: undefined,
		allowedProductKeys,
		allowedImageSkuKeys,
	});

	return (
		<>
			<CreatorWorkspace
				key={
					referencePair
						? JSON.stringify([
								session?.user.id,
								filters.reuseJob,
								filters.asset,
								filters.resultVersion,
							])
						: filters.resultVersion && filters.asset
							? `${filters.asset}:${filters.resultVersion}`
							: undefined
				}
				requireReference={requireReference}
				claimedDraft={claimedDraft}
				initialDraft={recovery.initialDraft}
				temporaryReference={recovery.temporaryReference}
				secondaryReference={recovery.secondaryReference}
				parentJobId={parentJobId}
				allowedProductKeys={allowedProductKeys}
				allowedImageSkuKeys={allowedImageSkuKeys}
				restoreState={recovery.restoreState}
				restoreNotice={recovery.notice}
			/>
			{filters.asset && recovery.restoreState === "ready" && sourceActions}
		</>
	);
}
