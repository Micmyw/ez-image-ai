import { authDraftId } from "@auth/lib/auth-draft-storage";
import { getSession } from "@auth/lib/server";
import { AccountInputPreparation, CreatorWorkspace } from "@media/components/CreatorWorkspace";
import {
	hasEditorRecoveryRequest,
	resolveEditorAllowedProductKeys,
	resolveEditorAllowedImageSkuKeys,
} from "@media/lib/editor-recovery";
import {
	buildEditAgainRecoveryCandidate,
	resolveEditorRecovery,
} from "@media/lib/editor-recovery.server";
import { getPublicProductCatalog } from "@repo/ai";
import { publicAccountInputCopyStatus } from "@repo/api/modules/media/lib/account-input-copy-status";
import { getCurrentExecutableRouteGraphOptions } from "@repo/api/modules/media/lib/executable-route-graph";
import { materializeImageResultForEdit } from "@repo/api/modules/media/lib/image-result";
import { EZPIC_PRODUCT_KEYS, IMAGE_SKU_KEYS } from "@repo/config/client";
import { DEFAULT_IMAGE_MODEL, NANO_BANANA_2_LITE_1K } from "@repo/config/guest-trial";
import {
	findEffectivePaidSubscription,
	findEligibleImageEditParentForOwner,
	getClaimedGenerationDraft,
} from "@repo/database";
import { db } from "@repo/database/client";
import { hasSpendablePurchasedImageCredits } from "@repo/database/media-image-credit-access";
import { getServerQueryClient } from "@shared/lib/server";
import { dehydrate, HydrationBoundary } from "@tanstack/react-query";
import { getTranslations } from "next-intl/server";
import { cookies } from "next/headers";
import type { ReactNode } from "react";

import { sharedPhotoStyle } from "../../../landing/lib/quick-start-ideas";
import type { PublicMediaCatalog } from "../../lib/public-catalog-query";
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
	requireReference = false,
	preferExplicitBrowserDraft = false,
	sourceOnlyPrompt = "",
	sourceActions,
}: {
	searchParams: Promise<CreatePageFilters>;
	requireReference?: boolean;
	preferExplicitBrowserDraft?: boolean;
	sourceOnlyPrompt?: string;
	sourceActions?: ReactNode;
}) {
	const session = await getSession();
	const filters = await searchParams;
	const cookieStore = await cookies();
	const restoringBrowserDraft =
		preferExplicitBrowserDraft &&
		(authDraftId(filters.authDraft) ||
			filters.resume === "workspace" ||
			filters.upgrade === "complete");
	const draftId =
		restoringBrowserDraft || sharedPhotoStyle(filters.example)
			? undefined
			: cookieStore.get("media_claimed_draft")?.value;
	const requested = hasEditorRecoveryRequest(filters, draftId);
	let candidate: { productKey: string | null; input: Record<string, unknown> } | null = null;
	let sourceAsset: {
		id: string;
		status: string;
		mimeType: string;
		deletedAt: Date | null;
	} | null = null;
	let parentJobId: string | null = null;
	let claimedDraft = false;

	const queryClient = getServerQueryClient();
	const [subscription] = await Promise.all([
		session
			? findEffectivePaidSubscription({ ownerType: "USER", ownerId: session.user.id }, db)
			: null,
		queryClient.prefetchQuery({
			queryKey: ["media-catalog"],
			queryFn: async () => getPublicProductCatalog(await getCurrentExecutableRouteGraphOptions()),
			staleTime: 5 * 60_000,
		}),
	]);
	const hasPaidImageAccess =
		Boolean(subscription) ||
		Boolean(session && (await hasSpendablePurchasedImageCredits(session.user.id, db)));
	const allowedProductKeys = hasPaidImageAccess
		? [...EZPIC_PRODUCT_KEYS]
		: resolveEditorAllowedProductKeys(subscription?.plan.metadata, subscription?.plan.name);
	const allowedImageSkuKeys = hasPaidImageAccess
		? [...IMAGE_SKU_KEYS]
		: resolveEditorAllowedImageSkuKeys(subscription?.plan.metadata, subscription?.plan.name);

	if (session && !filters.draftError) {
		if (filters.asset) {
			const resultJobId = filters.parentJob ?? filters.reuseJob;
			if (resultJobId)
				await materializeImageResultForEdit(resultJobId, session.user.id, filters.asset);
			sourceAsset = await findEditorSourceAsset(filters.asset, session.user.id);
			const parent = filters.parentJob
				? await findEligibleImageEditParentForOwner(
						{
							ownerType: "USER",
							ownerId: session.user.id,
							parentJobId: filters.parentJob,
							sourceAssetId: filters.asset,
						},
						db,
					)
				: null;
			if (!filters.parentJob || parent) {
				parentJobId = parent?.parentJobId ?? null;
				// A text result has no edit-session parent. Recover its frozen public
				// selection only from an owned, successful job bound to this output.
				const textResult =
					!parent && filters.reuseJob && sourceAsset
						? await db.generationJob.findFirst({
								where: {
									id: filters.reuseJob,
									ownerType: "USER",
									ownerId: session.user.id,
									status: {
										in: ["SUCCEEDED", "FINALIZING", "PROVIDER_PENDING", "PROVIDER_RUNNING"],
									},
									assets: { some: { role: "OUTPUT", assetId: filters.asset } },
								},
								select: { productKey: true, inputSnapshot: true },
							})
						: null;
				const sourceModel = sourceOnlyPrompt ? NANO_BANANA_2_LITE_1K : DEFAULT_IMAGE_MODEL;
				candidate = parent
					? buildEditAgainRecoveryCandidate(parent, filters.asset)
					: filters.reuseJob
						? textResult && isTextImageSnapshot(textResult.inputSnapshot)
							? buildEditAgainRecoveryCandidate(textResult, filters.asset)
							: null
						: {
								productKey: sourceModel.productKey,
								input: {
									kind: "image-to-image",
									prompt: sourceOnlyPrompt,
									sourceAssetId: filters.asset,
									skuKey: sourceModel.skuKey,
									aspectRatio: "auto",
								},
							};
			} else {
				sourceAsset = null;
			}
		} else if (filters.reuseJob) {
			const job = await db.generationJob.findFirst({
				where: {
					id: filters.reuseJob,
					ownerType: "USER",
					ownerId: session.user.id,
				},
				select: { productKey: true, inputSnapshot: true },
			});
			if (job) {
				candidate = {
					productKey: job.productKey,
					input: job.inputSnapshot as Record<string, unknown>,
				};
				const sourceAssetId = candidate.input.sourceAssetId;
				if (typeof sourceAssetId === "string") {
					sourceAsset = await findEditorSourceAsset(sourceAssetId, session.user.id);
				}
			}
		} else if (draftId) {
			const draft = await getClaimedGenerationDraft({ draftId, userId: session.user.id }, db);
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
				sourceAsset = await findEditorSourceAsset(sourceAssetId, session.user.id);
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
		const catalog = queryClient.getQueryData<PublicMediaCatalog>(["media-catalog"]);
		const selection =
			catalog &&
			resultVersionSelection(
				catalog.products,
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
	const recovery = resolveEditorRecovery({
		requested,
		candidate,
		sourceAsset,
		allowedProductKeys,
		allowedImageSkuKeys,
	});

	return (
		<HydrationBoundary state={dehydrate(queryClient)}>
			<CreatorWorkspace
				key={
					filters.resultVersion && filters.asset
						? `${filters.asset}:${filters.resultVersion}`
						: undefined
				}
				requireReference={requireReference}
				claimedDraft={claimedDraft}
				initialDraft={recovery.initialDraft}
				parentJobId={parentJobId}
				allowedProductKeys={allowedProductKeys}
				allowedImageSkuKeys={allowedImageSkuKeys}
				restoreState={recovery.restoreState}
				restoreNotice={recovery.notice}
			/>
			{filters.asset && recovery.restoreState === "ready" && sourceActions}
		</HydrationBoundary>
	);
}

function isTextImageSnapshot(value: unknown): boolean {
	return Boolean(
		value &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		(value as Record<string, unknown>).kind === "text-to-image",
	);
}

async function findEditorSourceAsset(assetId: string, userId: string) {
	return db.mediaAsset.findFirst({
		where: { id: assetId, ownerType: "USER", ownerId: userId },
		select: { id: true, status: true, mimeType: true, deletedAt: true },
	});
}
