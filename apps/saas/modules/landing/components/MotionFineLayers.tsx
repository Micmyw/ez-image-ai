"use client";

import { useSession } from "@auth/hooks/use-session";
import { refreshGenerationQueries } from "@media/hooks/use-generation";
import { useJob } from "@media/hooks/use-job";
import { creditAccountQueryOptions } from "@media/lib/credit-account-query";
import { getEditorErrorKey } from "@media/lib/editor-error";
import { imageCatalog } from "@media/lib/image-catalog";
import { hasUnsettledJobCredits } from "@media/lib/job-status";
import {
	temporaryReferenceReceiptSchema,
	uploadTemporaryReferenceFile,
} from "@media/lib/temporary-reference-upload";
import { IMAGE_SKU_CREDIT_COSTS, MOTION_LAYERS } from "@repo/config/client";
import type { MarketingMessages } from "@repo/i18n";
import { orpcClient } from "@shared/lib/orpc-client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { DownloadIcon, LayersIcon } from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
import { z } from "zod";

import { asPng, prepareFineScene, prepareReference } from "../lib/motion-fine";
import type { PreparedScene } from "../lib/motion-scenes";
import { MotionStack } from "./MotionStack";

type Labels = MarketingMessages["home"]["motionPhoto"];
const { productKey, skuKey, prompt, unitCredits } = MOTION_LAYERS;
const maxCredits = IMAGE_SKU_CREDIT_COSTS[skuKey];
const minCredits = MOTION_LAYERS.minCount * unitCredits;
const layersAvailable = imageCatalog.products.some(
	(entry) => entry.key === productKey && entry.motionLayerCredits === maxCredits,
);
export type FineScene = PreparedScene & { creditsCharged: string; creditsReleased: string };
export interface FineLayerCache {
	reference?: ReturnType<typeof prepareReference>;
	decoded?: { version: string; scene: FineScene };
}

// Persist only the replay identity while acceptance is uncertain. Never persist pixels or output URLs.
const attemptSchema = z.union([
	z.object({
		idempotencyKey: z.uuid(),
		receipt: temporaryReferenceReceiptSchema,
		expectedCredits: z.string(),
	}),
	z.object({ jobId: z.string().min(1), assetId: z.string().min(1) }),
]);
type Attempt = z.infer<typeof attemptSchema>;

export default function MotionFineLayers({
	labels,
	image,
	current,
	cache,
	back,
	apply,
}: {
	labels: Labels;
	image: ImageBitmap;
	current?: FineScene;
	cache: RefObject<FineLayerCache>;
	back: () => void;
	apply: (scene?: FineScene) => void;
}) {
	const { user, loaded, reloadSession } = useSession();
	const owner = loaded && user && !user.isAnonymous ? user.id : null;
	const copy = labels.fine;
	const balance = useQuery(creditAccountQueryOptions(current ? null : owner));
	const queryClient = useQueryClient();
	const [reference, setReference] = useState<Awaited<ReturnType<typeof prepareReference>>>();
	const [attempt, setAttempt] = useState<Attempt>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [prepared, setPrepared] = useState<FineLayerCache["decoded"]>();
	const active = useRef<AbortController | null>(null);
	const accepted = attempt && "jobId" in attempt ? attempt : undefined;
	const pending = attempt && "receipt" in attempt ? attempt : undefined;
	const job = useJob(accepted?.jobId ?? null);
	// Reopening needs a fresh authorization before using even decoded pixels.
	const data = job.isFetchedAfterMount && !job.isError ? job.data : undefined;
	const reserved = data && hasUnsettledJobCredits(data);
	const complete = data?.status === "SUCCEEDED" && !reserved;
	const failed = data && ["FAILED", "CANCELED"].includes(data.status) && !reserved;
	const version =
		accepted &&
		complete &&
		data.id === accepted.jobId &&
		data.skuKey === skuKey &&
		data.productKey === productKey &&
		data.input?.sourceAssetId === accepted.assetId &&
		data.assets.length >= MOTION_LAYERS.minCount &&
		data.assets.length <= MOTION_LAYERS.count &&
		data.assets.every(
			(asset) => asset.contentVersion && Date.parse(asset.visibleUntil) > Date.now(),
		)
			? JSON.stringify([data.id, data.assets.map(({ id, contentVersion }) => [id, contentVersion])])
			: null;
	const result = current ?? (prepared?.version === version ? prepared.scene : undefined);
	const receipt = result ?? (complete || failed ? data : undefined);
	const enough =
		balance.data?.hasPaidImageAccess && Number(balance.data.spendableCredits) >= maxCredits;
	useEffect(() => {
		if (owner || !loaded) return;
		const check = () => void reloadSession().catch(() => setError(copy.unavailable));
		window.addEventListener("focus", check);
		return () => window.removeEventListener("focus", check);
	}, [owner, loaded, reloadSession, copy.unavailable]);

	useEffect(() => {
		if (!owner || current) return;
		let disposed = false;
		const photo = cache.current;
		photo.reference ??= prepareReference(image, owner).catch((error) => {
			photo.reference = undefined;
			throw error;
		});
		photo.reference
			.then((ref) => {
				if (disposed) return;
				const value = sessionStorage.getItem(ref.key);
				if (value) setAttempt(attemptSchema.parse(JSON.parse(value)));
				setReference(ref);
			})
			.catch(() => {
				if (!disposed) setError(copy.unavailable);
			});
		return () => {
			disposed = true;
			active.current?.abort();
		};
	}, [image, owner, current, cache, copy.unavailable]);

	useEffect(() => {
		if (!accepted || !complete || result || job.isFetching) return;
		const photo = cache.current;
		const urls = data.assets.flatMap((asset) => (asset.preview ? [asset.preview.url] : []));
		if (!version || urls.length !== data.assets.length) {
			photo.decoded = undefined;
			setError(copy.readError);
			return;
		}
		if (photo.decoded?.version === version) {
			setPrepared(photo.decoded);
			setError("");
			return;
		}
		const controller = new AbortController();
		prepareFineScene(urls, controller.signal)
			.then((scene) => {
				if (controller.signal.aborted) return;
				photo.decoded = {
					version,
					scene: {
						...scene,
						creditsCharged: data.creditsCharged,
						creditsReleased: data.creditsReleased,
					},
				};
				setPrepared(photo.decoded);
				setError("");
			})
			.catch(() => {
				if (!controller.signal.aborted) setError(copy.readError);
			});
		return () => controller.abort();
	}, [accepted, complete, data, result, job.isFetching, version, cache, copy.readError]);

	function remember(next?: Attempt) {
		if (next) sessionStorage.setItem(reference!.key, JSON.stringify(next));
		else sessionStorage.removeItem(reference!.key);
		setAttempt(next);
	}
	async function submit() {
		if (
			!owner ||
			!reference ||
			active.current ||
			accepted ||
			(!pending && (!layersAvailable || !enough))
		)
			return;
		const controller = new AbortController();
		active.current = controller;
		setBusy(true);
		setError("");
		let sending = false;
		try {
			const identity = pending ?? {
				receipt: await uploadTemporaryReferenceFile(reference.file, controller.signal),
				idempotencyKey: crypto.randomUUID(),
				expectedCredits: String(maxCredits),
			};
			controller.signal.throwIfAborted();
			remember(identity);
			sending = true;
			const { receipt, idempotencyKey, expectedCredits } = identity;
			const response = await orpcClient.media.submitGeneration(
				{
					productKey,
					input: {
						kind: "image-to-image",
						aspectRatio: "auto",
						skuKey,
						prompt,
						sourceAssetId: receipt.assetId,
					},
					fundingSource: "CREDITS",
					generationAccess: "paid",
					// This tool uses one fixed prompt for every photo. The user
					// already confirms this photo's layer charge in the dialog.
					confirmDuplicate: true,
					temporaryReferenceToken: receipt.token,
					idempotencyKey,
					expectedCredits,
				},
				{ signal: controller.signal },
			);
			controller.signal.throwIfAborted();
			if ("confirmation" in response) throw new Error("LAYER_CONFIRMATION_REQUIRED");
			remember({ jobId: response.job.id, assetId: receipt.assetId });
			void refreshGenerationQueries(queryClient, owner, true, response.job.fundingSource);
		} catch (reason) {
			if (controller.signal.aborted) return;
			const key = getEditorErrorKey(reason);
			if (
				sending &&
				(key === "safeError" ||
					key === "rateLimited" ||
					key === "concurrentLimit" ||
					key === "providerBusy")
			)
				setError(copy.uncertain);
			else {
				if (sending) remember();
				setError(
					key === "insufficientCredits" || key === "qualityUnavailable"
						? copy.credits
						: key === "contentNotAllowed" || key === "contentReviewRequired"
							? copy.blocked
							: copy.unavailable,
				);
			}
		} finally {
			active.current = null;
			setBusy(false);
		}
	}

	async function download(part: HTMLCanvasElement, index: number) {
		try {
			const link = document.createElement("a");
			link.href = URL.createObjectURL(await asPng(part));
			link.download = "layer-" + (index + 1) + ".png";
			link.click();
			window.setTimeout(() => URL.revokeObjectURL(link.href), 30000);
		} catch {
			setError(copy.readError);
		}
	}

	let notice = error;
	if (!notice && !result) {
		if (job.isError) notice = copy.readError;
		else if (failed) notice = copy.failed;
		else if (accepted && data?.status === "NEEDS_RECONCILIATION") notice = copy.hold;
		else if (pending && !busy) notice = copy.uncertain;
		else if (!accepted && !pending && !layersAvailable) notice = copy.unavailable;
		else if (!accepted && !pending && owner && !balance.isPending && !enough)
			notice = balance.isError ? copy.unavailable : copy.credits;
	}
	return (
		<div className="motion-fine">
			<h3>
				<LayersIcon size={17} />
				{copy.title}
			</h3>
			<div className="motion-stage">
				{result ? (
					<MotionStack art={result} copy={labels} />
				) : (
					<canvas
						width={360}
						height={190}
						ref={(node) => {
							if (!node) return;
							const scale = Math.min(node.width / image.width, node.height / image.height);
							const w = image.width * scale,
								h = image.height * scale;
							node
								.getContext("2d")!
								.drawImage(image, (node.width - w) / 2, (node.height - h) / 2, w, h);
						}}
					/>
				)}
			</div>
			{result ? (
				<>
					<div className="motion-parts">
						{result.parts.map((part, i) => (
							<button
								key={i}
								type="button"
								aria-label={copy.png + " " + (i + 1)}
								onClick={() => void download(part, i)}
							>
								<canvas
									width={108}
									height={Math.min(150, Math.ceil((part.height / part.width) * 108))}
									ref={(node) => {
										if (node) node.getContext("2d")!.drawImage(part, 0, 0, node.width, node.height);
									}}
								/>
								<DownloadIcon size={17} />
							</button>
						))}
					</div>
					<p>{copy.png}</p>
				</>
			) : !accepted && !pending && !busy ? (
				<>
					<p>{copy.description}</p>
					<div className="motion-quote">
						<div className="motion-credits">
							<strong>{copy.reserve.replace("{max}", String(maxCredits))}</strong>
							<span>{copy.price.replace("{unit}", String(unitCredits))}</span>
						</div>
						{copy.example
							.replace("{min}", String(minCredits))
							.replace("{difference}", String(maxCredits - minCredits))}
					</div>
					<p>{copy.policy}</p>
				</>
			) : null}
			{receipt ? (
				<div className="motion-credits" aria-live="polite">
					<strong>{copy.charged.replace("{amount}", receipt.creditsCharged)}</strong>
					{receipt.creditsReleased !== "0" && (
						<span>{copy.released.replace("{amount}", receipt.creditsReleased)}</span>
					)}
				</div>
			) : reserved ? (
				<p>{copy.reserved.replace("{amount}", data.creditsReserved)}</p>
			) : null}
			{notice ? (
				<p role="alert">{notice}</p>
			) : !result && (busy || accepted) ? (
				<output>{busy ? copy.upload : complete ? labels.loading : copy.working}</output>
			) : null}
			<div className="motion-footer">
				<button className="motion-link" type="button" onClick={back}>
					{accepted || pending || busy ? labels.backToPhoto : labels.editor.cancel}
				</button>
				{result ? (
					<button type="button" className="motion-primary" onClick={() => apply(result)}>
						{labels.editor.apply}
					</button>
				) : accepted ? (
					failed ? (
						<button
							type="button"
							className="motion-link"
							onClick={() => {
								remember();
								setError("");
							}}
						>
							{copy.restart}
						</button>
					) : notice ? (
						<button
							type="button"
							className="motion-link"
							disabled={job.isFetching}
							onClick={async () => {
								setError("");
								await job.refetch();
							}}
						>
							{copy.refresh}
						</button>
					) : null
				) : !loaded ? (
					<output>{labels.loading}</output>
				) : !owner ? (
					<a className="motion-primary" target="_blank" rel="noopener noreferrer" href="/login">
						{copy.login}
					</a>
				) : !pending && layersAvailable && balance.data && !enough ? (
					<a className="motion-primary" target="_blank" rel="noopener noreferrer" href="/pricing">
						{copy.plans}
					</a>
				) : (
					<button
						type="button"
						className="motion-primary"
						onClick={() => void submit()}
						disabled={busy || !reference || (!pending && (!layersAvailable || !enough))}
					>
						{pending ? copy.refresh : copy.confirm}
					</button>
				)}
			</div>
			{current && (
				<button type="button" className="motion-link" onClick={() => apply()}>
					{copy.local}
				</button>
			)}
		</div>
	);
}
