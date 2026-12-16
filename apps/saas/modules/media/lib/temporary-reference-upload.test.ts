import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { temporaryUploadTime, uploadTemporaryReferenceFile } from "./temporary-reference-upload";

const receipt = {
	assetId: crypto.randomUUID(),
	token: "signed",
	expiresAt: "2035-01-01T00:00:00.000Z",
};
const send = vi.fn<typeof fetch>();
const upload = (file: File, controller = new AbortController()) =>
	uploadTemporaryReferenceFile(file, controller.signal);
const image = () => new File(["normalized"], "edited.png", { type: "image/png" });
const digest = createHash("sha256").update("normalized").digest("hex");
const requests = () =>
	send.mock.calls.map(([, init]) => {
		const headers = new Headers(init?.headers);
		return {
			id: headers.get("x-upload-id"),
			body: init?.body,
			checksum: headers.get("x-upload-sha256"),
			probe: headers.get("x-ezpic-upload-status"),
		};
	});
beforeEach(() => {
	send.mockReset();
	vi.stubGlobal("fetch", send);
});
afterEach(() => vi.unstubAllGlobals());

describe("owner-bound temporary upload transport", () => {
	it("sends the file once and skips client hashing or status lookup in the normal path", async () => {
		const file = image();
		const hashInput = vi.spyOn(file, "arrayBuffer");
		send.mockResolvedValueOnce(Response.json(receipt));
		const result = await upload(file);
		expect(result).toEqual(receipt);
		expect(temporaryUploadTime(result)).toBeTypeOf("number");
		expect(temporaryUploadTime({ ...result })).toBeUndefined();
		expect(hashInput).not.toHaveBeenCalled();
		expect(requests()).toEqual([
			{ id: expect.stringMatching(/^[a-f\d-]{36}$/), body: file, checksum: null, probe: null },
		]);
	});
	it.each(["lost", "truncated"])(
		"checks the original receipt once on a %s reply without resending any bytes",
		async (mode) => {
			const file = image();
			if (mode === "lost") send.mockRejectedValueOnce(new TypeError("disconnected"));
			else send.mockResolvedValueOnce(new Response("{"));
			send.mockResolvedValueOnce(Response.json(receipt));
			const result = await upload(file);
			expect(result).toEqual(receipt);
			expect(temporaryUploadTime(result)).toBeUndefined();
			const sent = requests();
			expect(sent).toHaveLength(2);
			expect(sent[1]).toEqual({ id: sent[0]!.id, body: null, checksum: digest, probe: "1" });
		},
	);
	it("reuses the same nonce and verified digest only after explicit retry and a confirmed missing object", async () => {
		const file = image();
		send
			.mockRejectedValueOnce(new TypeError("lost"))
			.mockResolvedValueOnce(new Response(null, { status: 204 }));
		await expect(upload(file)).rejects.toThrow("lost");
		expect(send).toHaveBeenCalledTimes(2);
		send
			.mockResolvedValueOnce(new Response(null, { status: 204 }))
			.mockResolvedValueOnce(Response.json(receipt));
		expect(await upload(file)).toEqual(receipt);
		const sent = requests();
		expect(new Set(sent.map((x) => x.id)).size).toBe(1);
		expect(sent.map((x) => x.body)).toEqual([file, null, null, file]);
		expect(sent.map((x) => x.probe)).toEqual([null, "1", "1", null]);
		expect(sent.map((x) => x.checksum)).toEqual([null, digest, digest, digest]);
	});
	it("does not re-upload on an uncertain status or reuse a nonce for another file", async () => {
		const file = image();
		send
			.mockResolvedValueOnce(Response.json({ code: "PROVIDER_UNAVAILABLE" }, { status: 400 }))
			.mockRejectedValueOnce(new TypeError("lost"));
		await expect(upload(file)).rejects.toThrow("PROVIDER_UNAVAILABLE");
		await expect(upload(file)).rejects.toThrow("lost");
		send.mockResolvedValueOnce(Response.json(receipt));
		await upload(image());
		const sent = requests();
		expect(sent).toHaveLength(3);
		expect(sent[1]!.body).toBeNull();
		expect(sent[1]!.id).toBe(sent[0]!.id);
		expect(sent[2]!.id).not.toBe(sent[0]!.id);
	});
	it("cancels the current upload without starting a probe", async () => {
		const controller = new AbortController();
		send.mockImplementationOnce(async () => {
			controller.abort();
			throw new TypeError("aborted");
		});
		await expect(upload(image(), controller)).rejects.toThrow("aborted");
		expect(send).toHaveBeenCalledOnce();
	});
});
