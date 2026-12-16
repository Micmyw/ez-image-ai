import { describe, it, expect, vi } from "vitest";

import {
	uploadGuestDraft,
	prepareGuestDraftUpload,
	createGuestDraftUploadIntent,
	completeGuestDraftUpload,
	type GuestDraftUploadCheckpoint,
} from "./guest-draft-client";

const file = new File(["same private bytes"], "reference.png", { type: "image/png" });
const input = {
	capabilityVersion: "cap-v1",
	productKey: "image-nano-banana-2-lite" as const,
	skuKey: "nano-banana-2-lite-1k" as const,
	file,
	prompt: "Keep the subject",
	aspectRatio: "auto" as const,
	turnstileToken: "fresh-challenge",
};
const ready = {
	status: "READY",
	claimToken: "c".repeat(43),
	continueUrl: "/draft/continue",
	productKey: input.productKey,
	skuKey: input.skuKey,
	accessHint: "guest-trial",
};
function requestUrl(url: RequestInfo | URL): string {
	return typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
}
function fixture(
	firstCompletion: () => Response = () => Response.json({ status: "PENDING", retryAfterMs: 500 }),
) {
	let checkpoint: GuestDraftUploadCheckpoint | null = null;
	let completionCalls = 0;
	const fetcher = vi.fn(async (url: RequestInfo | URL) =>
		requestUrl(url).endsWith("upload-intents")
			? Response.json({
					sessionId: "original-session",
					assetId: "original-asset",
					uploadUrl: "https://storage.test/original-signed-upload",
					completionToken: "b".repeat(43),
					expiresAt: "2035-10-19T12:00:00.000Z",
				})
			: requestUrl(url).endsWith("upload-preparations")
				? Response.json({ status: "SEALED" })
				: ++completionCalls === 1
					? firstCompletion()
					: Response.json(ready),
	);
	const uploadFile = vi.fn().mockResolvedValue(undefined);
	return {
		get checkpoint() {
			return checkpoint;
		},
		onCheckpoint: (value: GuestDraftUploadCheckpoint) => {
			checkpoint = value;
		},
		fetcher,
		uploadFile,
		options: {
			fetcher: fetcher as typeof fetch,
			uploadFile,
			completion: { maximumAttempts: 1, wait: vi.fn() },
		},
	};
}
describe("guest upload retry keeps the immutable upload intent", () => {
	it("recovers a lost first READY reply with the original upload identity and no extra wait", async () => {
		const f = fixture();
		const requests = vi
			.fn<typeof fetch>()
			.mockRejectedValueOnce(new TypeError("response lost"))
			.mockResolvedValueOnce(Response.json(ready));
		const wait = vi.fn();
		const result = await uploadGuestDraft(
			{ ...input, onCheckpoint: f.onCheckpoint },
			{
				...f.options,
				completion: { fetcher: requests, maximumAttempts: 2, wait },
			},
		);
		expect(result.claimToken).toBe(ready.claimToken);
		expect(f.uploadFile).toHaveBeenCalledOnce();
		expect(requests).toHaveBeenCalledTimes(2);
		expect(wait).not.toHaveBeenCalled();
		const [first, retry] = requests.mock.calls;
		expect(new Headers(first![1]?.headers).has("x-ezpic-upload-request")).toBe(false);
		expect(new Headers(retry![1]?.headers).get("x-ezpic-upload-request")).toBe(
			f.checkpoint?.requestId,
		);
		expect(first![1]?.body).toBe(retry![1]?.body);
	});
	it.each([
		[
			"disconnected",
			() => {
				throw new TypeError("Failed to fetch");
			},
		],
		[
			"interrupted body",
			() =>
				new Response(
					new ReadableStream({
						start(c) {
							c.error(new TypeError("terminated"));
						},
					}),
				),
		],
		["gateway failure", () => new Response("Worker unavailable", { status: 502 })],
		["truncated JSON", () => new Response('{"status":"REA')],
		[
			"aborted response body",
			() =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.error(new DOMException("body interrupted", "AbortError"));
						},
					}),
				),
		],
	] as const)("recovers one %s while polling the original submission", async (_name, interrupt) => {
		const f = fixture();
		const completion = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({ status: "PENDING", retryAfterMs: 500 }))
			.mockImplementationOnce(async () => interrupt())
			.mockResolvedValueOnce(Response.json(ready));
		const handoff = await uploadGuestDraft(
			{ ...input, onCheckpoint: f.onCheckpoint },
			{
				...f.options,
				completion: { fetcher: completion, maximumAttempts: 3, wait: vi.fn() },
			},
		);
		expect(handoff.claimToken).toBe(ready.claimToken);
		expect(f.uploadFile).toHaveBeenCalledOnce();
		expect(completion).toHaveBeenCalledTimes(3);
		expect(new Set(completion.mock.calls.map(([, init]) => init?.body)).size).toBe(1);
	});
	it("keeps the original settings after a second interrupted poll", async () => {
		const f = fixture();
		const completion = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({ status: "PENDING", retryAfterMs: 500 }))
			.mockRejectedValue(new TypeError("Failed to fetch"));
		await expect(
			uploadGuestDraft(
				{ ...input, onCheckpoint: f.onCheckpoint },
				{
					...f.options,
					completion: { fetcher: completion, wait: vi.fn() },
				},
			),
		).rejects.toThrow();
		expect(completion).toHaveBeenCalledTimes(3);
		expect(f.checkpoint?.requestFingerprint).toBeTruthy();
		expect(f.checkpoint?.handoff).toBeUndefined();
	});
	it("keeps the settings locked if the recovery poll is still pending at the attempt limit", async () => {
		const f = fixture();
		const pending = () => Response.json({ status: "PENDING", retryAfterMs: 500 });
		const completion = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(pending())
			.mockResolvedValueOnce(new Response("Worker failed", { status: 500 }))
			.mockResolvedValueOnce(pending());
		await expect(
			uploadGuestDraft(
				{ ...input, onCheckpoint: f.onCheckpoint },
				{
					...f.options,
					completion: { fetcher: completion, maximumAttempts: 3, wait: vi.fn() },
				},
			),
		).rejects.toThrow("GUEST_UPLOAD_COMPLETION_FAILED");
		expect(f.checkpoint?.requestFingerprint).toBeTruthy();
		expect(completion).toHaveBeenCalledTimes(3);
	});
	it.each([403, 429, 500])(
		"stops on an application error (%s) after a pending poll",
		async (status) => {
			const f = fixture();
			const completion = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(Response.json({ status: "PENDING", retryAfterMs: 500 }))
				.mockResolvedValueOnce(Response.json({ message: "unavailable" }, { status }));
			await expect(
				uploadGuestDraft(
					{ ...input, onCheckpoint: f.onCheckpoint },
					{
						...f.options,
						completion: { fetcher: completion, wait: vi.fn() },
					},
				),
			).rejects.toThrow("GUEST_UPLOAD_COMPLETION_FAILED");
			expect(completion).toHaveBeenCalledTimes(2);
			expect(f.checkpoint?.handoff).toBeUndefined();
		},
	);
	it.each(["GUEST_UPLOAD_PREVIOUS_PENDING", "GUEST_BROWSER_COOKIE_REQUIRED"])(
		"preserves the actionable server boundary %s",
		async (code) => {
			await expect(
				createGuestDraftUploadIntent(
					{
						capabilityVersion: input.capabilityVersion,
						productKey: input.productKey,
						contentType: "image/png",
						bytes: file.size,
						sha256: "a".repeat(64),
						turnstileToken: "challenge",
					},
					vi.fn(async () => Response.json({ message: code }, { status: 409 })),
				),
			).rejects.toThrow(code);
		},
	);
	it("keeps an unconfirmed consumed-completion response unknown without allocating another intent", async () => {
		const f = fixture(() => new Response("unconfirmed", { status: 503 }));
		await expect(
			uploadGuestDraft({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow("GUEST_UPLOAD_COMPLETION_FAILED");
		f.fetcher.mockResolvedValue(new Response("unconfirmed", { status: 503 }));
		await expect(
			uploadGuestDraft({ ...input, checkpoint: f.checkpoint }, f.options),
		).rejects.toThrow("GUEST_UPLOAD_COMPLETION_FAILED");
		expect(
			f.fetcher.mock.calls.filter(([url]) => requestUrl(url).endsWith("upload-intents")),
		).toHaveLength(1);
		expect(f.uploadFile).toHaveBeenCalledOnce();
		expect(f.checkpoint?.handoff).toBeUndefined();
	});
	it("continues the same asset/session after a pending timeout without uploading or allocating again", async () => {
		const f = fixture();
		await expect(
			uploadGuestDraft({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow("GUEST_UPLOAD_COMPLETION_TIMEOUT");
		expect(f.checkpoint?.uploaded).toBe(true);
		await expect(
			uploadGuestDraft(
				{
					...input,
					checkpoint: f.checkpoint,
					onCheckpoint: f.onCheckpoint,
					turnstileToken: "another-challenge",
				},
				f.options,
			),
		).resolves.toMatchObject({ claimToken: ready.claimToken });
		expect(
			f.fetcher.mock.calls.filter(([url]) => requestUrl(url).endsWith("upload-intents")),
		).toHaveLength(1);
		expect(f.uploadFile).toHaveBeenCalledTimes(1);
		const requests = f.fetcher.mock.calls.filter(([url]) =>
			requestUrl(url).endsWith("upload-completions"),
		);
		expect(requests).toHaveLength(2);
	});
	it("retains the same upload after an unknown completion HTTP failure", async () => {
		const f = fixture(() => new Response("unavailable", { status: 503 }));
		await expect(
			uploadGuestDraft({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow("GUEST_UPLOAD_COMPLETION_FAILED");
		const resume = vi.fn<typeof fetch>().mockResolvedValue(Response.json(ready));
		await uploadGuestDraft(
			{ ...input, checkpoint: f.checkpoint, onCheckpoint: f.onCheckpoint },
			{ ...f.options, completion: { ...f.options.completion, fetcher: resume } },
		);
		expect(f.uploadFile).toHaveBeenCalledTimes(1);
		expect(f.fetcher).toHaveBeenCalledTimes(3);
		expect(resume).toHaveBeenCalledOnce();
		expect(new Headers(resume.mock.calls[0]![1]?.headers).get("x-ezpic-upload-request")).toBe(
			f.checkpoint?.requestId,
		);
		expect(f.options.completion.wait).not.toHaveBeenCalled();
	});
	it("retries an uncertain PUT against its original staging URL and identical file", async () => {
		const f = fixture(() => Response.json(ready));
		f.uploadFile.mockRejectedValueOnce(new Error("unknown transport result"));
		await expect(
			uploadGuestDraft({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow("unknown transport result");
		await uploadGuestDraft(
			{ ...input, checkpoint: f.checkpoint, onCheckpoint: f.onCheckpoint },
			f.options,
		);
		expect(
			f.fetcher.mock.calls.filter(([url]) => requestUrl(url).endsWith("upload-intents")),
		).toHaveLength(1);
		expect(f.uploadFile.mock.calls[0]![0]).toBe(f.uploadFile.mock.calls[1]![0]);
		expect(f.uploadFile.mock.calls[1]![1]).toBe(file);
	});
	it.each([
		{ prompt: "Changed prompt" },
		{ aspectRatio: "1:1" },
		{ skuKey: "gpt-image-2-1k" },
		{ file: new File(["different bytes"], file.name, { type: file.type }) },
		{ capabilityVersion: "cap-v2" },
	])("refuses changed immutable input on a retained checkpoint %s", async (patch) => {
		const f = fixture(() => new Response("unknown completion", { status: 503 }));
		await expect(
			uploadGuestDraft({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow();
		const calls = f.fetcher.mock.calls.length;
		await expect(
			uploadGuestDraft({ ...input, ...patch, checkpoint: f.checkpoint } as never, f.options),
		).rejects.toThrow("GUEST_UPLOAD_RETRY_INPUT_CHANGED");
		expect(f.fetcher).toHaveBeenCalledTimes(calls);
		expect(f.uploadFile).toHaveBeenCalledTimes(1);
	});
	it("allows edited instructions after confirmed PENDING without uploading the file again", async () => {
		const f = fixture();
		await expect(
			uploadGuestDraft({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow("GUEST_UPLOAD_COMPLETION_TIMEOUT");
		expect(f.checkpoint?.requestFingerprint).toBeUndefined();
		await uploadGuestDraft(
			{
				...input,
				prompt: "A revised instruction",
				checkpoint: f.checkpoint,
				onCheckpoint: f.onCheckpoint,
			},
			f.options,
		);
		expect(f.uploadFile).toHaveBeenCalledOnce();
		expect(
			f.fetcher.mock.calls.filter(([url]) => requestUrl(url).endsWith("upload-intents")),
		).toHaveLength(1);
	});
	it("refuses an expired session without silently creating a new upload", async () => {
		const f = fixture();
		await expect(
			uploadGuestDraft({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow();
		const calls = f.fetcher.mock.calls.length;
		await expect(
			uploadGuestDraft(
				{ ...input, checkpoint: f.checkpoint },
				{ ...f.options, now: () => new Date("2036-01-01").getTime() },
			),
		).rejects.toThrow("GUEST_UPLOAD_SESSION_EXPIRED");
		expect(f.fetcher).toHaveBeenCalledTimes(calls);
	});
	it("replays a known successful handoff without consuming completion again", async () => {
		const f = fixture(() => Response.json(ready));
		const first = await uploadGuestDraft({ ...input, onCheckpoint: f.onCheckpoint }, f.options);
		expect(await uploadGuestDraft({ ...input, checkpoint: f.checkpoint }, f.options)).toEqual(
			first,
		);
		expect(f.fetcher).toHaveBeenCalledTimes(3);
		expect(f.uploadFile).toHaveBeenCalledTimes(1);
	});
	it("starts with an empty prompt, then reuses the same file for a different model and prompt", async () => {
		const f = fixture(() => Response.json(ready));
		await prepareGuestDraftUpload({ ...input, onCheckpoint: f.onCheckpoint }, f.options);
		expect(f.checkpoint?.sealed).toBe(true);
		expect(f.checkpoint?.requestFingerprint).toBeUndefined();
		await uploadGuestDraft(
			{
				...input,
				prompt: "A new instruction",
				checkpoint: f.checkpoint,
				onCheckpoint: f.onCheckpoint,
			},
			f.options,
		);
		expect(f.uploadFile).toHaveBeenCalledOnce();
		expect(
			f.fetcher.mock.calls.filter(([url]) => requestUrl(url).endsWith("upload-intents")),
		).toHaveLength(1);
	});
	it("keeps one request ID after an unknown intent response", async () => {
		const f = fixture(() => Response.json(ready));
		f.fetcher.mockRejectedValueOnce(new Error("unknown intent"));
		await expect(
			prepareGuestDraftUpload({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow("unknown intent");
		const requestId = f.checkpoint?.requestId;
		expect(requestId).toBeTruthy();
		expect(f.checkpoint?.intent).toBeUndefined();
		await prepareGuestDraftUpload(
			{ ...input, checkpoint: f.checkpoint, onCheckpoint: f.onCheckpoint },
			f.options,
		);
		expect(f.checkpoint?.requestId).toBe(requestId);
		expect(f.uploadFile).toHaveBeenCalledOnce();
	});
	it("stops a rejected upload before completion and identifies the invalid reference", async () => {
		const f = fixture(() => Response.json(ready));
		const original = f.fetcher.getMockImplementation()!;
		f.fetcher.mockImplementation(async (url) =>
			requestUrl(url).endsWith("upload-preparations")
				? Response.json({ status: "INVALID_IMAGE" })
				: original(url),
		);
		await expect(
			uploadGuestDraft({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow("GUEST_UPLOAD_INVALID_IMAGE");
		expect(f.fetcher.mock.calls.map(([url]) => requestUrl(url))).toEqual([
			"/api/media/guest-drafts/upload-intents",
			"/api/media/guest-drafts/upload-preparations",
		]);
		expect(f.uploadFile).toHaveBeenCalledOnce();
	});
	it("retries unknown sealing on the original intent without another PUT", async () => {
		const f = fixture(() => Response.json(ready));
		const original = f.fetcher.getMockImplementation()!;
		let rejected = false;
		f.fetcher.mockImplementation(async (url) => {
			if (requestUrl(url).endsWith("upload-preparations") && !rejected) {
				rejected = true;
				return new Response("unknown", { status: 503 });
			}
			return original(url);
		});
		await expect(
			prepareGuestDraftUpload({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow("GUEST_UPLOAD_PREPARATION_FAILED");
		expect(f.checkpoint?.uploaded).toBe(true);
		expect(f.checkpoint?.sealed).toBe(false);
		await prepareGuestDraftUpload(
			{ ...input, checkpoint: f.checkpoint, onCheckpoint: f.onCheckpoint },
			f.options,
		);
		expect(f.uploadFile).toHaveBeenCalledOnce();
		expect(f.checkpoint?.sealed).toBe(true);
	});
	it.each([
		"GUEST_UPLOAD_CONTENT_REJECTED",
		"GUEST_UPLOAD_REVIEW_REQUIRED",
		"GUEST_UPLOAD_SAFETY_UNAVAILABLE",
	])("stops polling immediately on the terminal server outcome %s", async (code) => {
		const fetcher = vi.fn(async () => Response.json({ status: "FAILED", code }));
		const wait = vi.fn();
		await expect(
			completeGuestDraftUpload(
				{
					sessionId: "session",
					completionToken: "b".repeat(43),
					capabilityVersion: input.capabilityVersion,
					productKey: input.productKey,
					skuKey: input.skuKey,
					sha256: "a".repeat(64),
					prompt: input.prompt,
				},
				{ fetcher, wait },
			),
		).rejects.toThrow(code);
		expect(fetcher).toHaveBeenCalledOnce();
		expect(wait).not.toHaveBeenCalled();
	});
});
