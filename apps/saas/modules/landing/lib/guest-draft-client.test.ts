import { createHash } from "node:crypto";

import { GUEST_TRIAL_ALLOWANCE_HEADER } from "@repo/config/guest-trial";
import { describe, expect, it, vi } from "vitest";

import {
	prepareGuestDraftUpload,
	submitPreparedGuestDraft,
	getGuestCapability,
	submitGuestDraftHandoff,
} from "./guest-draft-client";

describe("same-origin landing guest client", () => {
	it.each([
		["LOGIN_REQUIRED", "/login?redirectTo=%2Fdraft%2Fcontinue"],
		["ACCOUNT_READY", "/draft/continue"],
	] as const)("navigates to a fixed account destination for %s", (state, url) => {
		const assign = vi.fn();
		vi.stubGlobal("window", { location: { assign } });
		try {
			submitGuestDraftHandoff(state);
			expect(assign).toHaveBeenCalledExactlyOnceWith(url);
		} finally {
			vi.unstubAllGlobals();
		}
	});
	const capability = {
		version: "v1",
		enabled: true,
		reason: null,
		disabledProducts: ["image-minimax-h3"],
	};
	it("loads only current availability in one same-origin request", async () => {
		const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(capability));
		await expect(getGuestCapability(fetcher, true)).resolves.toEqual(capability);
		expect(fetcher).toHaveBeenCalledExactlyOnceWith(
			"/api/media/guest-capability",
			expect.objectContaining({
				method: "GET",
				credentials: "same-origin",
				headers: { Accept: "application/json", [GUEST_TRIAL_ALLOWANCE_HEADER]: "1" },
			}),
		);
	});
	it.each([
		[true, "TRIAL_AVAILABLE", "45", true],
		[true, "TRIAL_AVAILABLE", "3601", false],
		[true, "TRIAL_AVAILABLE", "1e3", false],
		[false, "TRIAL_AVAILABLE", "45", false],
		[true, "TRIAL_USED", "45", false],
		[true, "REGION_EXCLUDED", "45", false],
	] as const)(
		"limits only eligible new trial transfers (%s %s %s)",
		async (trial, reason, delay, limited) => {
			const before = Date.now();
			const result = await getGuestCapability(
				async () =>
					Response.json(
						{ ...capability, reason },
						{ headers: { "x-ezpic-upload-retry-after": delay } },
					),
				trial,
			);
			if (limited) expect(result.uploadRetryAt).toBeGreaterThanOrEqual(before + 45_000);
			else expect(result.uploadRetryAt).toBeUndefined();
		},
	);

	it.each([
		{ products: [{ modelId: "private" }] },
		{ enabled: 1 },
		{ version: "" },
		{ disabledProducts: ["unknown"] },
		{ disabledProducts: ["image-minimax-h3", "image-minimax-h3"] },
		{ disabledProducts: null },
		{ reason: {} },
	])("rejects a forged or stale contract without retrying %s", async (patch) => {
		const fetcher = vi
			.fn<typeof fetch>()
			.mockResolvedValueOnce(Response.json({ ...capability, ...patch }));
		await expect(getGuestCapability(fetcher)).rejects.toThrow("GUEST_CAPABILITY_INVALID");
		expect(fetcher).toHaveBeenCalledOnce();
	});

	const upload = {
		capabilityVersion: "capability-v1",
		productKey: "image-gpt-image-2" as const,
		file: new File(["private"], "input.png", { type: "image/png" }),
		turnstileToken: "local-token",
	};
	it("skips a full read for a local preview but hashes the whole file before any upload", async () => {
		const { prepareGuestPhoto } = await import("./guest-upload-client");
		const bytes = new Uint8Array(100_000);
		bytes.set(Buffer.from("RIFF0000WEBPVP8X"));
		const file = new File([bytes], "photo.webp", { type: "image/webp" });
		const read = vi.spyOn(file, "arrayBuffer");
		const preview = await prepareGuestPhoto(file, undefined, { checksum: false });
		expect(preview).toBe(file);
		expect(read).not.toHaveBeenCalled();
		const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
			Response.json({
				status: "SEALED",
				assetId: "asset-1",
				expiresAt: "2035-09-01T00:00:00.000Z",
			}),
		);
		const checkpoint = await prepareGuestDraftUpload({ ...upload, file: preview }, { fetcher });
		expect(read).toHaveBeenCalledOnce();
		expect(checkpoint.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
		const headers = new Headers(fetcher.mock.calls[0]![1]?.headers);
		expect(JSON.parse(headers.get("x-ezpic-upload")!).sha256).toBe(checkpoint.sha256);
	});

	it("streams a private file in one same-origin request without a client-selected destination", async () => {
		const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
			Response.json({
				status: "SEALED",
				assetId: "asset-1",
				expiresAt: "2035-09-01T00:00:00.000Z",
			}),
		);
		const checkpoint = await prepareGuestDraftUpload(upload, { fetcher });
		expect(fetcher).toHaveBeenCalledExactlyOnceWith(
			"/api/media/guest-drafts/upload",
			expect.objectContaining({
				credentials: "same-origin",
				method: "POST",
				redirect: "error",
				body: upload.file,
			}),
		);
		const headers = new Headers(fetcher.mock.calls[0]![1]?.headers);
		expect(headers.get("x-turnstile-token")).toBe(upload.turnstileToken);
		expect(headers.get("content-type")).toBe(upload.file.type);
		expect(JSON.parse(headers.get("x-ezpic-upload")!)).toEqual({
			productKey: upload.productKey,
			bytes: upload.file.size,
			sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
			requestId: checkpoint.requestId,
			capabilityVersion: upload.capabilityVersion,
			contentType: upload.file.type,
		});
	});

	it.each([
		[429, "GUEST_UPLOAD_RATE_LIMITED", 1],
		[403, "GUEST_UPLOAD_PREPARATION_FAILED", 1],
		[503, "GUEST_UPLOAD_PREPARATION_FAILED", 2],
	] as const)(
		"distinguishes upload rate limiting from HTTP %s failures",
		async (status, message, requests) => {
			const fetcher = vi.fn<typeof fetch>(async () => new Response("", { status }));
			await expect(prepareGuestDraftUpload(upload, { fetcher })).rejects.toThrow(message);
			expect(fetcher).toHaveBeenCalledTimes(requests);
			if (requests > 1) expect(fetcher.mock.calls[1]?.[1]?.body).toBeUndefined();
		},
	);
	const checkpoint = {
		capabilityVersion: upload.capabilityVersion,
		intentProductKey: upload.productKey,
		requestId: crypto.randomUUID(),
		sha256: "a".repeat(64),
		preparedFile: upload.file,
		receipt: { assetId: "asset", expiresAt: "2035-09-01T00:00:00Z" },
	};
	it("requires a sealed upload and matching current policy before submitting", async () => {
		const fetcher = vi.fn<typeof fetch>();
		const draft = {
			...upload,
			checkpoint,
			skuKey: "gpt-image-2-1k" as const,
			prompt: "Sky",
			aspectRatio: "auto" as const,
		};
		await expect(
			submitPreparedGuestDraft(
				{ ...draft, checkpoint: { ...checkpoint, receipt: undefined } },
				{ fetcher },
			),
		).rejects.toThrow("GUEST_UPLOAD_SESSION_EXPIRED");
		await expect(
			submitPreparedGuestDraft({ ...draft, capabilityVersion: "changed" }, { fetcher }),
		).rejects.toThrow("GUEST_UPLOAD_RETRY_INPUT_CHANGED");
		expect(fetcher).not.toHaveBeenCalled();
	});
	it("keeps the server-authorized GPT Image 2 1K selection in the handoff", async () => {
		const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
			Response.json({
				status: "READY",
				handoff: "SESSION_READY",
			}),
		);

		const result = await submitPreparedGuestDraft(
			{
				checkpoint,
				capabilityVersion: "capability-v1",
				productKey: "image-gpt-image-2",
				skuKey: "gpt-image-2-1k",
				prompt: "Preserve the product details",
				aspectRatio: "16:9",
				background: "transparent",
			},
			{ fetcher: fetcher as typeof fetch },
		);

		expect(result.handoff).toBe("SESSION_READY");
		const requestBody = fetcher.mock.calls[0]?.[1]?.body;
		expect(typeof requestBody).toBe("string");
		expect(JSON.parse(requestBody as string)).toMatchObject({
			skuKey: "gpt-image-2-1k",
			background: "transparent",
		});
	});
	it.each([
		["minimax-h3-1k", "SESSION_READY", true],
		["minimax-h3-2k", "LOGIN_REQUIRED", true],
		["minimax-h3-4k", "LOGIN_REQUIRED", true],
		["minimax-h3-2k", "SESSION_READY", false],
	] as const)(
		"keeps the exact H3 SKU handoff boundary for %s / %s",
		async (skuKey, handoff, accepted) => {
			const result = submitPreparedGuestDraft(
				{
					checkpoint,
					aspectRatio: "auto",
					capabilityVersion: upload.capabilityVersion,
					productKey: "image-minimax-h3",
					skuKey,
					prompt: "Preserve details",
				},
				{
					fetcher: vi.fn(async () =>
						Response.json({
							status: "READY",
							handoff,
						}),
					),
				},
			);
			if (accepted) await expect(result).resolves.toMatchObject({ handoff });
			else await expect(result).rejects.toThrow("GUEST_UPLOAD_COMPLETION_INVALID");
		},
	);
});
