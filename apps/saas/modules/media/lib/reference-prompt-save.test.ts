import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createReferencePromptSave } from "./reference-prompt-save";

const input = {
	assetId: "asset-a",
	productKey: "image-nano-banana-2-lite" as const,
	prompt: "A watercolor portrait",
};
beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("reference prompt draft saving", () => {
	it("debounces editing and cancels the previous owner or image's pending capture", async () => {
		const save = vi.fn(async () => ({}));
		const cancel = createReferencePromptSave(input, save)();
		await vi.advanceTimersByTimeAsync(1_000);
		cancel?.();
		const cleanup = createReferencePromptSave(
			{ ...input, assetId: "asset-b", prompt: "new text" },
			save,
		)();
		await vi.advanceTimersByTimeAsync(2_000);
		expect(save).toHaveBeenCalledOnce();
		expect(save).toHaveBeenCalledWith(
			expect.objectContaining({ assetId: "asset-b", prompt: "new text" }),
			expect.any(AbortSignal),
		);
		cleanup?.();
	});
	it("does not save an unchanged draft again after returning to the editor", async () => {
		const save = vi.fn().mockResolvedValue({});
		const schedule = createReferencePromptSave(input, save);
		const cancel = schedule();
		await vi.advanceTimersByTimeAsync(2000);
		cancel?.();
		expect(schedule()).toBeUndefined();
		await vi.advanceTimersByTimeAsync(10000);
		expect(save).toHaveBeenCalledOnce();
	});
	it("keeps the same ID and the retry limit when interrupted during a write", async () => {
		const save = vi.fn().mockRejectedValue(new Error("disconnected"));
		const schedule = createReferencePromptSave(input, save);
		const cancel = schedule();
		await vi.advanceTimersByTimeAsync(2000);
		cancel?.();
		schedule();
		await vi.advanceTimersByTimeAsync(20000);
		expect(schedule()).toBeUndefined();
		expect(save).toHaveBeenCalledTimes(2);
		expect(save.mock.calls[0]![0]).toBe(save.mock.calls[1]![0]);
		expect(save.mock.calls[0]![1].aborted).toBe(true);
		expect(save.mock.calls[1]![1].aborted).toBe(false);
	});
	it("retries an unknown save only once with the same capture ID", async () => {
		const save = vi.fn(async () => {
			throw new Error("connection lost");
		});
		const cleanup = createReferencePromptSave(input, save)();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(save).toHaveBeenCalledTimes(2);
		expect(save.mock.calls[0]).toEqual(save.mock.calls[1]);
		cleanup?.();
	});
	it.each([400, 401, 403, 404, 409, 429])(
		"does not retry a rejected draft (%i)",
		async (status) => {
			const save = vi.fn().mockRejectedValue({ status });
			const cleanup = createReferencePromptSave(input, save)();
			await vi.advanceTimersByTimeAsync(20_000);
			expect(save).toHaveBeenCalledOnce();
			cleanup?.();
		},
	);
	it("aborts in-flight work and suppresses retries after leaving the draft", async () => {
		let reject!: (error: Error) => void;
		const save = vi.fn(
			(_input, _signal: AbortSignal) =>
				new Promise((_, fail) => {
					reject = fail;
				}),
		);
		const cleanup = createReferencePromptSave(input, save)();
		await vi.advanceTimersByTimeAsync(2_000);
		cleanup?.();
		reject(new Error("abort"));
		await vi.advanceTimersByTimeAsync(20_000);
		expect(save).toHaveBeenCalledOnce();
		expect(save.mock.calls[0][1].aborted).toBe(true);
	});
});
