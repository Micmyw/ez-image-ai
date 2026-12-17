import {
	imageResultReceiptSchema,
	isApprovedImageResult,
	isTerminalImageResult,
	type ImageResultReceipt,
} from "@repo/config/image-result";
import {
	inputReviewName,
	isInputReviewId,
	mediaJobEventsName,
	type GuestRender,
	type MediaJobHub,
} from "@repo/jobs/realtime/context";
import {
	MEDIA_JOB_SUBSCRIPTION_TTL_MS,
	MEDIA_JOB_EVENTS_PROTOCOL,
	readMediaJobHeartbeat,
	readMediaJobHint,
	type MediaJobHint,
} from "@repo/jobs/realtime/contracts";
import { guestPreviewKey } from "@repo/jobs/realtime/guest-preview";
import {
	imageResultNotification,
	mergeImageResult,
	type ImageResultAction,
	type ImageResultReply,
} from "@repo/jobs/realtime/image-result";
import { DurableObject } from "cloudflare:workers";

type HubState = { jobId: string; recent: string[] };
type Subscription = {
	jobId: string;
	expiresAt: number;
	protocol: typeof MEDIA_JOB_EVENTS_PROTOCOL;
	lastHeartbeatAt?: number;
	lastNonce?: number;
};
const STATE_KEY = "notification-state";
const QUERY_KEY = "image-query";
interface QueryLease {
	taskId: string;
	due: number;
	until: number;
}
const MAX_SUBSCRIBERS = 16;
type GuestPreviewOffer = { key: string; render: GuestRender; bytes?: ReturnType<GuestRender> };

function replyCloseCode(code: number): number {
	// 1005 means the peer sent no status. Reserved/abnormal event codes cannot go on the wire.
	if (code === 1005) return 1000;
	if (
		Number.isInteger(code) &&
		((code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) ||
			(code >= 3000 && code <= 4999))
	)
		return code;
	return 1011;
}

/** Notifications and short-lived provider review receipts. PostgreSQL continues
 * to own account authorization, revocation, job accounting and financial state. */
export class MediaJobEvents
	extends DurableObject<{ MEDIA_JOB_EVENTS: DurableObjectNamespace }>
	implements MediaJobHub
{
	private guestRender?: GuestPreviewOffer;
	// A routing hint, never an authorization. After a first GET or eviction,
	// the website looks for the private archive before opening a provider URL.
	private firstPreviewAsset?: string;
	private inputReviewAt = 0;

	async offerGuestPreview(key: string, render: GuestRender) {
		if (this.guestRender) return;
		const offer: GuestPreviewOffer = { key, render };
		this.guestRender = offer;
		try {
			await render(false);
		} finally {
			this.guestRender = undefined;
			// Keep the request-owned callback alive until an overlapping reader has its copy.
			await offer.bytes?.catch(() => null);
		}
	}

	// Bind even a brand-new hub to its job, without writing an empty notification.
	private matchesJob(jobId: string) {
		return this.ctx.id.equals(this.env.MEDIA_JOB_EVENTS.idFromName(mediaJobEventsName(jobId)));
	}

	async imageResult(
		jobId: string,
		action: ImageResultAction,
		renderAssetId?: string,
	): Promise<ImageResultReply> {
		if (typeof jobId !== "string" || !/^[\w-]{1,128}$/.test(jobId) || !action)
			return { status: 400 };
		if (!this.matchesJob(jobId)) return { status: 409 };
		try {
			if ("query" in action) {
				if ("read" in action || "receipt" in action || !action.query || renderAssetId !== undefined)
					return { status: 400 };
				return await this.claimQuery(jobId, action.query);
			}
			if ("read" in action) {
				if (
					"receipt" in action ||
					(action.read !== "approved" && action.read !== "recovery") ||
					(renderAssetId !== undefined && action.read !== "approved")
				)
					return { status: 400 };
				const receipt = await this.ctx.storage.get<ImageResultReceipt>("image-result");
				if (!receipt || receipt.context.expiresAt <= Date.now()) return { status: 404 };
				if (receipt.context.jobId !== jobId) return { status: 409 };
				// Only recovery may see a pending task. Status reads and HEAD never
				// invoke the private renderer or transfer image bytes.
				if (action.read === "approved" && !isApprovedImageResult(receipt)) return { status: 404 };
				if (renderAssetId !== undefined && renderAssetId !== receipt.assetId)
					return { status: 404 };
				if (renderAssetId && renderAssetId === this.firstPreviewAsset) {
					this.firstPreviewAsset = undefined;
					return { status: 200, receipt, firstPreview: true };
				}
				const offer = this.guestRender;
				if (
					offer &&
					renderAssetId &&
					receipt.context.guest &&
					offer.key === guestPreviewKey(receipt)
				) {
					const preview = await (offer.bytes ??= offer.render(true)).catch(() => null);
					if (receipt.context.expiresAt <= Date.now()) return { status: 404 };
					if (preview) return { status: 200, receipt, preview };
				}
				return { status: 200, receipt };
			}
			if (!("receipt" in action) || renderAssetId !== undefined) return { status: 400 };
			// Enforce the same private envelope limit as the signed HTTP ingress.
			if (
				new TextEncoder().encode(
					JSON.stringify({ type: "image-result", jobId, receipt: action.receipt }),
				).byteLength > 65_536
			)
				return { status: 400 };
			const next = imageResultReceiptSchema.parse(action.receipt);
			const { receipt, notification, created } = await this.ctx.storage.transaction(
				async (transaction) => {
					const records = await transaction.get(
						isApprovedImageResult(next) ? [STATE_KEY, "image-result"] : ["image-result"],
					);
					const state = records.get(STATE_KEY) as HubState | undefined;
					if (state && state.jobId !== jobId) throw new Error("Job mismatch");
					const previous = records.get("image-result") as ImageResultReceipt | undefined;
					if (next.context.jobId !== jobId || next.context.expiresAt <= Date.now())
						throw new Error("Invalid receipt");
					const merged = mergeImageResult(previous, next);
					if (merged === previous) return { receipt: merged };
					await transaction.put("image-result", merged);
					const notification = isApprovedImageResult(merged)
						? imageResultNotification(merged)
						: undefined;
					if (notification)
						await transaction.put<HubState>(STATE_KEY, {
							jobId: jobId,
							recent: [...new Set([...(state?.recent ?? []), notification.eventId])].slice(-64),
						});
					const alarm = await transaction.getAlarm();
					if (alarm === null || alarm > merged.context.expiresAt)
						await transaction.setAlarm(merged.context.expiresAt);
					return { receipt: merged, notification, created: !previous };
				},
			);
			if (receipt.context.expiresAt <= Date.now()) return { status: 404 };
			if (notification) {
				if (!receipt.context.guest) this.firstPreviewAsset = receipt.assetId;
				this.broadcast(notification);
			}
			// Only the creator starts the short polling/import loop. Duplicate signed
			// callbacks still receive the canonical receipt, including any final verdict.
			return { status: created ? 201 : 200, receipt };
		} catch {
			return { status: 409 };
		}
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/guest-review") {
			const assetId = url.searchParams.get("assetId") ?? "";
			if (
				!isInputReviewId(assetId) ||
				!this.ctx.id.equals(this.env.MEDIA_JOB_EVENTS.idFromName(inputReviewName(assetId)))
			)
				return new Response(null, { status: 409 });
			if (request.method === "POST") {
				this.inputReviewAt = Date.now();
				for (const socket of this.ctx.getWebSockets()) socket.close(1000);
				return new Response(null, { status: 204 });
			}
			if (request.method !== "GET" || request.headers.get("upgrade")?.toLowerCase() !== "websocket")
				return new Response(null, { status: 400 });
			// Cover a commit between the pending SQL read and this handshake.
			// Eviction is harmless. The caller still owns its deadline and rechecks.
			if (Date.now() - this.inputReviewAt < 3_000) return new Response(null, { status: 204 });
			if (this.ctx.getWebSockets().length >= MAX_SUBSCRIBERS)
				return new Response(null, { status: 429 });
			const { 0: client, 1: server } = new WebSocketPair();
			this.ctx.acceptWebSocket(server);
			return new Response(null, { status: 101, webSocket: client });
		}
		if (request.method === "GET" && url.pathname === "/subscribe")
			return this.subscribe(request, url);
		return new Response("Not found", { status: 404 });
	}

	async publish(hint: MediaJobHint) {
		const notification = readMediaJobHint(hint);
		if (!this.matchesJob(notification.jobId)) return null;
		const accepted = await this.ctx.storage.transaction(async (transaction) => {
			const previous = await transaction.get<HubState>(STATE_KEY);
			if (previous && previous.jobId !== notification.jobId) return false;
			if (!previous?.recent.includes(notification.eventId)) {
				// Persist atomically before sending or confirming.
				await transaction.put<HubState>(STATE_KEY, {
					jobId: notification.jobId,
					recent: [...(previous?.recent ?? []), notification.eventId].slice(-64),
				});
			}
			return true;
		});
		if (!accepted) return null;
		// Even a replay can repair a crash after persistence and before the first broadcast.
		this.broadcast(notification);
		return notification.eventId;
	}

	private broadcast(hint: MediaJobHint) {
		const sockets = this.ctx.getWebSockets();
		if (!sockets.length) return;
		const message = JSON.stringify({ type: "job-updated", ...hint });
		for (const socket of sockets) {
			if (!this.currentSubscription(socket)) continue;
			try {
				socket.send(message);
			} catch {
				socket.close(1011, "Reconnect");
			}
		}
	}

	/** The callback and Workflow can wake together, even after a delayed timer.
	 * Only storage I/O occurs between this read and write, so the DO input gate
	 * makes this a single claim. No provider request runs inside the gate. */
	private async claimQuery(
		jobId: string,
		query: Pick<QueryLease, "taskId" | "due">,
	): Promise<ImageResultReply> {
		const records = await this.ctx.storage.get(["image-result", QUERY_KEY]);
		const receipt = records.get("image-result") as ImageResultReceipt | undefined;
		const lease = records.get(QUERY_KEY) as QueryLease | undefined;
		const now = Date.now();
		if (!receipt || receipt.context.expiresAt <= now) return { status: 404 };
		if (receipt.context.jobId !== jobId) return { status: 409 };
		const { taskId, due } = query;
		if (
			taskId !== receipt.submission.moderationTaskId ||
			due !== receipt.nextQueryAt ||
			due > now ||
			isTerminalImageResult(receipt) ||
			(lease?.taskId === taskId && lease.due === due && lease.until > now)
		)
			return { status: 200, receipt };
		// Bound a lost response by the provider timeout plus one second. A newer
		// verdict automatically supersedes this slot, including a later Retry-After.
		await this.ctx.storage.put<QueryLease>(QUERY_KEY, { taskId, due, until: now + 16_000 });
		return { status: 204 };
	}

	private async subscribe(request: Request, url: URL): Promise<Response> {
		if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
			return new Response("WebSocket required", { status: 426 });
		const jobId = url.searchParams.get("jobId") ?? "";
		const expiresAt = Number(url.searchParams.get("expiresAt"));
		if (
			url.searchParams.get("protocol") !== String(MEDIA_JOB_EVENTS_PROTOCOL) ||
			!/^[A-Za-z0-9_-]{1,128}$/.test(jobId) ||
			!Number.isSafeInteger(expiresAt) ||
			expiresAt <= Date.now() ||
			expiresAt > Date.now() + MEDIA_JOB_SUBSCRIPTION_TTL_MS
		)
			return new Response("Invalid subscription", { status: 400 });
		if (!this.matchesJob(jobId)) return new Response("Job mismatch", { status: 409 });
		let active = 0;
		for (const socket of this.ctx.getWebSockets()) {
			if (this.currentSubscription(socket) && ++active >= MAX_SUBSCRIBERS)
				return new Response("Subscription capacity", { status: 429 });
		}
		const { 0: client, 1: server } = new WebSocketPair();
		this.ctx.acceptWebSocket(server);
		const subscription: Subscription = { jobId, expiresAt, protocol: MEDIA_JOB_EVENTS_PROTOCOL };
		server.serializeAttachment(subscription);
		// Read after accepting to cover racing publishes, and schedule expiration
		// in the same transaction. An earlier receipt or socket always wins.
		const state = await this.ctx.storage.transaction(async (transaction) => {
			const [state, alarm] = await Promise.all([
				transaction.get<HubState>(STATE_KEY),
				transaction.getAlarm(),
			]);
			if (alarm === null || alarm > expiresAt) await transaction.setAlarm(expiresAt);
			return state;
		});
		if (this.currentSubscription(server, subscription))
			server.send(JSON.stringify({ type: "ready", ...this.replay(subscription, state) }));
		return new Response(null, { status: 101, webSocket: client });
	}

	private currentSubscription(
		socket: WebSocket,
		subscription = socket.deserializeAttachment() as Subscription | null,
	) {
		if (
			!subscription ||
			subscription.protocol !== MEDIA_JOB_EVENTS_PROTOCOL ||
			subscription.expiresAt <= Date.now()
		) {
			socket.close(4001, "Reauthenticate");
			return null;
		}
		return subscription;
	}

	async alarm(): Promise<void> {
		let nextExpiry = Infinity;
		const receipt = await this.ctx.storage.get<ImageResultReceipt>("image-result");
		if (receipt) {
			if (receipt.context.expiresAt <= Date.now())
				await this.ctx.storage.delete(["image-result", QUERY_KEY]);
			else nextExpiry = receipt.context.expiresAt;
		}
		for (const socket of this.ctx.getWebSockets()) {
			const subscription = this.currentSubscription(socket);
			if (subscription) nextExpiry = Math.min(nextExpiry, subscription.expiresAt);
		}
		if (Number.isFinite(nextExpiry)) await this.ctx.storage.setAlarm(nextExpiry);
	}

	private replay(subscription: Subscription, state: HubState | undefined, cursor?: string | null) {
		const eventId = state?.jobId === subscription.jobId ? state.recent.at(-1) : undefined;
		return {
			protocol: MEDIA_JOB_EVENTS_PROTOCOL,
			jobId: subscription.jobId,
			expiresAt: subscription.expiresAt,
			// A duration avoids interpreting server wall time using the browser's clock.
			expiresInMs: Math.max(0, subscription.expiresAt - Date.now()),
			latest: eventId && eventId !== cursor ? { jobId: subscription.jobId, eventId } : null,
		};
	}

	async webSocketMessage(socket: WebSocket, value: string | ArrayBuffer): Promise<void> {
		const subscription = this.currentSubscription(socket);
		if (!subscription) return;
		try {
			if (typeof value !== "string" || value.length > 256)
				throw new Error("INVALID_MEDIA_JOB_HEARTBEAT");
			const message = readMediaJobHeartbeat(JSON.parse(value));
			const now = Date.now();
			if (
				message.nonce <= (subscription.lastNonce ?? 0) ||
				(subscription.lastHeartbeatAt !== undefined && now - subscription.lastHeartbeatAt < 1_000)
			)
				throw new Error("INVALID_MEDIA_JOB_HEARTBEAT");
			subscription.lastHeartbeatAt = now;
			subscription.lastNonce = message.nonce;
			socket.serializeAttachment(subscription);
			const state = await this.ctx.storage.get<HubState>(STATE_KEY);
			if (this.currentSubscription(socket, subscription))
				socket.send(
					JSON.stringify({
						type: "heartbeat",
						nonce: message.nonce,
						...this.replay(subscription, state, message.cursor),
					}),
				);
		} catch {
			// A cursor is only a replay hint. Clients cannot publish, renew their
			// authorization ticket, choose another owner/job, or mutate business state.
			socket.close(1008, "Invalid heartbeat");
		}
	}

	webSocketClose(socket: WebSocket, code: number): void {
		socket.close(replyCloseCode(code));
	}
	webSocketError(socket: WebSocket): void {
		socket.close(1011, "Reconnect");
	}
}
