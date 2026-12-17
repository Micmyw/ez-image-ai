import { GUEST_UPLOAD_PATH } from "@repo/config/guest-trial";
import { guestAbuseHmacKeyIdentity } from "@repo/config/server";
import { MediaUploadSessionExpiredError } from "@repo/database/media-assets";
import { createFinalAssetObjectKey, MediaValidationError } from "@repo/storage";
import { runWithRequestDefer } from "@repo/utils/request-lifecycle";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	create: vi.fn(),
	replay: vi.fn(),
	switches: vi.fn(),
	verify: vi.fn(),
	write: vi.fn(),
	complete: vi.fn(),
	dispatch: vi.fn(),
	fail: vi.fn(),
	release: vi.fn(),
	claim: vi.fn(),
	journey: vi.fn(),
}));
vi.mock("@repo/database/media-guest-runtime", () => ({
	readGuestRuntimeSwitches: mocks.switches,
}));
vi.mock("@repo/database/media-guest-bootstrap", () => ({
	createGuestMediaUploadIntentTransaction: mocks.create,
	consumeGuestTurnstileTokenHash: vi.fn(),
}));
vi.mock("@repo/database/analytics", () => ({ recordGrowthEvent: mocks.journey }));
vi.mock("@repo/database/client", () => ({
	db: {},
	getSnapshotReader: () => ({}),
	getRequestSqlDatabase: () => ({}),
}));
vi.mock("@repo/database/media-assets", () => ({
	MediaUploadSessionExpiredError: class extends Error {},
	claimMediaUploadSessionFinalizationTransaction: mocks.claim,
	completeMediaUploadSessionTransaction: mocks.complete,
	failMediaUploadSessionFinalizationTransaction: mocks.fail,
	releaseInterruptedGuestUpload: mocks.release,
}));
vi.mock("@repo/jobs/orchestration/client", () => ({ dispatchJob: mocks.dispatch }));
vi.mock("@repo/storage", async (original) => ({
	...(await original<typeof import("@repo/storage")>()),
	putGuestReference: mocks.write,
}));
vi.mock("./lib/turnstile", () => ({
	cloudflareTurnstileVerifier: vi.fn(),
	verifyGuestTurnstileToken: mocks.verify,
}));
import { uploadGuestReference } from "./guest-upload";
import { ensureGuestBrowserSubject, guestUploadIdentity } from "./lib/guest-browser";
import { hashGuestAbuseBinding, loadGuestCapability } from "./lib/guest-capability";

const origin = "https://saas.test";
const secret = "local-guest-test-abuse-secret-longer-than-32-bytes";
const requestId = crypto.randomUUID();
const sha256 = "a".repeat(64);
const actionRef = crypto.randomUUID();
const file = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const guestSwitches = () => ({
	override: {
		enabled: true,
		version: 17,
		createdAt: new Date(),
		abuseHmacKeyVersion: "v1",
		abuseHmacKeyIdentity: guestAbuseHmacKeyIdentity(secret),
	},
	disabledKeys: [],
});
let headers: Headers;
let metadata: Record<string, unknown>;
let identity: ReturnType<typeof guestUploadIdentity>;
const send = (probe = false, patch: object = {}) => {
	const h = new Headers(headers);
	h.set("x-ezpic-upload", JSON.stringify({ ...metadata, ...patch }));
	if (probe) h.set("x-ezpic-upload-status", "1");
	return uploadGuestReference(
		new Request(origin + GUEST_UPLOAD_PATH, {
			method: "POST",
			headers: h,
			body: probe ? undefined : file,
		}),
	);
};
const stored = () => ({
	matches: true,
	originHash: hashGuestAbuseBinding(secret, "v1", "guest-origin", origin),
	ownerId: identity.ownerId,
	status: "COMPLETED",
	objectKey: createFinalAssetObjectKey(
		identity.ownerId,
		identity.assetId,
		identity.objectNonce,
		"image/png",
	),
	stagingObjectKey: "unused",
	expiresAt: new Date(Date.now() + 60_000),
});
beforeEach(async () => {
	vi.resetAllMocks();
	for (const [key, value] of Object.entries({
		NODE_ENV: "test",
		NEXT_PUBLIC_SAAS_URL: origin,
		GUEST_MEDIA_ENABLED: "true",
		GUEST_PROMOTION_PERIOD: "launch",
		MEDIA_GENERATION_ENABLED: "true",
		MEDIA_ENABLED_PROVIDERS: "kie",
		MEDIA_KIE_IMAGE_CERTIFIED_CATALOG_VERSIONS: "2026-09-14.1",
		KIE_API_KEY: "fake-api-key",
		MEDIA_TRUSTED_PROXY_PROVIDER: "cloudflare",
		GUEST_ABUSE_HMAC_SECRET: secret,
		GUEST_ABUSE_HMAC_VERSION: "v1",
		BETTER_AUTH_SECRET: "local-signing-secret-at-least-32-characters",
	}))
		vi.stubEnv(key, value);
	mocks.switches.mockImplementation(async (_db, _keys, probe) => ({
		...guestSwitches(),
		replay: probe ? await mocks.replay(probe) : undefined,
	}));
	const cookies = new Headers();
	identity = guestUploadIdentity(ensureGuestBrowserSubject(new Headers(), cookies), requestId);
	metadata = {
		requestId,
		sha256,
		productKey: "image-gpt-image-2",
		contentType: "image/png",
		bytes: file.length,
		journey: { actionRef },
		capabilityVersion: (await loadGuestCapability()).snapshot.version,
	};
	headers = new Headers({
		origin,
		cookie:
			cookies.get("set-cookie")!.split(";")[0]! +
			"; consent=true; consent_version=2; ezpic_analytics_session=sha256:" +
			"c".repeat(64),
		"cf-connecting-ip": "203.0.113.12",
		"content-type": "image/png",
		"x-turnstile-token": "proof",
	});
	mocks.switches.mockClear();
	mocks.replay.mockResolvedValue(null);
	mocks.create.mockImplementation(async ({ expiresAt }) => ({ status: "CREATED", expiresAt }));
	mocks.write.mockResolvedValue({ sha256, etag: "store", versionId: null });
	mocks.complete.mockResolvedValue({ id: identity.assetId, reviewEventId: "event" });
	mocks.release.mockResolvedValue(1);
});
afterEach(() => vi.unstubAllEnvs());

describe("private single-request guest upload", () => {
	it("streams to one server-owned key after admission, then dispatches only the committed review", async () => {
		const tasks: Promise<unknown>[] = [];
		const response = await runWithRequestDefer(
			(task) => tasks.push(task),
			() => send(),
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("cache-control")).toBe("private, no-store");
		expect(await response.json()).toEqual({
			status: "SEALED",
			assetId: identity.assetId,
			expiresAt: expect.any(String),
		});
		expect(mocks.verify).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				token: "proof",
				clientIp: "203.0.113.12",
				action: "guest_upload",
				hostname: "saas.test",
			}),
			expect.anything(),
		);
		expect(mocks.switches).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.any(Array),
			expect.objectContaining({ sessionId: identity.sessionId, assetId: identity.assetId, sha256 }),
		);
		const input = mocks.create.mock.calls[0]![0];
		expect(input).toMatchObject({
			assetId: identity.assetId,
			completionTokenHash: identity.completionTokenHash,
			ownerId: identity.ownerId,
			sessionId: identity.sessionId,
			expectedSha256: sha256,
			expectedBytes: 8n,
			finalizationToken: expect.any(String),
			objectKey: stored().objectKey,
			browserSubjectHash: expect.stringMatching(/^[a-f0-9]{64}$/),
		});
		expect(input.objectKey).not.toBe(input.stagingObjectKey);
		expect(mocks.verify).toHaveBeenCalledBefore(mocks.create);
		expect(mocks.create).toHaveBeenCalledBefore(mocks.write);
		expect(mocks.write).toHaveBeenCalledExactlyOnceWith({
			bucket: "media",
			key: input.objectKey,
			body: expect.any(ReadableStream),
			contentLength: 8,
			contentType: "image/png",
			expectedSha256: sha256,
		});
		expect(mocks.write).toHaveBeenCalledBefore(mocks.complete);
		expect(mocks.complete).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				guestAssetId: input.assetId,
				finalizationToken: input.finalizationToken,
				sessionId: input.sessionId,
				checksum: sha256,
				storageEtag: "store",
			}),
			expect.anything(),
		);
		expect(tasks).toHaveLength(1);
		await Promise.all(tasks);
		expect(mocks.complete).toHaveBeenCalledBefore(mocks.dispatch);
		expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(
			"media-deliver-events",
			{ eventIds: ["event"] },
			expect.objectContaining({ idempotencyKey: "upload-review:event" }),
		);
		expect(mocks.journey).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				diagnostics: expect.objectContaining({ stage: "upload_sealed", actionRef }),
			}),
		);
	});
	it.each([
		["cookie", "", 412],
		["origin", "https://other.test", 403],
		["cf-connecting-ip", "", 403],
		["content-encoding", "gzip", 400],
		["content-type", "text/plain", 400],
		["content-length", "9", 400],
	] as const)("rejects bad %s before any reads", async (key, value, status) => {
		headers.set(key, value);
		expect((await send()).status).toBe(status);
		expect(mocks.switches).not.toHaveBeenCalled();
		expect(mocks.write).not.toHaveBeenCalled();
	});
	it.each([
		{ requestId: "" },
		{ sha256: "bad" },
		{ bytes: 10485761 },
		{ contentType: "image/svg+xml" },
		{ objectKey: "mine" },
		{ productKey: "forged" },
		{ capabilityVersion: "old" },
	])("rejects invalid, forged or outdated metadata %s", async (patch) => {
		expect((await send(false, patch)).status).toBe(400);
		expect(mocks.verify).not.toHaveBeenCalled();
		expect(mocks.create).not.toHaveBeenCalled();
		expect(mocks.write).not.toHaveBeenCalled();
	});
	it("fails closed on disabled policy, failed challenge or rate limit without a write", async () => {
		mocks.switches.mockResolvedValueOnce({ override: null, disabledKeys: [] });
		expect((await send()).status).toBe(403);
		mocks.verify.mockRejectedValueOnce(new Error("TURNSTILE_REPLAYED"));
		expect((await send()).status).toBe(403);
		const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
		mocks.create.mockRejectedValueOnce(
			Object.assign(new Error("GUEST_UPLOAD_RATE_LIMITED"), { retryAt: Date.now() + 29_950 }),
		);
		const rejected = await send().finally(() => clock.mockRestore());
		expect(rejected.status).toBe(429);
		expect(rejected.headers.get("retry-after")).toBe("30");
		expect(rejected.headers.get("cache-control")).toBe("private, no-store");
		expect(mocks.write).not.toHaveBeenCalled();
		expect(mocks.dispatch).not.toHaveBeenCalled();
	});
	it("only probes the same immutable receipt and never repeats storage or the challenge", async () => {
		expect(await (await send(true)).json()).toEqual({ status: "RETRY" });
		mocks.replay.mockResolvedValueOnce({ ...stored(), status: "FINALIZING", active: true });
		expect(await (await send(true)).json()).toEqual({ status: "PENDING", retryAfterMs: 500 });
		mocks.replay.mockResolvedValue(stored());
		for (const probe of [true, false])
			expect(await (await send(probe)).json()).toMatchObject({
				status: "SEALED",
				assetId: identity.assetId,
			});
		for (const change of [
			{ ownerId: "different" },
			{ matches: false },
			{ originHash: "different" },
		]) {
			mocks.replay.mockResolvedValueOnce({ ...stored(), ...change });
			expect((await send(true)).status).toBe(409);
		}
		for (const mock of [mocks.verify, mocks.claim, mocks.create, mocks.write, mocks.dispatch])
			expect(mock).not.toHaveBeenCalled();
	});
	it("only probes after losing the creation race, even with another valid challenge", async () => {
		mocks.create.mockResolvedValueOnce({ status: "EXISTS" });
		const response = await send();
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ status: "PENDING", retryAfterMs: 500 });
		mocks.replay.mockResolvedValueOnce(stored());
		expect(await (await send(true)).json()).toMatchObject({
			status: "SEALED",
			assetId: identity.assetId,
		});
		expect(mocks.verify).toHaveBeenCalledOnce();
		expect(mocks.create).toHaveBeenCalledOnce();
		for (const mock of [mocks.write, mocks.claim, mocks.dispatch, mocks.journey, mocks.complete])
			expect(mock).not.toHaveBeenCalled();
	});

	it("stops an expired interrupted upload on its signed browser probe", async () => {
		mocks.switches.mockResolvedValueOnce({ ...guestSwitches(), expiredSlot: true });
		const response = await send(true);
		expect(response.status).toBe(410);
		expect(await response.json()).toEqual({ message: "GUEST_UPLOAD_SESSION_EXPIRED" });
		expect(mocks.switches.mock.calls[0]![2].probeBrowserSubjectHash).toMatch(/^[a-f0-9]{64}$/);
		for (const mock of [mocks.create, mocks.verify, mocks.claim, mocks.write, mocks.dispatch])
			expect(mock).not.toHaveBeenCalled();
	});

	it("returns the deadline of the original upload slot and stops on expiry before a write", async () => {
		const expiresAt = new Date(Date.now() + 60_000);
		mocks.create.mockRejectedValueOnce(new Error("GUEST_UPLOAD_SESSION_EXPIRED"));
		const expired = await send();
		expect(expired.status).toBe(410);
		expect(mocks.write).not.toHaveBeenCalled();
		expect(mocks.dispatch).not.toHaveBeenCalled();
		mocks.create.mockResolvedValueOnce({ status: "CREATED", expiresAt });
		expect(await (await send()).json()).toEqual({
			status: "SEALED",
			assetId: identity.assetId,
			expiresAt: expiresAt.toISOString(),
		});
	});
	it.each(["claim", "seal"])("returns 410 if the upload expires during %s", async (step) => {
		if (step === "claim") {
			mocks.replay.mockResolvedValueOnce({ ...stored(), status: "PENDING", active: false });
			mocks.claim.mockRejectedValueOnce(new MediaUploadSessionExpiredError());
		} else mocks.complete.mockRejectedValueOnce(new MediaUploadSessionExpiredError());
		const response = await send();
		expect(response.status).toBe(410);
		expect(await response.json()).toEqual({ message: "GUEST_UPLOAD_SESSION_EXPIRED" });
		expect(mocks.write).toHaveBeenCalledTimes(step === "claim" ? 0 : 1);
		expect(mocks.dispatch).not.toHaveBeenCalled();
		expect(mocks.journey).not.toHaveBeenCalled();
	});
	it("uses the renewed lease for a permitted retry without creating another reservation", async () => {
		const prior = { ...stored(), status: "FINALIZING", active: false };
		mocks.replay.mockResolvedValue(prior);
		mocks.claim.mockResolvedValue({
			outcome: "CLAIMED",
			asset: { objectKey: prior.objectKey },
			finalizationToken: "renewed",
		});
		expect((await send()).status).toBe(200);
		expect(mocks.complete).toHaveBeenCalledWith(
			expect.objectContaining({ finalizationToken: "renewed" }),
			expect.anything(),
		);
		expect(mocks.verify).not.toHaveBeenCalled();
		expect(mocks.create).not.toHaveBeenCalled();
	});
	it("terminalizes only proven validation failures, shortens an interrupted lease, and never publishes uncommitted work", async () => {
		mocks.write.mockRejectedValueOnce(
			new MediaValidationError("OUTPUT_MEDIA_TYPE_MISMATCH", "private storage detail"),
		);
		const invalid = await send();
		expect(invalid.status).toBe(400);
		expect(await invalid.json()).toEqual({ message: "GUEST_UPLOAD_INVALID_IMAGE" });
		mocks.write.mockRejectedValueOnce(new Error("OUTPUT_MEDIA_TYPE_MISMATCH"));
		expect((await send()).status).toBe(503);
		mocks.complete.mockRejectedValueOnce(new Error("unknown commit"));
		expect((await send()).status).toBe(503);
		expect(mocks.fail).toHaveBeenCalledOnce();
		expect(mocks.release).toHaveBeenCalledTimes(2);
		expect(mocks.dispatch).not.toHaveBeenCalled();
		expect(mocks.journey).not.toHaveBeenCalled();
	});
	it("keeps a committed upload when dispatch fails; the event remains durable", async () => {
		mocks.dispatch.mockRejectedValueOnce(new Error("timeout"));
		expect((await send()).status).toBe(200);
		expect(mocks.dispatch).toHaveBeenCalledOnce();
		expect(mocks.fail).not.toHaveBeenCalled();
		expect(mocks.release).not.toHaveBeenCalled();
	});
});
