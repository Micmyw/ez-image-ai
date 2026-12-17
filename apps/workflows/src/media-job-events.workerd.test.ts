import { signRequest } from "@repo/jobs/orchestration/auth";
import { inputReviewName, runWithMediaJobEvents } from "@repo/jobs/realtime/context";
import { guestPreviewKey } from "@repo/jobs/realtime/guest-preview";
import {
	imageResultAssetId,
	readImageDelivery,
	readImageResult,
	writeImageResult,
	type ImageResultAction,
} from "@repo/jobs/realtime/image-result";
import { imageResultFixture } from "@repo/jobs/realtime/image-result.fixture";
import {
	env,
	SELF,
	evictDurableObject,
	runInDurableObject,
	runDurableObjectAlarm,
} from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";

import type { MediaJobEvents } from "./media-job-events";

const sockets: WebSocket[] = [];
const namespace = (env as Cloudflare.Env).MEDIA_JOB_EVENTS;
const notification = (jobId: string, character = "a") => ({
	eventId: `mju_${character.repeat(64)}`,
	jobId,
});
function nextMessage(socket: WebSocket): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const timeout = setTimeout(() => reject(new Error("Notification missing")), 2_000);
		socket.addEventListener(
			"message",
			(event) => {
				clearTimeout(timeout);
				resolve(JSON.parse(String(event.data)));
			},
			{ once: true },
		);
	});
}
async function subscribe(jobId: string, latest: unknown = null) {
	const response = await SELF.fetch(
		`https://app.example/api/media/jobs/${jobId}/events?protocol=2`,
		{
			headers: { origin: "https://app.example", upgrade: "websocket", cookie: "session=owner" },
		},
	);
	expect(response.status).toBe(101);
	expect(response.webSocket).not.toBeNull();
	const socket = response.webSocket!;
	sockets.push(socket);
	const ready = nextMessage(socket);
	socket.accept();
	const message = await ready;
	expect(message).toMatchObject({ type: "ready", jobId, protocol: 2, latest });
	expect((message as { expiresInMs: number }).expiresInMs).toBeGreaterThan(0);
	expect((message as { expiresInMs: number }).expiresInMs).toBeLessThanOrEqual(60_000);
	return socket;
}
async function signedJobEvent(value: unknown) {
	const body = JSON.stringify(value);
	return SELF.fetch("https://app.example/internal/job-events", {
		method: "POST",
		body,
		headers: await signRequest(
			"test-only-32-character-shared-secret",
			"POST",
			"/internal/job-events",
			body,
		),
	});
}
afterEach(() => {
	for (const socket of sockets.splice(0)) socket.close(1000, "Test finished");
});

describe("private input review wake in workerd", () => {
	const id = () => `asset_${crypto.randomUUID().replaceAll("-", "")}`;
	const hub = (assetId: string) => namespace.get(namespace.idFromName(inputReviewName(assetId)));
	const listen = async (assetId: string, stub = hub(assetId)) => {
		const response = await stub.fetch(`https://hub/guest-review?assetId=${assetId}`, {
			headers: { upgrade: "websocket" },
		});
		if (response.webSocket) {
			sockets.push(response.webSocket);
			response.webSocket.accept();
		}
		return response;
	};
	const wake = (assetId: string, stub = hub(assetId)) =>
		stub.fetch(`https://hub/guest-review?assetId=${assetId}`, { method: "POST" });

	it.each(["guest", "account"])(
		"wakes only matching %s listeners without sending data, writing storage or scheduling an alarm",
		async (kind) => {
			const uuid = crypto.randomUUID();
			const asset = kind === "guest" ? id() : uuid,
				other = kind === "guest" ? uuid : id();
			const a = (await listen(asset)).webSocket!;
			const b = (await listen(asset)).webSocket!;
			const unrelated = (await listen(other)).webSocket!;
			const received: unknown[] = [];
			const closed = [a, b].map(
				(socket) =>
					new Promise<number>((resolve) => {
						socket.addEventListener("message", (e) => received.push(e.data));
						socket.addEventListener("close", (e) => resolve(e.code), { once: true });
					}),
			);
			expect((await wake(other, hub(asset))).status).toBe(409);
			expect((await wake(asset)).status).toBe(204);
			expect(await Promise.all(closed)).toEqual([1000, 1000]);
			expect(unrelated.readyState).toBe(WebSocket.OPEN);
			expect(received).toEqual([]);
			expect((await wake(asset)).status).toBe(204);
			expect((await listen(asset)).status).toBe(204);
			await runInDurableObject(hub(asset), async (_, state) => {
				expect((await state.storage.list()).size).toBe(0);
				expect(await state.storage.getAlarm()).toBeNull();
			});
			await evictDurableObject(hub(asset));
			expect((await listen(asset)).status).toBe(101);
		},
	);

	it("isolates jobs, rejects bad requests and limits concurrent listeners", async () => {
		const asset = id();
		const job = namespace.get(namespace.idFromName(`media-job:${asset}`));
		expect((await listen(asset, job)).status).toBe(409);
		expect((await wake(asset, job)).status).toBe(409);
		expect((await listen("asset_invalid")).status).toBe(409);
		expect((await hub(asset).fetch(`https://hub/guest-review?assetId=${asset}`)).status).toBe(400);
		expect(await hub(asset).publish(notification(asset))).toBeNull();
		for (let i = 0; i < 16; i++) expect((await listen(asset)).status).toBe(101);
		expect((await listen(asset)).status).toBe(429);
		sockets.at(-1)!.close(1000);
		await expect
			.poll(() => runInDurableObject(hub(asset), (_, state) => state.getWebSockets().length))
			.toBe(15);
		expect((await listen(asset)).status).toBe(101);
		expect((await wake(asset)).status).toBe(204);
	});
});

describe("real workerd job notifications", () => {
	it.each([false, true])(
		"shares a guest render only during the matching approved request (read=%s)",
		async (read) => {
			const receipt = imageResultFixture();
			const jobId = crypto.randomUUID();
			receipt.context.jobId = jobId;
			receipt.context.guest = true;
			receipt.assetId = imageResultAssetId(jobId, receipt.context.attemptId);
			const stub = namespace.get(namespace.idFromName(`media-job:${jobId}`));
			const written = await runWithMediaJobEvents(namespace, () => writeImageResult(receipt));
			expect(written.created).toBe(true);

			const key = guestPreviewKey(receipt);
			let downloads = 0;
			let release!: () => void, ready!: () => void;
			const started = new Promise<void>((resolve) => {
				ready = resolve;
			});
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const pending = stub.offerGuestPreview(key, async (wantBody) => {
				if (wantBody) {
					downloads++;
					return new Uint8Array([1, 2, 3]);
				}
				ready();
				await gate;
				return null;
			});
			try {
				await Promise.race([started, pending]);
				const deliver = (id?: string) =>
					runWithMediaJobEvents(namespace, () => readImageDelivery(jobId, id));
				expect(await deliver("different")).toBeNull();
				expect((await deliver())?.preview).toBeUndefined();
				expect(
					await runWithMediaJobEvents(namespace, () => readImageResult(jobId, "approved")),
				).toMatchObject({ assetId: receipt.assetId });
				const response = await signedJobEvent({
					type: "image-result",
					jobId,
					read: "approved",
					renderAssetId: receipt.assetId,
				});
				expect(response.status).toBe(200);
				expect(await response.json()).toEqual(receipt);
				if (read) {
					const [a, b] = await Promise.all([deliver(receipt.assetId), deliver(receipt.assetId)]);
					expect(a?.preview).toEqual(new Uint8Array([1, 2, 3]));
					expect(b).toEqual(a);
				}
				expect(downloads).toBe(read ? 1 : 0);
			} finally {
				release();
				await pending;
			}
			expect(
				(await stub.imageResult(jobId, { read: "approved" }, receipt.assetId)).preview,
			).toBeUndefined();
		},
	);
	it.each(["unknown", "not-guest", "unapproved", "wrong-job", "wrong-task", "different-source"])(
		"does not consume an offered guest body on %s",
		async (kind) => {
			const jobId = crypto.randomUUID();
			const stub = namespace.get(namespace.idFromName(`media-job:${jobId}`));
			const receipt = imageResultFixture();
			receipt.context.jobId = jobId;
			receipt.context.guest = true;
			receipt.assetId = imageResultAssetId(jobId, receipt.context.attemptId);
			const key = guestPreviewKey(receipt);
			if (kind === "not-guest") receipt.context.guest = false;
			if (kind === "unapproved") {
				delete receipt.decision;
				delete receipt.approvedAt;
			}
			if (kind === "wrong-job") receipt.context.jobId = crypto.randomUUID();
			if (kind === "wrong-task") receipt.completion.providerTaskId = "other";
			if (kind === "different-source") receipt.completion.outputUrl += "?different";
			if (kind !== "unknown")
				await runInDurableObject(stub, async (_, state) => {
					await state.storage.put("image-result", receipt);
				});

			let downloads = 0;
			await stub.offerGuestPreview(key, async (read) => {
				if (read) {
					downloads++;
					return new Uint8Array([1]);
				}
				expect(
					(await stub.imageResult(jobId, { read: "approved" }, receipt.assetId)).preview,
				).toBeUndefined();
				return null;
			});
			expect(downloads).toBe(0);
		},
	);
	it("rejects oversized UTF-8 envelopes before writing a receipt", async () => {
		const receipt = imageResultFixture();
		const jobId = crypto.randomUUID();
		receipt.context.jobId = jobId;
		const stub = namespace.get(namespace.idFromName("media-job:" + jobId));
		const action = { receipt: { ...receipt, extra: "图".repeat(22000) } };
		expect(await stub.imageResult(jobId, action)).toEqual({ status: 400 });
		expect(await stub.imageResult(jobId, { read: "recovery" })).toEqual({ status: 404 });
	});
	it.each([true, false])("reserves the live first preview once (evicted=%s)", async (evict) => {
		const jobId = crypto.randomUUID();
		const receipt = imageResultFixture();
		receipt.context.jobId = jobId;
		receipt.assetId = imageResultAssetId(jobId, receipt.context.attemptId);
		const stub = namespace.get(namespace.idFromName(`media-job:${jobId}`));
		const deliver = (id?: string) =>
			runWithMediaJobEvents(namespace, () => readImageDelivery(jobId, id));
		expect((await stub.imageResult(jobId, { receipt })).status).toBe(201);
		expect((await deliver())?.firstPreview).toBeUndefined();
		expect(await deliver("other-asset")).toBeNull();
		if (evict) await evictDurableObject(stub);
		const reads = await Promise.all([deliver(receipt.assetId), deliver(receipt.assetId)]);
		expect(reads.every((result) => result?.receipt.assetId === receipt.assetId)).toBe(true);
		expect(reads.filter((result) => result?.firstPreview)).toHaveLength(evict ? 0 : 1);
		expect((await stub.imageResult(jobId, { receipt })).status).toBe(200);
		expect((await deliver(receipt.assetId))?.firstPreview).toBeUndefined();
	});
	it("persists approved output through eviction and publishes only a URL-free hint", async () => {
		const jobId = `owner-${crypto.randomUUID()}`;
		const receipt = imageResultFixture();
		receipt.context.jobId = jobId;
		receipt.assetId = imageResultAssetId(jobId, receipt.context.attemptId);
		const socket = await subscribe(jobId);
		const hint = nextMessage(socket);
		const stub = namespace.get(namespace.idFromName(`media-job:${jobId}`));

		const put = (value: typeof receipt) => stub.imageResult(jobId, { receipt: value });
		const written = await put(receipt);
		expect(written.status).toBe(201);
		const notification = await hint;
		const eventId = (notification as { eventId: string }).eventId;
		expect(eventId).toMatch(/^mju_[0-9a-f]{64}$/);
		expect(notification).toEqual({ type: "job-updated", jobId, eventId });
		expect(JSON.stringify(notification)).not.toContain(receipt.submission.moderationTaskId);
		expect(JSON.stringify(notification)).not.toContain("tempfile.aiquickdraw.com");
		// A duplicate approval must not rewrite/broadcast the same receipt. A
		// subsequent heartbeat is an ordered barrier and can still replay it.
		const heartbeat = nextMessage(socket);
		const duplicate = await put(receipt);
		expect(duplicate.status).toBe(200);
		expect(duplicate.receipt).toMatchObject({ decision: { decision: "ALLOW" } });
		socket.send(JSON.stringify({ type: "heartbeat", nonce: 1, cursor: null }));
		expect(await heartbeat).toMatchObject({
			type: "heartbeat",
			latest: { jobId, eventId },
		});
		await evictDurableObject(stub);
		const read = await signedJobEvent({ type: "image-result", jobId, read: "approved" });
		expect(read.headers.get("cache-control")).toBe("private, no-store");
		expect((await stub.imageResult("other-job", { read: "approved" })).status).toBe(409);
		expect(await read.json()).toMatchObject({
			assetId: receipt.assetId,
			decision: { decision: "ALLOW" },
		});
		expect(
			(await put({ ...receipt, decision: undefined, approvedAt: undefined })).receipt,
		).toMatchObject({ decision: { decision: "ALLOW" } });
		expect(
			(
				await put({
					...receipt,
					completion: {
						...receipt.completion,
						outputUrl: "https://tempfile.aiquickdraw.com/other.png",
					},
				})
			).status,
		).toBe(409);
	});
	it("grants one due GET across concurrent callbacks, workflow recovery and eviction", async () => {
		const jobId = crypto.randomUUID();
		const receipt = imageResultFixture();
		receipt.context.jobId = jobId;
		const stub = namespace.get(namespace.idFromName("media-job:" + jobId));
		const request = (action: object) => stub.imageResult(jobId, action as ImageResultAction);
		const pending = {
			...receipt,
			approvedAt: undefined,
			decision: undefined,
			nextQueryAt: Date.now() - 50,
		};
		const slot = { taskId: pending.submission.moderationTaskId, due: pending.nextQueryAt };
		expect((await request({ receipt: pending })).status).toBe(201);
		const unavailable = await request({ read: "approved" });
		expect(unavailable.status).toBe(404);
		expect(unavailable.receipt).toBeUndefined();
		expect((await request({ read: "recovery" })).receipt).toMatchObject({
			submission: pending.submission,
		});
		expect((await request({})).status).toBe(400);
		expect((await request({ read: "approved", query: slot })).status).toBe(400);
		expect((await request({ read: "approved", receipt })).status).toBe(400);
		const claim = async (query = slot) => {
			const response = await request({ query });
			return response.status;
		};
		expect(await claim({ ...slot, taskId: "wrong" })).toBe(200);
		expect(await claim({ ...slot, due: slot.due - 1 })).toBe(200);
		const results = await Promise.all(Array.from({ length: 12 }, () => claim()));
		expect(results.filter((status) => status === 204)).toHaveLength(1);
		expect(results.filter((status) => status === 200)).toHaveLength(11);
		await evictDurableObject(stub);
		expect(await claim()).toBe(200);
		await runInDurableObject(stub, async (_instance, state) => {
			await state.storage.put("image-query", { ...slot, until: Date.now() - 1 });
		});
		expect(await claim()).toBe(204);
		const later = Date.now() + 10_000;
		await request({
			receipt: {
				...pending,
				nextQueryAt: later,
				decision: {
					decision: "REVIEW",
					reasonCode: "IMAGE_PROCESSING",
					ruleVersion: pending.submission.ruleVersion,
				},
			},
		});
		expect(await claim({ ...slot, due: later })).toBe(200);
		expect((await request({ read: "approved" })).status).toBe(404);
		expect(await claim()).toBe(200);
		expect((await request({ receipt })).status).toBe(200);
		const terminal = await request({ query: { ...slot, due: receipt.nextQueryAt } });
		expect(terminal.status).toBe(200);
		expect(terminal.receipt).toMatchObject({ decision: { decision: "ALLOW" } });
	});

	it("expires private result receipts without extending their access on replay", async () => {
		const jobId = `owner-${crypto.randomUUID()}`;
		const receipt = imageResultFixture();
		receipt.context.jobId = jobId;
		const stub = namespace.get(namespace.idFromName(`media-job:${jobId}`));

		expect((await stub.imageResult(jobId, { receipt })).status).toBe(201);
		await runInDurableObject(stub, async (_instance, state) => {
			await state.storage.put("image-query", { until: Date.now() + 10_000 });
			await state.storage.put("image-result", {
				...receipt,
				context: { ...receipt.context, expiresAt: Date.now() - 1 },
			});
			await state.storage.setAlarm(Date.now());
		});
		await runDurableObjectAlarm(stub);
		await runInDurableObject(stub, async (_instance, state) => {
			expect(await state.storage.get("image-query")).toBeUndefined();
		});
		expect((await stub.imageResult(jobId, { read: "approved" })).status).toBe(404);
	});
	it.each([
		[1005, 1000],
		[1006, 1011],
		[1015, 1011],
		[1004, 1011],
		[1016, 1011],
		[2999, 1011],
		[5000, 1011],
		[1000, 1000],
		[1001, 1001],
		[1008, 1008],
		[1011, 1011],
		[4001, 4001],
	])("handles close status %s on a real socket using wire status %s", async (code, expected) => {
		const jobId = `owner-${crypto.randomUUID()}`;
		const socket = await subscribe(jobId);
		const closed: number[] = [];
		socket.addEventListener("close", (event) => {
			closed.push(event.code);
		});
		await runInDurableObject(
			namespace.get(namespace.idFromName(`media-job:${jobId}`)),
			(instance: MediaJobEvents, state) => {
				// The close event's status is synthetic; close() validates a real workerd WebSocket.
				instance.webSocketClose(state.getWebSockets()[0]!, code);
			},
		);
		await expect.poll(() => closed).toEqual([expected]);
	});
	it("reconnects after a client close without status and keeps a single notification stream", async () => {
		const jobId = `owner-${crypto.randomUUID()}`;
		const socket = await subscribe(jobId);
		socket.close();
		const stub = namespace.get(namespace.idFromName(`media-job:${jobId}`));
		await expect
			.poll(() => runInDurableObject(stub, (_instance, state) => state.getWebSockets().length))
			.toBe(0);
		const reconnected = await subscribe(jobId);
		const messages: string[] = [];
		reconnected.addEventListener("message", (event) => {
			messages.push((JSON.parse(String(event.data)) as { type: string }).type);
		});
		const value = notification(jobId);
		const changed = nextMessage(reconnected);
		expect((await signedJobEvent(value)).status).toBe(200);
		expect(await changed).toEqual({ type: "job-updated", ...value });
		const heartbeat = nextMessage(reconnected);
		reconnected.send(JSON.stringify({ type: "heartbeat", nonce: 1, cursor: value.eventId }));
		expect(await heartbeat).toMatchObject({ type: "heartbeat", nonce: 1, latest: null });
		expect(messages).toEqual(["job-updated", "heartbeat"]);
	});
	it("does not create an empty notification on first connection, and keeps the earliest alarm", async () => {
		const jobId = `owner-${crypto.randomUUID()}`;
		const stub = namespace.get(namespace.idFromName(`media-job:${jobId}`));
		await subscribe(jobId);
		const inspect = () =>
			runInDurableObject(stub, async (_instance, state) => ({
				notice: await state.storage.get("notification-state"),
				alarm: await state.storage.getAlarm(),
			}));
		const first = await inspect();
		expect(first.notice).toBeUndefined();
		expect(first.alarm).toBeGreaterThan(Date.now());
		await subscribe(jobId);
		expect(await inspect()).toEqual(first);
	});
	it("cannot attach, publish or write a receipt under another object's name before any state exists", async () => {
		const jobId = `owner-${crypto.randomUUID()}`;
		const stub = namespace.get(namespace.idFromName(`media-job:${jobId}`));
		const other = `owner-${crypto.randomUUID()}`;
		const receipt = imageResultFixture();
		receipt.context.jobId = other;
		const wrong = await stub.fetch(
			`https://internal/subscribe?protocol=2&jobId=${other}&expiresAt=${Date.now() + 50000}`,
			{ headers: { upgrade: "websocket" } },
		);
		expect(wrong.status).toBe(409);
		expect(await stub.publish(notification(other))).toBeNull();
		expect(
			(
				await stub.fetch("https://internal/publish", {
					method: "POST",
					body: JSON.stringify(notification(other)),
				})
			).status,
		).toBe(404);
		expect((await stub.imageResult(other, { receipt })).status).toBe(409);
		expect(
			(
				await stub.fetch("https://internal/image-result", {
					method: "POST",
					body: JSON.stringify({ jobId, receipt }),
				})
			).status,
		).toBe(404);
		await runInDurableObject(stub, async (_instance, state) => {
			expect(await state.storage.getAlarm()).toBeNull();
			expect((await state.storage.list()).size).toBe(0);
			expect(state.getWebSockets()).toHaveLength(0);
		});
	});
	it("does not overwrite a publication while the first subscription is being initialized", async () => {
		const jobId = `owner-${crypto.randomUUID()}`;
		const value = notification(jobId);
		const [, result] = await Promise.all([
			subscribe(jobId, expect.toBeOneOf([null, value])),
			signedJobEvent(value),
		]);
		expect(result.status).toBe(200);
		expect(
			await runInDurableObject(
				namespace.get(namespace.idFromName(`media-job:${jobId}`)),
				async (_instance, state) => state.storage.get("notification-state"),
			),
		).toEqual({ jobId, recent: [value.eventId] });
	});
	it("keeps the 101 upgrade through canonical forwarding, request scope and subscription authorization", async () => {
		const jobId = `owner-${crypto.randomUUID()}`;
		const socket = await subscribe(jobId);
		const value = notification(jobId);
		const changed = nextMessage(socket);
		const response = await signedJobEvent(value);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ persisted: true, eventId: value.eventId });
		expect(await changed).toEqual({ type: "job-updated", ...value });
		const state = await runInDurableObject(
			namespace.get(namespace.idFromName(`media-job:${jobId}`)),
			async (_instance, state) => state.storage.get("notification-state"),
		);
		expect(state).toEqual({ jobId, recent: [value.eventId] });
	});
	it("delivers through hibernation and safely rebroadcasts duplicate recovery intents", async () => {
		const jobId = `owner-${crypto.randomUUID()}`;
		const socket = await subscribe(jobId);
		const stub = namespace.get(namespace.idFromName(`media-job:${jobId}`));
		await evictDurableObject(stub);
		const value = notification(jobId, "b");
		for (let count = 0; count < 2; count += 1) {
			const changed = nextMessage(socket);
			expect((await signedJobEvent(value)).status).toBe(200);
			expect(await changed).toEqual({ type: "job-updated", ...value });
		}
		expect(
			await runInDurableObject(stub, async (_instance, state) =>
				state.storage.get("notification-state"),
			),
		).toMatchObject({ recent: [value.eventId] });
	});
	it("refreshes a connection established after the committed publication", async () => {
		const jobId = `owner-${crypto.randomUUID()}`;
		expect((await signedJobEvent(notification(jobId))).status).toBe(200);
		await subscribe(jobId, notification(jobId));
	});
	it("replays the persisted final hint in the v2 handshake without a second event frame", async () => {
		const jobId = `owner-${crypto.randomUUID()}`;
		const value = notification(jobId);
		expect((await signedJobEvent(value)).status).toBe(200);
		const socket = await subscribe(jobId, value);
		const response = nextMessage(socket);
		socket.send(JSON.stringify({ type: "heartbeat", nonce: 1, cursor: value.eventId }));
		expect(await response).toMatchObject({
			type: "heartbeat",
			protocol: 2,
			jobId,
			nonce: 1,
			latest: null,
		});
	});
	it("repairs persistence-before-broadcast loss after hibernation using an identity-only heartbeat", async () => {
		const jobId = `owner-${crypto.randomUUID()}`;
		const socket = await subscribe(jobId);
		const stub = namespace.get(namespace.idFromName(`media-job:${jobId}`));
		const value = notification(jobId, "b");
		await runInDurableObject(stub, async (_instance, state) => {
			await state.storage.put("notification-state", {
				jobId,
				latest: { ...value, version: "private", url: "private-url" },
				recent: [value.eventId],
			});
		});
		await evictDurableObject(stub);
		const response = nextMessage(socket);
		socket.send(JSON.stringify({ type: "heartbeat", nonce: 1, cursor: null, jobId: "attacker" }));
		const heartbeat = await response;
		expect(heartbeat).toMatchObject({ type: "heartbeat", jobId, latest: value, nonce: 1 });
		expect((heartbeat as { latest: unknown }).latest).toEqual(value);
	});
	it("does not let heartbeat traffic renew an expired authorization ticket", async () => {
		const jobId = `owner-${crypto.randomUUID()}`;
		const socket = await subscribe(jobId);
		const closed = new Promise<number>((resolve) =>
			socket.addEventListener("close", (event) => resolve(event.code), { once: true }),
		);
		await runInDurableObject(
			namespace.get(namespace.idFromName(`media-job:${jobId}`)),
			(_instance, state) => {
				for (const connected of state.getWebSockets())
					connected.serializeAttachment({ jobId, protocol: 2, expiresAt: Date.now() - 1 });
			},
		);
		socket.send(
			JSON.stringify({ type: "heartbeat", nonce: 1, cursor: null, expiresAt: Date.now() + 60_000 }),
		);
		expect(await closed).toBe(4001);
	});
	it("bounds heartbeat traffic and keeps clients unable to publish a result", async () => {
		for (const malicious of [
			JSON.stringify({ type: "job-updated", ...notification("attacker") }),
			JSON.stringify({ type: "heartbeat", nonce: 1, cursor: "invalid" }),
			"x".repeat(257),
		]) {
			const jobId = `owner-${crypto.randomUUID()}`;
			const socket = await subscribe(jobId);
			const closed = new Promise<number>((resolve) =>
				socket.addEventListener("close", (event) => resolve(event.code), { once: true }),
			);
			socket.send(malicious);
			expect(await closed).toBe(1008);
		}
		const socket = await subscribe(`owner-${crypto.randomUUID()}`);
		const response = nextMessage(socket);
		socket.send(JSON.stringify({ type: "heartbeat", nonce: 1, cursor: null }));
		await response;
		const closed = new Promise<number>((resolve) =>
			socket.addEventListener("close", (event) => resolve(event.code), { once: true }),
		);
		socket.send(JSON.stringify({ type: "heartbeat", nonce: 2, cursor: null }));
		expect(await closed).toBe(1008);
	});
	it("requires reauthentication when a connection expires", async () => {
		const jobId = `owner-${crypto.randomUUID()}`;
		const socket = await subscribe(jobId);
		const closed = new Promise<number>((resolve) =>
			socket.addEventListener("close", (event) => resolve(event.code), { once: true }),
		);
		const stub = namespace.get(namespace.idFromName(`media-job:${jobId}`));
		await runInDurableObject(stub, (_instance, state) => {
			for (const connected of state.getWebSockets())
				connected.serializeAttachment({ jobId, protocol: 2, expiresAt: Date.now() - 1 });
		});
		expect(await runDurableObjectAlarm(stub)).toBe(true);
		expect(await closed).toBe(4001);
	});
	it("denies wrong owners, cross-origin requests and unsigned publications", async () => {
		const request = (jobId: string, origin = "https://app.example") =>
			SELF.fetch(`https://app.example/api/media/jobs/${jobId}/events?protocol=2`, {
				headers: { origin, upgrade: "websocket", cookie: "session=owner" },
			});
		expect((await request("other-job")).status).toBe(404);
		expect((await request("owner-job", "https://other.example")).status).toBe(403);
		expect(
			(
				await SELF.fetch("https://app.example/internal/job-events", {
					method: "POST",
					body: JSON.stringify(notification("owner-job")),
				})
			).status,
		).toBe(401);
	});
});
