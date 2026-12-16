import { describe, expect, it, vi } from "vitest";

import { checkedMediaStream } from "./media-byte-reader";

describe("checked media reads", () => {
	it("verifies every chunk before forwarding it and finishes only at EOF", async () => {
		const check = vi.fn();
		const finish = vi.fn();
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(Uint8Array.of(1, 2));
				controller.enqueue(Uint8Array.of(3));
				controller.close();
			},
		});
		const reader = checkedMediaStream(source, check, finish).getReader();
		expect((await reader.read()).value).toEqual(Uint8Array.of(1, 2));
		expect(check).toHaveBeenCalledExactlyOnceWith(Uint8Array.of(1, 2), 2);
		expect((await reader.read()).value).toEqual(Uint8Array.of(3));
		expect(check).toHaveBeenLastCalledWith(Uint8Array.of(3), 3);
		expect(finish).not.toHaveBeenCalled();
		expect((await reader.read()).done).toBe(true);
		expect(finish).toHaveBeenCalledExactlyOnceWith(3);
		expect(source.locked).toBe(false);
	});

	it("aborts the source on a failed check without publishing a digest", async () => {
		const finish = vi.fn();
		const cancel = vi.fn().mockRejectedValue(new Error("cancel failed"));
		const source = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(Uint8Array.of(1));
			},
			cancel,
		});
		const failure = new Error("too large");
		const output = checkedMediaStream(
			source,
			() => {
				throw failure;
			},
			finish,
		);
		await expect(new Response(output).arrayBuffer()).rejects.toBe(failure);
		expect(cancel).toHaveBeenCalledExactlyOnceWith(failure);
		expect(finish).not.toHaveBeenCalled();
		expect(source.locked).toBe(false);
	});

	it("does not report success when a pending read is cancelled", async () => {
		const finish = vi.fn();
		const cancel = vi.fn();
		const source = new ReadableStream<Uint8Array>({ cancel });
		const reader = checkedMediaStream(source, vi.fn(), finish).getReader();
		const pending = reader.read();
		await Promise.resolve();
		await reader.cancel("closed");
		expect((await pending).done).toBe(true);
		expect(cancel).toHaveBeenCalledExactlyOnceWith("closed");
		expect(finish).not.toHaveBeenCalled();
		expect(source.locked).toBe(false);
	});

	it("propagates the final verification error and unlocks the source", async () => {
		const source = new Blob(["input"]).stream();
		const output = checkedMediaStream(source, vi.fn(), () => {
			throw new Error("digest mismatch");
		});
		await expect(new Response(output).arrayBuffer()).rejects.toThrow("digest mismatch");
		expect(source.locked).toBe(false);
	});
});
