import { AsyncLocalStorage } from "node:async_hooks";

import type { MediaJobHint } from "./contracts";
import type { ImageResultAction, ImageResultReply } from "./image-result";

export type GuestRender = (read: boolean) => Promise<Uint8Array<ArrayBuffer> | null>;

export interface MediaJobHub {
	fetch(request: Request): Promise<Response>;
	publish(hint: MediaJobHint): Promise<string | null>;
	offerGuestPreview(key: string, render: GuestRender): Promise<void>;
	imageResult(
		jobId: string,
		action: ImageResultAction,
		renderAssetId?: string,
	): Promise<ImageResultReply>;
}

export interface MediaJobEventsNamespace<Hub = MediaJobHub> {
	idFromName(name: string): unknown;
	get(id: unknown): Hub;
}

export type MediaJobSubscriptionNamespace = MediaJobEventsNamespace<Pick<MediaJobHub, "fetch">>;

// The outer website Worker and OpenNext can have separate module copies.
const key = Symbol.for("ezpic.media-job-events.binding");
const globals = globalThis as typeof globalThis & {
	[key]?: AsyncLocalStorage<MediaJobEventsNamespace | undefined>;
};
const context = (globals[key] ??= new AsyncLocalStorage<MediaJobEventsNamespace | undefined>());

export function runWithMediaJobEvents<T>(
	binding: MediaJobEventsNamespace | undefined,
	callback: () => T,
): T {
	return context.run(binding, callback);
}

export function getMediaJobEventsBinding(): MediaJobEventsNamespace | undefined {
	return context.getStore();
}

export function mediaJobEventsAvailable() {
	return process.env.MEDIA_JOB_EVENTS_ENABLED === "true" && Boolean(context.getStore());
}

export function mediaJobEventsName(jobId: string) {
	return `media-job:${jobId}`;
}

export function mediaJobEventsStub<Hub>(binding: MediaJobEventsNamespace<Hub>, jobId: string): Hub {
	return binding.get(binding.idFromName(mediaJobEventsName(jobId)));
}

// Private, per-upload rendezvous. No result, moderation decision or owner data
// crosses this channel. A missing hint only costs time until the next SQL read.
export function guestReviewName(assetId: string) {
	return `guest-review:${assetId}`;
}

export async function guestReviewSignal(
	assetId: string,
	method: "GET" | "POST",
	signal?: AbortSignal,
) {
	const binding = getMediaJobEventsBinding();
	if (
		!binding ||
		process.env.MEDIA_JOB_EVENTS_ENABLED !== "true" ||
		!/^asset_[a-f0-9]{32}$/.test(assetId)
	)
		return null;
	// Limit the handshake, not the lifetime of an accepted socket.
	const controller = new AbortController();
	const until = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		if (until.aborted) return null;
		const response = binding.get(binding.idFromName(guestReviewName(assetId))).fetch(
			new Request(`https://hub/guest-review?assetId=${assetId}`, {
				method,
				headers: method === "GET" ? { Upgrade: "websocket" } : undefined,
				signal: until,
			}),
		);
		// Do not rely on a remote stub honoring abort before its response arrives.
		return await Promise.race([
			response,
			new Promise<null>((resolve) => {
				timer = setTimeout(() => {
					controller.abort();
					resolve(null);
				}, 500);
			}),
		]);
	} catch {
		return null;
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}
