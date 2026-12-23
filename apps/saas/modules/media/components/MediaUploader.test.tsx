import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { MediaUploadItem } from "../hooks/use-media-upload";

const dropzoneState = vi.hoisted(() => ({
	accept: undefined as Record<string, string[]> | undefined,
	maxSize: undefined as number | undefined,
	multiple: false,
	maxFiles: undefined as number | undefined,
	onDrop: vi.fn<(accepted: File[], rejected: unknown[]) => void>(),
	upload: vi.fn(),
	item: null as MediaUploadItem | null,
	remove: vi.fn(),
	discard: undefined as (() => void) | undefined,
}));

vi.mock("react", async (importOriginal) => ({
	...(await importOriginal<typeof import("react")>()),
	useImperativeHandle: (ref: { current: unknown } | undefined, create: () => unknown) => {
		if (ref) ref.current = create();
	},
}));
vi.mock("@repo/ui/components/button", () => ({
	Button: ({ children, onClick }: { children: string; onClick: () => void }) => {
		if (children === "remove") dropzoneState.discard = onClick;
		return null;
	},
}));
vi.mock("react-dropzone", () => ({
	useDropzone: (options: {
		accept?: Record<string, string[]>;
		maxSize?: number;
		multiple: boolean;
		maxFiles?: number;
		onDrop: (accepted: File[], rejected: unknown[]) => void;
	}) => {
		dropzoneState.accept = options.accept;
		dropzoneState.maxSize = options.maxSize;
		dropzoneState.multiple = options.multiple;
		dropzoneState.maxFiles = options.maxFiles;
		dropzoneState.onDrop.mockImplementation(options.onDrop);
		return {
			getInputProps: () => ({}),
			getRootProps: () => ({}),
			open: vi.fn(),
			isDragActive: false,
		};
	},
}));
vi.mock("next-intl", () => ({
	useTranslations: () => (key: string, values?: Record<string, number>) =>
		({
			active: "Drop images here",
			idle: "Drag images here, paste, or choose files",
			label: "Upload images",
			limit: `Images up to ${values?.megabytes} MB.`,
		})[key] ?? key,
}));
vi.mock("../hooks/use-media-upload", () => ({
	useMediaUpload: () => ({
		upload: dropzoneState.upload,
		item: dropzoneState.item,
		pause: vi.fn(),
		remove: dropzoneState.remove,
		retry: vi.fn(),
	}),
}));

import { filterEzPicImageFiles, MediaUploader, type PhotoPicker } from "./MediaUploader";

describe("EzImageAI media uploader", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		dropzoneState.item = null;
		dropzoneState.discard = undefined;
	});
	it("reports a single manual photo after validation and before upload, excluding samples and explicit examples", () => {
		const picker = { current: null as PhotoPicker | null };
		const file = new File(["photo"], "photo.jpg", { type: "image/jpeg" });
		const onPhotoSelected = vi.fn();
		const applyExample = vi.fn();
		renderToStaticMarkup(
			<MediaUploader pickerRef={picker} onPhotoSelected={onPhotoSelected} onChange={vi.fn()} />,
		);
		dropzoneState.onDrop([new File(["text"], "notes.txt", { type: "text/plain" })], []);
		picker.current?.selectFile?.(file);
		expect(picker.current?.open(applyExample)).toBe(true);
		dropzoneState.onDrop([file], []);
		expect(applyExample).toHaveBeenCalledOnce();
		expect(onPhotoSelected).not.toHaveBeenCalled();
		dropzoneState.upload.mockClear();
		dropzoneState.onDrop([file], []);
		expect(onPhotoSelected).toHaveBeenCalledOnce();
		expect(onPhotoSelected).toHaveBeenCalledBefore(dropzoneState.upload);
	});
	it("loads a sample through normal image validation without replacing a manual selection", () => {
		const picker = { current: null as PhotoPicker | null };
		const sample = new File(["sample"], "sample.webp", { type: "image/webp" });
		renderToStaticMarkup(
			<MediaUploader pickerRef={picker} slotLabel="Main photo" onChange={vi.fn()} />,
		);
		picker.current?.selectFile?.(new File(["wrong"], "wrong.txt", { type: "text/plain" }));
		expect(dropzoneState.upload).not.toHaveBeenCalled();
		picker.current?.selectFile?.(sample);
		expect(dropzoneState.upload).toHaveBeenCalledExactlyOnceWith(sample);
		picker.current?.selectFile?.(sample);
		expect(dropzoneState.upload).toHaveBeenCalledOnce();
	});
	it("discards a pending local file only on explicit removal and ignores sample replacement", () => {
		const picker = { current: null as PhotoPicker | null };
		const file = new File(["photo"], "photo.png", { type: "image/png" });
		const onDiscardLocalFile = vi.fn();
		dropzoneState.item = { file, status: "uploading", request: new AbortController().signal };
		renderToStaticMarkup(
			<MediaUploader
				pickerRef={picker}
				initialReferenceFile={file}
				slotLabel="Reference image"
				onDiscardLocalFile={onDiscardLocalFile}
				onChange={vi.fn()}
			/>,
		);
		picker.current?.selectFile?.(file);
		expect(dropzoneState.upload).not.toHaveBeenCalled();
		expect(onDiscardLocalFile).not.toHaveBeenCalled();
		dropzoneState.discard?.();
		expect(dropzoneState.remove).toHaveBeenCalledOnce();
		expect(onDiscardLocalFile).toHaveBeenCalledOnce();
	});
	it("sends only the second file to the reference picker and preserves it on a single-file replacement", () => {
		const first = new File(["photo"], "photo.jpg", { type: "image/jpeg" });
		const second = new File(["reference"], "light.png", { type: "image/png" });
		const onSecondFile = vi.fn();
		renderToStaticMarkup(
			<MediaUploader onChange={vi.fn()} slotLabel="Main photo" onSecondFile={onSecondFile} />,
		);
		expect(dropzoneState.multiple).toBe(true);
		expect(dropzoneState.maxFiles).toBe(2);
		dropzoneState.onDrop([first, second], []);
		expect(dropzoneState.upload).toHaveBeenCalledExactlyOnceWith(first);
		expect(onSecondFile).toHaveBeenCalledExactlyOnceWith(second);
		dropzoneState.onDrop([first], []);
		expect(dropzoneState.upload).toHaveBeenCalledTimes(2);
		expect(onSecondFile).toHaveBeenCalledOnce();
	});
	it("never reorders an invalid or excessive batch into the main slot", () => {
		const photo = new File(["photo"], "photo.jpg", { type: "image/jpeg" });
		const tooLarge = new File(["oversized"], "large.jpg", { type: "image/jpeg" });
		const onSecondFile = vi.fn();
		renderToStaticMarkup(
			<MediaUploader
				onChange={vi.fn()}
				slotLabel="Main photo"
				maximumImageBytes={6}
				onSecondFile={onSecondFile}
			/>,
		);
		dropzoneState.onDrop([photo], [{ file: tooLarge }]);
		dropzoneState.onDrop([tooLarge, photo], []);
		dropzoneState.onDrop([new File(["text"], "notes.txt", { type: "text/plain" }), photo], []);
		dropzoneState.onDrop([photo, photo], [{ file: photo }]);
		expect(dropzoneState.upload).not.toHaveBeenCalled();
		expect(onSecondFile).not.toHaveBeenCalled();
	});
	it.each(["Main photo", "Reference image"])("names both picker and input for %s", (slotLabel) => {
		const markup = renderToStaticMarkup(
			<MediaUploader onChange={vi.fn()} slotLabel={slotLabel} uploadLabel="Choose image" />,
		);
		expect(markup).toContain(`<input aria-label="${slotLabel}"`);
		expect(markup.match(new RegExp(`aria-label="${slotLabel}"`, "g"))).toHaveLength(2);
	});
	it("accepts and describes source images only", () => {
		const markup = renderToStaticMarkup(<MediaUploader onChange={() => undefined} />);

		expect(Object.keys(dropzoneState.accept ?? {})).toEqual([
			"image/jpeg",
			"image/png",
			"image/webp",
			"image/heic",
			"image/heif",
		]);
		expect(markup).toMatch(/upload images/i);
		expect(markup).not.toMatch(/video/i);
		expect(dropzoneState.multiple).toBe(false);
	});

	it("permits HEIC selection for the guarded decoder, including mobile files without a MIME", () => {
		const heic = new File(["fixture"], "camera.heic", { type: "image/heic" });
		const untyped = new File(["fixture"], "camera.heif");
		const svg = new File(["fixture"], "camera.svg", { type: "image/svg+xml" });
		expect(filterEzPicImageFiles([heic, untyped, svg])).toEqual([heic, untyped]);
	});

	it("filters pasted and dropped files to supported images within 20 MB", () => {
		const allowed = { name: "source.webp", size: 20 * 1024 * 1024, type: "image/webp" } as File;
		const tooLarge = {
			name: "large.png",
			size: 20 * 1024 * 1024 + 1,
			type: "image/png",
		} as File;
		const video = { name: "clip.mp4", size: 1024, type: "video/mp4" } as File;

		expect(filterEzPicImageFiles([allowed, tooLarge, video])).toEqual([allowed]);
	});

	it("uses the current plan's smaller image limit for selection and guidance", () => {
		const limit = 10 * 1024 * 1024;
		const allowed = { name: "source.webp", size: limit, type: "image/webp" } as File;
		const tooLarge = { name: "large.webp", size: limit + 1, type: "image/webp" } as File;

		const markup = renderToStaticMarkup(
			<MediaUploader onChange={() => undefined} maximumImageBytes={limit} />,
		);

		expect(dropzoneState.maxSize).toBe(limit);
		expect(markup).toContain("Images up to 10 MB.");
		expect(filterEzPicImageFiles([allowed, tooLarge], limit)).toEqual([allowed]);
	});
});
