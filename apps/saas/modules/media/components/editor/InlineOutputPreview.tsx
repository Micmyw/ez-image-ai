"use client";

import { useSession } from "@auth/hooks/use-session";
import { saasGrowthFunnel } from "@shared/lib/growth-analytics";
import { useTranslations } from "next-intl";
import { useContext, useEffect, useRef, useState, type ReactEventHandler, type Ref } from "react";

import type { EditorProductKey } from "../../lib/editor-recovery";
import { recordOutputLoaded } from "../../lib/preview-timing";
import { BeforeAfterSlider } from "./BeforeAfterSlider";
import { LocalReferencePreview } from "./local-reference-preview";
import { usePrivateAssetPreview } from "./use-private-asset-preview";

interface ComparisonSource {
	id: string;
	kind: string;
	visibleUntil: number;
}

export interface InlinePreviewAsset {
	id: string;
	contentVersion: string;
	visibleUntil: string;
	preview: { url: string; expiresAt: string } | null;
}

/** Keep one download per content identity; only an explicit failed-load retry changes src. */
export function InlineOutputPreview({
	jobId,
	asset,
	source,
	productKey,
	refresh,
	outputRef,
	onOutputLoaded,
}: {
	jobId: string;
	asset: InlinePreviewAsset;
	source?: ComparisonSource;
	productKey: EditorProductKey;
	refresh: () => Promise<{ data?: { assets: InlinePreviewAsset[] }; isError?: boolean }>;
	outputRef?: Ref<HTMLImageElement>;
	onOutputLoaded?: (image: HTMLImageElement) => void;
}) {
	const t = useTranslations("media.status");
	const [display, setDisplay] = useState({
		version: asset.contentVersion,
		url: asset.preview?.url,
	});
	const [time, setTime] = useState(() => Date.now());
	const retryCount = useRef(0);
	const [retryKey, setRetryKey] = useState(0);
	const [unavailable, setUnavailable] = useState(false);
	if (display.version !== asset.contentVersion || (!display.url && asset.preview?.url)) {
		setDisplay({ version: asset.contentVersion, url: asset.preview?.url });
	}
	const now = Math.max(time, Date.now());
	const original = source && source.visibleUntil > now ? source : undefined;
	const outputDeadline = Date.parse(asset.visibleUntil);
	const deadline = Math.min(outputDeadline, original?.visibleUntil ?? Infinity);
	useEffect(() => {
		const remaining = deadline - Date.now();
		const timer = setTimeout(
			() => {
				setTime(Date.now());
				if (Date.now() >= outputDeadline) void refresh();
			},
			Math.max(0, Math.min(remaining, 2_147_483_647)),
		);
		return () => clearTimeout(timer);
	}, [deadline, outputDeadline, refresh]);
	const refreshPreview = async () => {
		try {
			const result = await refresh();
			const next = result.data?.assets.find(
				(candidate) =>
					candidate.id === asset.id && candidate.contentVersion === asset.contentVersion,
			);
			if (result.isError || !next?.preview || Date.parse(next.visibleUntil) <= Date.now()) {
				setUnavailable(true);
				return;
			}
			// Use the completed authorization response, not the previous render's URL.
			setDisplay({ version: next.contentVersion, url: next.preview.url });
			setRetryKey((value) => value + 1);
			setUnavailable(false);
		} catch {
			setUnavailable(true);
		}
	};
	if (now >= outputDeadline) return <p>{t("comparisonUnavailable")}</p>;
	if (unavailable)
		return (
			<div>
				<p>{t("comparisonUnavailable")}</p>
				<button
					type="button"
					onClick={() => {
						retryCount.current = 0;
						void refreshPreview();
					}}
				>
					{t("retry")}
				</button>
			</div>
		);
	if (!display.url) return <p aria-busy="true">{t("loading")}</p>;
	const loaded: ReactEventHandler<HTMLImageElement> = (event) => {
		recordOutputLoaded(jobId, asset.id, event.currentTarget);
		onOutputLoaded?.(event.currentTarget);
	};
	const failed = async () => {
		// One automatic credential refresh per mounted content identity. Persistent
		// missing/invalid objects must not create a status/sign/download retry loop.
		if (retryCount.current >= 1) {
			setUnavailable(true);
			return;
		}
		retryCount.current++;
		await refreshPreview();
	};
	return (
		<InlineComparison
			key={retryKey}
			source={original}
			outputUrl={display.url}
			outputId={asset.id}
			productKey={productKey}
			outputRef={outputRef}
			onLoad={loaded}
			onError={failed}
		/>
	);
}

function InlineComparison({
	source,
	outputUrl,
	outputId,
	productKey,
	outputRef,
	onLoad,
	onError,
}: {
	source?: ComparisonSource;
	outputUrl: string;
	outputId: string;
	productKey: EditorProductKey;
	outputRef?: Ref<HTMLImageElement>;
	onLoad: ReactEventHandler<HTMLImageElement>;
	onError: ReactEventHandler<HTMLImageElement>;
}) {
	const t = useTranslations("media.status");
	const { user } = useSession();
	const [local] = useContext(LocalReferencePreview);
	// The server has just authorized the exact input binding, not an earlier
	// output reused as a source or a file selected under a different account.
	const localUrl =
		user &&
		!user.isAnonymous &&
		local?.ownerId === user.id &&
		source?.kind === "INPUT" &&
		source.id === local.assetId
			? local.url
			: undefined;
	const input = usePrivateAssetPreview(localUrl ? undefined : source?.id);
	return (
		<BeforeAfterSlider
			beforeUrl={source ? (localUrl ?? input.data?.url) : undefined}
			afterUrl={outputUrl}
			beforeAlt={t("compare.beforeAlt")}
			afterAlt={t("compare.afterAlt")}
			outputOnlyAlt={t("generatedAlt")}
			controlLabel={t("compare.control")}
			sideBySideLabel={t("compare.sideBySide")}
			sliderLabel={t("compare.slider")}
			enlargeOriginalLabel={t("compare.enlargeOriginal")}
			enlargeResultLabel={t("compare.enlargeResult")}
			closeLabel={t("compare.close")}
			showOriginalLabel={t("compare.showOriginal")}
			showResultLabel={t("compare.showResult")}
			beforeLabel={t("compare.before")}
			afterLabel={t("compare.after")}
			outputRef={outputRef}
			onOutputLoad={onLoad}
			onOutputError={onError}
			onCompared={() => void saasGrowthFunnel.resultCompared(outputId, productKey)}
		/>
	);
}
