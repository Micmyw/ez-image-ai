import { describe, it, expect, vi } from "vitest";

import {
	submitPreparedGuestDraft,
	type GuestDraftSubmission,
	type GuestUploadPreparationInput,
	prepareGuestDraftUpload,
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
	handoff: "SESSION_READY",
};
async function prepareAndSubmit(
	draft: GuestUploadPreparationInput & Omit<GuestDraftSubmission, "checkpoint">,
	options: {
		fetcher: typeof fetch;
		completion: NonNullable<Parameters<typeof submitPreparedGuestDraft>[1]>;
		now?: () => number;
	},
) {
	const checkpoint = await prepareGuestDraftUpload(draft, options);
	return submitPreparedGuestDraft(
		{ ...draft, checkpoint },
		{
			fetcher: options.fetcher,
			...options.completion,
		},
	);
}

function requestUrl(url: RequestInfo | URL): string {
	return typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
}
function fixture(
	firstCompletion: () => Response = () => Response.json({ status: "PENDING", retryAfterMs: 500 }),
) {
	let checkpoint: GuestDraftUploadCheckpoint | null = null;
	let completionCalls = 0;
	const uploadFile = vi.fn();
	const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
		if (requestUrl(url).endsWith("/upload")) {
			if (init?.body) uploadFile(init.body);
			return Response.json({
				status: "SEALED",
				assetId: "original-asset",
				expiresAt: "2035-10-19T12:00:00.000Z",
			});
		}
		return ++completionCalls === 1 ? firstCompletion() : Response.json(ready);
	});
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
			completion: { maximumAttempts: 1, wait: vi.fn() },
		},
	};
}
describe("guest upload retry keeps the immutable upload identity", () => {
	it.each([
		[410, "GUEST_UPLOAD_SESSION_EXPIRED"],
		[409, "GUEST_UPLOAD_REQUEST_CONFLICT"],
	] as const)(
		"does not resend the photo when the recovery probe returns %s",
		async (status, message) => {
			const f = fixture();
			f.fetcher
				.mockRejectedValueOnce(new TypeError("lost response"))
				.mockResolvedValueOnce(Response.json({ message }, { status }));
			await expect(
				prepareGuestDraftUpload({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
			).rejects.toThrow(message);
			expect(f.fetcher.mock.calls.map(([, init]) => init?.body)).toEqual([file, undefined]);
			expect(new Headers(f.fetcher.mock.calls[1]![1]?.headers).has("x-turnstile-token")).toBe(
				false,
			);
		},
	);
	it.each(["1", "3600", "0", "-1", "1.5", "3601", "later"])(
		"accepts only a bounded server upload delay (%s) and never resends on refusal",
		async (seconds) => {
			const f = fixture();
			const before = Date.now();
			f.fetcher.mockResolvedValueOnce(
				Response.json(
					{ message: "GUEST_UPLOAD_RATE_LIMITED" },
					{
						status: 429,
						headers: { "Retry-After": seconds },
					},
				),
			);
			await expect(
				prepareGuestDraftUpload({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
			).rejects.toThrow("GUEST_UPLOAD_RATE_LIMITED");
			expect(f.fetcher).toHaveBeenCalledOnce();
			if (seconds === "1" || seconds === "3600")
				expect(f.checkpoint?.retryUploadAt).toBeGreaterThanOrEqual(before + Number(seconds) * 1000);
			else expect(f.checkpoint?.retryUploadAt).toBeUndefined();
		},
	);
	it("retries a refused write directly, then probes any unknown outcome with that same identity", async () => {
		const f = fixture();
		const send = (time: number) =>
			prepareGuestDraftUpload(
				{ ...input, checkpoint: f.checkpoint, onCheckpoint: f.onCheckpoint },
				{ ...f.options, now: () => time },
			);
		f.fetcher.mockResolvedValueOnce(
			Response.json(
				{ message: "GUEST_UPLOAD_RATE_LIMITED" },
				{ status: 429, headers: { "Retry-After": "30" } },
			),
		);
		await expect(send(Date.now())).rejects.toThrow("GUEST_UPLOAD_RATE_LIMITED");
		const until = f.checkpoint!.retryUploadAt!;
		await expect(send(until - 1)).rejects.toThrow("GUEST_UPLOAD_RATE_LIMITED");
		expect(f.fetcher).toHaveBeenCalledOnce();
		f.fetcher
			.mockRejectedValueOnce(new TypeError("lost reply"))
			.mockRejectedValueOnce(new TypeError("probe failed"));
		await expect(send(until)).rejects.toThrow("probe failed");
		expect(f.checkpoint?.retryUploadAt).toBeUndefined();
		await expect(send(until + 1)).resolves.toMatchObject({
			receipt: { assetId: "original-asset" },
		});
		expect(f.fetcher.mock.calls.map(([, init]) => init?.body)).toEqual([
			file,
			file,
			undefined,
			undefined,
		]);
		for (const [, init] of f.fetcher.mock.calls)
			expect(JSON.parse(new Headers(init?.headers).get("x-ezpic-upload")!).requestId).toBe(
				f.checkpoint?.requestId,
			);
	});
	it("rechecks the current session instead of reusing the previous handoff on retry", async () => {
		const f = fixture(() => Response.json({ ...ready, handoff: "LOGIN_REQUIRED" }));
		const first = await prepareAndSubmit({ ...input, onCheckpoint: f.onCheckpoint }, f.options);
		expect(first).toEqual({ sourceAssetId: "original-asset", handoff: "LOGIN_REQUIRED" });
		const second = await prepareAndSubmit({ ...input, checkpoint: f.checkpoint }, f.options);
		expect(second.handoff).toBe("SESSION_READY");
		expect(f.uploadFile).toHaveBeenCalledOnce();
	});
	it("accounts for time already spent waiting on the server before polling again", async () => {
		const f = fixture();
		const now = vi.spyOn(Date, "now").mockReturnValue(1000);
		const wait = vi.fn();
		const pending = vi.fn(async () => {
			now.mockReturnValue(30900);
			return Response.json({ status: "PENDING", retryAfterMs: 500 });
		});
		try {
			await expect(
				prepareAndSubmit(
					{ ...input, onCheckpoint: f.onCheckpoint },
					{ ...f.options, completion: { fetcher: pending, wait } },
				),
			).rejects.toThrow("GUEST_UPLOAD_COMPLETION_TIMEOUT");
			expect(pending).toHaveBeenCalledOnce();
			expect(wait).not.toHaveBeenCalled();
			expect(f.checkpoint?.requestFingerprint).toBeUndefined();
			expect(f.checkpoint?.receipt?.assetId).toBe("original-asset");
		} finally {
			now.mockRestore();
		}
	});

	it("recovers a lost first READY reply with the original upload identity and no extra wait", async () => {
		const f = fixture();
		const requests = vi
			.fn<typeof fetch>()
			.mockRejectedValueOnce(new TypeError("response lost"))
			.mockResolvedValueOnce(Response.json(ready));
		const wait = vi.fn();
		const result = await prepareAndSubmit(
			{ ...input, onCheckpoint: f.onCheckpoint },
			{
				...f.options,
				completion: { fetcher: requests, maximumAttempts: 2, wait },
			},
		);
		expect(result.handoff).toBe(ready.handoff);
		expect(f.uploadFile).toHaveBeenCalledOnce();
		expect(requests).toHaveBeenCalledTimes(2);
		expect(wait).not.toHaveBeenCalled();
		const [first, retry] = requests.mock.calls;
		expect(JSON.parse(first![1]?.body as string).requestId).toBe(f.checkpoint?.requestId);
		expect(first![1]?.body).toBe(f.checkpoint?.requestFingerprint);
		expect(first![1]?.body).not.toMatch(
			/preparedFile|turnstileToken|journey|checkpoint|fileFingerprint/,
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
		const handoff = await prepareAndSubmit(
			{ ...input, onCheckpoint: f.onCheckpoint },
			{
				...f.options,
				completion: { fetcher: completion, maximumAttempts: 3, wait: vi.fn() },
			},
		);
		expect(handoff.handoff).toBe(ready.handoff);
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
			prepareAndSubmit(
				{ ...input, onCheckpoint: f.onCheckpoint },
				{
					...f.options,
					completion: { fetcher: completion, wait: vi.fn() },
				},
			),
		).rejects.toThrow();
		expect(completion).toHaveBeenCalledTimes(3);
		expect(f.checkpoint?.requestFingerprint).toBeTruthy();
		expect(f.checkpoint).not.toHaveProperty("handoff");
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
			prepareAndSubmit(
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
	it.each([
		[403, "GUEST_UPLOAD_COMPLETION_FAILED"],
		[409, "DRAFT_RETRY_REQUIRED"],
		[410, "GUEST_UPLOAD_SESSION_EXPIRED"],
		[429, "GUEST_UPLOAD_RATE_LIMITED"],
		[500, "GUEST_UPLOAD_COMPLETION_FAILED"],
	] as const)(
		"stops on an application error (%s) after a pending poll",
		async (status, expected) => {
			const f = fixture();
			const completion = vi
				.fn<typeof fetch>()
				.mockResolvedValueOnce(Response.json({ status: "PENDING", retryAfterMs: 500 }))
				.mockResolvedValueOnce(Response.json({ message: "unavailable" }, { status }));
			await expect(
				prepareAndSubmit(
					{ ...input, onCheckpoint: f.onCheckpoint },
					{
						...f.options,
						completion: { fetcher: completion, wait: vi.fn() },
					},
				),
			).rejects.toThrow(expected);
			expect(completion).toHaveBeenCalledTimes(2);
			expect(f.checkpoint).not.toHaveProperty("handoff");
		},
	);
	it.each(["GUEST_UPLOAD_PREVIOUS_PENDING", "GUEST_BROWSER_COOKIE_REQUIRED"])(
		"preserves the actionable server boundary %s",
		async (code) => {
			await expect(
				prepareGuestDraftUpload(input, {
					fetcher: vi.fn(async () => Response.json({ message: code }, { status: 409 })),
				}),
			).rejects.toThrow(code);
		},
	);
	it("keeps an unconfirmed consumed-completion response unknown without creating another upload", async () => {
		const f = fixture(() => new Response("unconfirmed", { status: 503 }));
		await expect(
			prepareAndSubmit({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow("GUEST_UPLOAD_COMPLETION_FAILED");
		f.fetcher.mockResolvedValue(new Response("unconfirmed", { status: 503 }));
		await expect(
			prepareAndSubmit({ ...input, checkpoint: f.checkpoint }, f.options),
		).rejects.toThrow("GUEST_UPLOAD_COMPLETION_FAILED");
		expect(
			f.fetcher.mock.calls.filter(([url]) => requestUrl(url).endsWith("/upload")),
		).toHaveLength(1);
		expect(f.uploadFile).toHaveBeenCalledOnce();
		expect(f.checkpoint).not.toHaveProperty("handoff");
	});
	it("continues the same asset/session after a pending timeout without uploading or allocating again", async () => {
		const f = fixture();
		await expect(
			prepareAndSubmit({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow("GUEST_UPLOAD_COMPLETION_TIMEOUT");
		expect(f.checkpoint?.receipt).toBeDefined();
		await expect(
			prepareAndSubmit(
				{
					...input,
					checkpoint: f.checkpoint,
					onCheckpoint: f.onCheckpoint,
					turnstileToken: "another-challenge",
				},
				f.options,
			),
		).resolves.toMatchObject({ handoff: ready.handoff });
		expect(
			f.fetcher.mock.calls.filter(([url]) => requestUrl(url).endsWith("/upload")),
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
			prepareAndSubmit({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow("GUEST_UPLOAD_COMPLETION_FAILED");
		const resume = vi.fn<typeof fetch>().mockResolvedValue(Response.json(ready));
		await prepareAndSubmit(
			{ ...input, checkpoint: f.checkpoint, onCheckpoint: f.onCheckpoint },
			{ ...f.options, completion: { ...f.options.completion, fetcher: resume } },
		);
		expect(f.uploadFile).toHaveBeenCalledTimes(1);
		expect(f.fetcher).toHaveBeenCalledTimes(2);
		expect(resume).toHaveBeenCalledOnce();
		expect(JSON.parse(resume.mock.calls[0]![1]?.body as string).requestId).toBe(
			f.checkpoint?.requestId,
		);
		expect(f.options.completion.wait).not.toHaveBeenCalled();
	});
	it("probes the original upload without resending file or challenge after a lost receipt", async () => {
		const f = fixture(() => Response.json(ready));
		f.fetcher.mockRejectedValueOnce(new TypeError("connection closed"));
		await prepareAndSubmit({ ...input, onCheckpoint: f.onCheckpoint }, f.options);
		const [first, second] = f.fetcher.mock.calls;
		expect(first![1]?.body).toBe(file);
		expect(second![1]?.body).toBeUndefined();
		const probe = new Headers(second![1]?.headers);
		expect(probe.get("x-ezpic-upload-status")).toBe("1");
		expect(probe.has("x-turnstile-token")).toBe(false);
		expect(probe.get("x-ezpic-upload")).toBe(new Headers(first![1]?.headers).get("x-ezpic-upload"));
		expect(f.fetcher).toHaveBeenCalledTimes(3);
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
			prepareAndSubmit({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow();
		const calls = f.fetcher.mock.calls.length;
		await expect(
			prepareAndSubmit({ ...input, ...patch, checkpoint: f.checkpoint } as never, f.options),
		).rejects.toThrow("GUEST_UPLOAD_RETRY_INPUT_CHANGED");
		expect(f.fetcher).toHaveBeenCalledTimes(calls);
		expect(f.uploadFile).toHaveBeenCalledTimes(1);
	});
	it("allows edited instructions after confirmed PENDING without uploading the file again", async () => {
		const f = fixture();
		await expect(
			prepareAndSubmit({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow("GUEST_UPLOAD_COMPLETION_TIMEOUT");
		expect(f.checkpoint?.requestFingerprint).toBeUndefined();
		await prepareAndSubmit(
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
			f.fetcher.mock.calls.filter(([url]) => requestUrl(url).endsWith("/upload")),
		).toHaveLength(1);
	});
	it("refuses an expired session without silently creating a new upload", async () => {
		const f = fixture();
		await expect(
			prepareAndSubmit({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow();
		const calls = f.fetcher.mock.calls.length;
		await expect(
			prepareAndSubmit(
				{ ...input, checkpoint: f.checkpoint },
				{ ...f.options, now: () => new Date("2036-01-01").getTime() },
			),
		).rejects.toThrow("GUEST_UPLOAD_SESSION_EXPIRED");
		expect(f.fetcher).toHaveBeenCalledTimes(calls);
	});
	it("keeps the paid template bound to account handoff even on a trial SKU", async () => {
		const f = fixture(() => Response.json(ready));
		await expect(
			prepareAndSubmit({ ...input, accountOnly: true, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow("GUEST_UPLOAD_COMPLETION_INVALID");
		await expect(
			prepareAndSubmit({ ...input, checkpoint: f.checkpoint }, f.options),
		).rejects.toThrow("GUEST_UPLOAD_RETRY_INPUT_CHANGED");
		expect(f.uploadFile).toHaveBeenCalledOnce();
	});
	it("starts with an empty prompt, then reuses the same file for a different model and prompt", async () => {
		const f = fixture(() => Response.json(ready));
		await prepareGuestDraftUpload({ ...input, onCheckpoint: f.onCheckpoint }, f.options);
		expect(f.checkpoint?.receipt).toBeDefined();
		expect(f.checkpoint?.requestFingerprint).toBeUndefined();
		await prepareAndSubmit(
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
			f.fetcher.mock.calls.filter(([url]) => requestUrl(url).endsWith("/upload")),
		).toHaveLength(1);
	});
	it("does not retry a file until explicit retry and an inactive lease for the same ID", async () => {
		const f = fixture(() => Response.json(ready));
		f.fetcher
			.mockRejectedValueOnce(new TypeError("connection lost"))
			.mockResolvedValueOnce(Response.json({ status: "RETRY" }));
		await expect(
			prepareGuestDraftUpload({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
		).rejects.toThrow("GUEST_UPLOAD_PREPARATION_FAILED");
		expect(f.fetcher).toHaveBeenCalledTimes(2);
		const requestId = f.checkpoint?.requestId;
		expect(requestId).toBeTruthy();
		expect(f.checkpoint?.receipt).toBeUndefined();
		f.fetcher.mockResolvedValueOnce(Response.json({ status: "RETRY" }));
		await prepareGuestDraftUpload(
			{ ...input, turnstileToken: "fresh", checkpoint: f.checkpoint, onCheckpoint: f.onCheckpoint },
			f.options,
		);
		expect(f.checkpoint?.requestId).toBe(requestId);
		expect(f.uploadFile).toHaveBeenCalledExactlyOnceWith(file);
		expect(f.fetcher.mock.calls.map(([, init]) => init?.body)).toEqual([
			file,
			undefined,
			undefined,
			file,
		]);
		for (const [, init] of f.fetcher.mock.calls)
			expect(JSON.parse(new Headers(init?.headers).get("x-ezpic-upload")!).requestId).toBe(
				requestId,
			);
		expect(f.checkpoint?.receipt?.assetId).toBe("original-asset");
	});
	it.each([
		[400, "GUEST_UPLOAD_INVALID_IMAGE", "GUEST_UPLOAD_INVALID_IMAGE"],
		[400, "GUEST_UPLOAD_INVALID", "GUEST_UPLOAD_PREPARATION_FAILED"],
		[403, "GUEST_UPLOAD_INVALID_IMAGE", "GUEST_UPLOAD_PREPARATION_FAILED"],
	] as const)(
		"treats only an explicit invalid reference as replaceable (%s, %s)",
		async (status, message, failure) => {
			const f = fixture();
			f.fetcher.mockResolvedValueOnce(Response.json({ message }, { status }));
			await expect(
				prepareGuestDraftUpload({ ...input, onCheckpoint: f.onCheckpoint }, f.options),
			).rejects.toThrow(failure);
			expect(f.fetcher).toHaveBeenCalledOnce();
			expect(f.checkpoint?.receipt).toBeUndefined();
		},
	);

	it("waits for an in-flight write without issuing a new upload", async () => {
		const f = fixture();
		f.fetcher.mockResolvedValueOnce(Response.json({ status: "PENDING", retryAfterMs: 500 }));
		const wait = vi.fn();
		const result = await prepareGuestDraftUpload(input, { ...f.options, preparation: { wait } });
		expect(result.receipt?.assetId).toBe("original-asset");
		expect(wait).toHaveBeenCalledExactlyOnceWith(500);
		expect(f.fetcher.mock.calls.map(([, init]) => init?.body)).toEqual([file, undefined]);
	});
	it.each([
		"GUEST_UPLOAD_CONTENT_REJECTED",
		"GUEST_UPLOAD_REVIEW_REQUIRED",
		"GUEST_UPLOAD_SAFETY_UNAVAILABLE",
	])("stops polling immediately on the terminal server outcome %s", async (code) => {
		const fetcher = vi.fn(async () => Response.json({ status: "FAILED", code }));
		const wait = vi.fn();
		const checkpoint = await prepareGuestDraftUpload(input, fixture().options);
		await expect(
			submitPreparedGuestDraft({ ...input, checkpoint }, { fetcher, wait }),
		).rejects.toThrow(code);
		expect(fetcher).toHaveBeenCalledOnce();
		expect(wait).not.toHaveBeenCalled();
	});
});
