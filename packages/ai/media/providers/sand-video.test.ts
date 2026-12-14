import {
	MAGI_VIDEO_KEY,
	getVideoModelOptions,
	type VideoModelInput,
} from "@repo/config/video-models";
import { describe, expect, it, vi } from "vitest";

import { KieVideoModelsAdapter, resolveKieVideoModelId } from "./kie-video-models";
import { SandVideoAdapter, buildSandVideoRequest } from "./sand-video";

const selection: VideoModelInput = {
	productKey: MAGI_VIDEO_KEY,
	mode: "text-to-video",
	prompt: "Waves break against the rocks.",
	duration: 5,
	resolution: "1080p",
	aspectRatio: "16:9",
	sound: true,
};
const id = "9223372036854775807";
const task = {
	id,
	createdAt: "2026-12-12T02:00:00.000Z",
	safetyIdentifier: null,
	status: "succeeded",
	error: null,
	output: {
		videoUrl: "https://output.example.test/video.mp4?signature=test",
		urlExpiresAt: "2026-12-12T03:02:00.000Z",
		duration: 5,
		aspectRatio: "16:9",
		resolution: "1080p",
		width: 1920,
		height: 1080,
		mediaDuration: 5.04,
		seed: 123,
	},
};
function fixture(status: number, data: unknown) {
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockImplementation(async () => Response.json(data, { status }));
	const config = {
		fetch,
		apiKey: "test-secret",
		outputAllowedHosts: ["output.example.test"],
		now: () => new Date("2026-12-12T02:02:00.000Z"),
	};
	return { fetch, adapter: new SandVideoAdapter(config) };
}
const request = buildSandVideoRequest(selection);
describe("Sand AI native v2", () => {
	it("only serializes supported native parts and directional audio settings", async () => {
		for (const mode of ["image-to-video", "text-to-video"] as const) {
			const options = getVideoModelOptions(MAGI_VIDEO_KEY, mode);
			expect(options).toHaveLength(27 * 6 * 2);
			for (const option of options) {
				const image = mode === "image-to-video";
				const url = "https://asset.example.test/sealed?signature=abc";
				const body = buildSandVideoRequest(
					{ ...selection, mode, ...option, ...(image ? { inputAssetId: "private" } : {}) },
					image ? url : undefined,
				);
				expect(body).toEqual({
					model: "magi-2",
					parts: [
						{ type: "text", text: selection.prompt },
						...(image ? [{ type: "reference_image", image: { url } }] : []),
					],
					duration: option.duration,
					resolution: "1080p",
					aspectRatio: option.aspectRatio,
					generateAudio: option.sound,
					enhancePrompt: false,
				});
			}
		}
		const { fetch, adapter } = fixture(202, { id });
		expect(await adapter.submit(request)).toEqual({ status: "ACCEPTED", providerTaskId: id });
		expect(fetch).toHaveBeenCalledWith(
			"https://api.sand.ai/v2/generations",
			expect.objectContaining({
				method: "POST",
				redirect: "manual",
				body: JSON.stringify(request),
				headers: { "Content-Type": "application/json", Authorization: "Bearer test-secret" },
			}),
		);
	});
	it("does not map the new product onto Kie", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>();
		expect(() => resolveKieVideoModelId(MAGI_VIDEO_KEY, selection.mode)).toThrow();
		await expect(
			new KieVideoModelsAdapter({ apiKey: "test", fetch }).retrieve(id, MAGI_VIDEO_KEY),
		).rejects.toThrow();
		expect(fetch).not.toHaveBeenCalled();
	});
	it("rejects invalid image roles, capabilities and unsafe references before sending", () => {
		for (const value of [
			{ duration: 3 },
			{ duration: 31 },
			{ resolution: "720p" },
			{ aspectRatio: "adaptive" },
			{ productKey: "video-seedance-2-5" },
			{ prompt: " " },
			{ inputAssetId: "unbound" },
		])
			expect(() => buildSandVideoRequest({ ...selection, ...value })).toThrow();
		for (const url of [
			undefined,
			"http://img.example.test/file",
			"https://user:pw@img.example.test/file",
			"https://img.example.test/file#part",
		])
			expect(() =>
				buildSandVideoRequest(
					{ ...selection, mode: "image-to-video", inputAssetId: "sealed" },
					url,
				),
			).toThrow();
	});
	it.each([
		[202, { id: "001" }],
		[202, { id: "9223372036854775808" }],
		[202, { id: 123 }],
		[200, { id }],
		[500, { code: "internal_error", message: "unknown" }],
		[400, { code: "invalid_parameter", message: "x", details: { generation_id: "bad" } }],
		[400, { code: "invalid_parameter", message: "x", id }],
		[429, { code: "unknown", message: "x" }],
		[403, {}],
		[400, { code: "invalid_api_key", message: "x" }],
	] as const)("preserves unknown acceptance for %i and %o", async (status, data) => {
		const { fetch, adapter } = fixture(status, data);
		expect(await adapter.submit(request)).toEqual({
			status: "UNCERTAIN",
			reasonCode: "VIDEO_PROVIDER_SUBMISSION_UNCERTAIN",
		});
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	it("does not repeat or expose a paid POST on timeout", async () => {
		const { fetch, adapter } = fixture(202, { id });
		fetch.mockRejectedValueOnce(new Error("timeout containing secret"));
		expect(await adapter.submit(request)).toEqual({
			status: "UNCERTAIN",
			reasonCode: "VIDEO_PROVIDER_SUBMISSION_UNCERTAIN",
		});
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	it("binds a related generation even with an explicit error, otherwise accepts a proven rejection", async () => {
		const error = { code: "content_policy_violation", message: "private details" };
		expect(
			await fixture(400, { ...error, details: { generation_id: id } }).adapter.submit(request),
		).toEqual({ status: "ACCEPTED", providerTaskId: id });
		expect(await fixture(400, error).adapter.submit(request)).toEqual({
			status: "DEFINITELY_REJECTED",
			reasonCode: "VIDEO_PROVIDER_REJECTED_400",
		});
	});
	it("uses only the authenticated read of the same task and reports unknown billing", async () => {
		const { fetch, adapter } = fixture(200, task);
		expect(await adapter.retrieve(id, selection)).toEqual({
			status: "SUCCEEDED",
			outputUrl: task.output.videoUrl,
			outputUrlExpiresAt: task.output.urlExpiresAt,
			providerCostMicros: null,
			providerCreditsConsumed: null,
			providerCompletedAt: null,
		});
		expect(fetch).toHaveBeenCalledExactlyOnceWith(
			`https://api.sand.ai/v2/generations/${id}`,
			expect.objectContaining({ method: "GET", redirect: "manual" }),
		);
	});
	it.each(["queued", "processing", "failed", "canceled"])(
		"reads %s without re-submission",
		async (status) => {
			const { fetch, adapter } = fixture(200, {
				...task,
				status,
				output: null,
				error: status === "failed" ? { code: "failed", message: "private details" } : null,
			});
			expect((await adapter.retrieve(id, selection)).status).toBe(
				["queued", "processing"].includes(status) ? "PENDING" : "FAILED",
			);
			expect(fetch).toHaveBeenCalledOnce();
		},
	);
	it("keeps unavailable, wrong-order and untrusted results out of delivery", async () => {
		for (const data of [
			{ ...task, id: "8" },
			{ ...task, output: null },
			{ ...task, status: "failed" },
			...[
				{ videoUrl: null },
				{ videoUrl: "https://output.example.test.evil.test/file" },
				{ urlExpiresAt: task.createdAt },
				{ duration: 6 },
				{ resolution: "720p" },
				{ aspectRatio: "9:16" },
			].map((patch) => ({ ...task, output: { ...task.output, ...patch } })),
		])
			await expect(fixture(200, data).adapter.retrieve(id, selection)).rejects.toThrow();
		await expect(
			fixture(404, { code: "generation_not_found" }).adapter.retrieve(id, selection),
		).rejects.toThrow();
	});
});
