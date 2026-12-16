import { describe, expect, it, vi } from "vitest";

import { readBoundedBody, signRequest, verifyRequest } from "./auth";

const secret = "test-only-32-character-shared-secret";
const now = 1_800_000_000_000;
const body = JSON.stringify({
	taskId: "media-finalize-generation",
	payload: { jobId: "job-1", version: 0 },
});

describe("internal dispatch authentication", () => {
	it("binds the signature to body, method and path", async () => {
		const headers = await signRequest(secret, "POST", "/internal/dispatch", body, now);
		expect(await verifyRequest(secret, "POST", "/internal/dispatch", body, headers, now)).toBe(
			true,
		);
		expect(
			await verifyRequest(secret, "POST", "/internal/dispatch", body + " ", headers, now),
		).toBe(false);
		expect(await verifyRequest(secret, "POST", "/internal/execute", body, headers, now)).toBe(
			false,
		);
		expect(await verifyRequest(secret, "GET", "/internal/dispatch", body, headers, now)).toBe(
			false,
		);
	});

	it("rejects expired, future, malformed and weak-secret signatures", async () => {
		const headers = await signRequest(secret, "POST", "/internal/dispatch", body, now);
		expect(
			await verifyRequest(secret, "POST", "/internal/dispatch", body, headers, now + 61_000),
		).toBe(false);
		expect(
			await verifyRequest(secret, "POST", "/internal/dispatch", body, headers, now - 61_000),
		).toBe(false);
		headers.set("x-jobs-signature", "invalid");
		expect(await verifyRequest(secret, "POST", "/internal/dispatch", body, headers, now)).toBe(
			false,
		);
		await expect(signRequest("short", "POST", "/internal/dispatch", body, now)).rejects.toThrow();
	});

	it("reuses a resolved signing key within one secret and verifies rotation against the current secret", async () => {
		const imports = vi.spyOn(crypto.subtle, "importKey");
		try {
			const current = secret + "-current";
			const rotated = secret + "-rotated";
			const signed = await signRequest(current, "POST", "/internal/dispatch", body, now);
			expect(await verifyRequest(current, "POST", "/internal/dispatch", body, signed, now)).toBe(
				true,
			);
			expect(imports).toHaveBeenCalledOnce();
			expect(await verifyRequest(rotated, "POST", "/internal/dispatch", body, signed, now)).toBe(
				false,
			);
			expect(imports).toHaveBeenCalledTimes(2);
		} finally {
			imports.mockRestore();
		}
	});

	it("preserves signed bytes split across characters and rejects malformed UTF-8", async () => {
		const input = (parts: Uint8Array[]) =>
			new Request("https://jobs.example/internal/dispatch", {
				method: "POST",
				body: new ReadableStream({
					start(controller) {
						for (const part of parts) controller.enqueue(part);
						controller.close();
					},
				}),
				duplex: "half",
			} as RequestInit);
		const encoded = new TextEncoder().encode("\uFEFF图");
		expect(
			await readBoundedBody(input([encoded.slice(0, 4), encoded.slice(4)]), encoded.length),
		).toBe("\uFEFF图");
		await expect(readBoundedBody(input([encoded.slice(0, 4)]))).rejects.toThrow();
	});

	it("enforces the actual streamed byte limit without trusting Content-Length", async () => {
		const request = new Request("https://jobs.example/internal/dispatch", {
			method: "POST",
			body: "a".repeat(20),
			headers: { "content-length": "2" },
		});
		await expect(readBoundedBody(request, 10)).rejects.toThrow("BODY_TOO_LARGE");
		expect(
			await readBoundedBody(new Request("https://jobs.example", { method: "POST", body }), 1024),
		).toBe(body);
	});
});
