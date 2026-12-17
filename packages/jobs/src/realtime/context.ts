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
export function isInputReviewId(assetId: string) {
	return /^(?:asset_[a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/.test(
		assetId,
	);
}

export function inputReviewName(assetId: string) {
	// Keep one private address per immutable reference across Worker releases.
	return `guest-review:${assetId}`;
}

export async function inputReviewSignal(
	assetId: string,
	method: "GET" | "POST",
	signal?: AbortSignal,
	handshakeMs: 500 | 1_000 = 500,
) {
	const binding = getMediaJobEventsBinding();
	if (!binding || process.env.MEDIA_JOB_EVENTS_ENABLED !== "true" || !isInputReviewId(assetId))
		return null;
	// Limit the handshake, not the lifetime of an accepted socket.
	const controller = new AbortController();
	const until = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
	if (until.aborted) return null;
	const timer = setTimeout(() => controller.abort(), handshakeMs);
	let cancel: () => void;
	const interrupted = new Promise<null>((resolve) => {
		cancel = () => resolve(null);
		until.addEventListener("abort", cancel, { once: true });
	});
	try {
		const response = binding
			.get(binding.idFromName(inputReviewName(assetId)))
			.fetch(
				new Request(`https://hub/guest-review?assetId=${assetId}`, {
					method,
					headers: method === "GET" ? { Upgrade: "websocket" } : undefined,
					signal: until,
				}),
			)
			.then((reply) => {
				if (!until.aborted) return reply;
				// A remote stub can finish upgrading after a timeout or disconnect.
				const socket = (reply as { webSocket?: WebSocket & { accept(): void } }).webSocket;
				if (socket) {
					socket.accept();
					socket.close(1000);
				}
				return null;
			});
		return await Promise.race([response, interrupted]);
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
		until.removeEventListener("abort", cancel!);
	}
}
