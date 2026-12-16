import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({
	cursor: 0,
	refs: [] as Array<{ current: unknown }>,
	states: [] as unknown[],
	refCursor: 0,
	useState<T>(initial: T) {
		const index = this.cursor++;
		if (!(index in this.states)) this.states[index] = initial;
		return [
			this.states[index] as T,
			(value: T | ((previous: T) => T)) => {
				this.states[index] =
					typeof value === "function"
						? (value as (previous: T) => T)(this.states[index] as T)
						: value;
			},
		] as const;
	},
	useRef<T>(initial: T) {
		const index = this.refCursor++;
		this.refs[index] ??= { current: initial };
		return this.refs[index] as { current: T };
	},
}));
const mocks = vi.hoisted(() => ({
	prepareImageUpload: vi.fn(),
	uploadTemporaryReferenceFile: vi.fn(),
}));
vi.mock("react", () => ({
	useState: runtime.useState.bind(runtime),
	useRef: runtime.useRef.bind(runtime),
	useCallback: <T>(callback: T) => callback,
	useEffect: () => undefined,
}));
vi.mock("../lib/prepare-image-upload", () => ({ prepareImageUpload: mocks.prepareImageUpload }));
vi.mock("../lib/temporary-reference-upload", () => ({
	uploadTemporaryReferenceFile: mocks.uploadTemporaryReferenceFile,
}));

import { useMediaUpload } from "./use-media-upload";

function render() {
	runtime.cursor = 0;
	runtime.refCursor = 0;
	return useMediaUpload(10 * 1024 * 1024);
}
const receipt = { assetId: "asset", token: "receipt", expiresAt: "2035-01-01T00:00:00.000Z" };
const readPersistedSession = vi.fn(() => {
	throw new Error("No persisted session");
});
let createObjectUrl: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
	runtime.states = [];
	runtime.refs = [];
	vi.clearAllMocks();
	createObjectUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:normalized");
	vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
	vi.stubGlobal("localStorage", { getItem: readPersistedSession });
	mocks.uploadTemporaryReferenceFile.mockResolvedValue(receipt);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("normalized image upload entry", () => {
	it("exposes only the normalized file to the preview panel and never allocates a second preview", async () => {
		const source = new File(["HEIC bytes"], "photo.heic", { type: "image/heic" });
		const prepared = new File(["normalized PNG"], "photo.png", { type: "image/png" });
		let finish!: (file: File) => void;
		mocks.prepareImageUpload.mockReturnValue(
			new Promise<File>((resolve) => {
				finish = resolve;
			}),
		);
		void render().upload(source);
		expect(createObjectUrl).not.toHaveBeenCalled();
		expect(mocks.uploadTemporaryReferenceFile).not.toHaveBeenCalled();
		finish(prepared);
		await vi.waitFor(() => expect(render().item?.status).toBe("uploaded"));
		expect(createObjectUrl).not.toHaveBeenCalled();
		expect(mocks.uploadTemporaryReferenceFile).toHaveBeenCalledWith(
			prepared,
			expect.any(AbortSignal),
		);
		expect(render().item).toMatchObject({
			file: source,
			preparedFile: prepared,
			reference: receipt,
		});
	});
	it("does not create a preview or upload after removing a file during normalization", async () => {
		const source = new File(["HEIC bytes"], "photo.heic", { type: "image/heic" });
		let finish!: (file: File) => void;
		mocks.prepareImageUpload.mockReturnValue(
			new Promise<File>((resolve) => {
				finish = resolve;
			}),
		);
		void render().upload(source);
		render().remove();
		finish(new File(["normalized PNG"], "photo.png", { type: "image/png" }));
		await Promise.resolve();
		await Promise.resolve();
		expect(render().item).toBeNull();
		expect(createObjectUrl).not.toHaveBeenCalled();
		expect(mocks.uploadTemporaryReferenceFile).not.toHaveBeenCalled();
	});
	it("keeps preview and prepared bytes stable for an explicit retry", async () => {
		const source = new File(["EXIF bytes"], "photo.jpg", { type: "image/jpeg" });
		const prepared = new File(["normalized JPEG"], "photo.jpg", { type: "image/jpeg" });
		mocks.prepareImageUpload.mockResolvedValue(prepared);
		mocks.uploadTemporaryReferenceFile.mockRejectedValueOnce(new Error("UPLOAD_FAILED"));
		void render().upload(source);
		await vi.waitFor(() => expect(render().item?.status).toBe("error"));
		render().retry();
		await vi.waitFor(() => expect(render().item?.status).toBe("uploaded"));
		expect(mocks.prepareImageUpload).toHaveBeenCalledOnce();
		expect(createObjectUrl).not.toHaveBeenCalled();
		expect(mocks.uploadTemporaryReferenceFile.mock.calls.map(([file]) => file)).toEqual([
			prepared,
			prepared,
		]);
	});
	it("keeps only the latest file even when two selections have identical metadata", async () => {
		const first = new File(["A"], "same.png", { type: "image/png", lastModified: 0 });
		const second = new File(["B"], "same.png", { type: "image/png", lastModified: 0 });
		mocks.prepareImageUpload.mockImplementation(async (file) => file);
		let reply!: (value: typeof receipt) => void;
		mocks.uploadTemporaryReferenceFile.mockReturnValueOnce(
			new Promise((resolve) => {
				reply = resolve;
			}),
		);
		const stale = render().upload(first);
		await vi.waitFor(() => expect(mocks.uploadTemporaryReferenceFile).toHaveBeenCalledOnce());
		await render().upload(second);
		reply({ ...receipt, assetId: "stale" });
		await stale;
		expect(render().item?.file).toBe(second);
		expect(render().item?.reference).toEqual(receipt);
		expect(mocks.uploadTemporaryReferenceFile.mock.calls[0]?.[1].aborted).toBe(true);
		expect(readPersistedSession).not.toHaveBeenCalled();
	});
	it("keeps the same prepared bytes on pause and allows just one resume", async () => {
		const source = new File(["png"], "image.png", { type: "image/png" });
		mocks.prepareImageUpload.mockResolvedValue(source);
		let reply!: (value: typeof receipt) => void;
		mocks.uploadTemporaryReferenceFile.mockReturnValueOnce(
			new Promise((resolve) => {
				reply = resolve;
			}),
		);
		const first = render().upload(source);
		await vi.waitFor(() => expect(mocks.uploadTemporaryReferenceFile).toHaveBeenCalledOnce());
		render().pause();
		expect(render().item?.status).toBe("paused");
		const paused = render();
		paused.retry();
		paused.retry();
		reply({ ...receipt, assetId: "stale" });
		await first;
		await vi.waitFor(() => expect(render().item?.reference).toEqual(receipt));
		expect(mocks.uploadTemporaryReferenceFile).toHaveBeenCalledTimes(2);
		expect(mocks.prepareImageUpload).toHaveBeenCalledOnce();
	});
});
