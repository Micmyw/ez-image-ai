export const IMAGE_UPLOAD_ACCEPT = {
	"image/jpeg": [".jpg", ".jpeg"],
	"image/png": [".png"],
	"image/webp": [".webp"],
	"image/heic": [".heic"],
	"image/heif": [".heif"],
};

export const IMAGE_FILE_ACCEPT = Object.entries(IMAGE_UPLOAD_ACCEPT)
	.flatMap(([mime, extensions]) => [mime, ...extensions])
	.join(",");

export function isHeic(file: File): boolean {
	return /^(image\/hei[cf])$/i.test(file.type) || (!file.type && /\.hei[cf]$/i.test(file.name));
}

/** Selection support is conditional: HEIC still has to pass the native decoder. */
export function isSupportedImageUploadSource(file: File): boolean {
	return Object.hasOwn(IMAGE_UPLOAD_ACCEPT, file.type) || isHeic(file);
}

export function imageSelectionError(file: File, maximumBytes: number) {
	if (file.size <= 0) return "SOURCE_IMAGE_EMPTY";
	if (!isSupportedImageUploadSource(file)) return "SOURCE_IMAGE_TYPE_UNSUPPORTED";
	if (file.size > maximumBytes) return "SOURCE_IMAGE_TOO_LARGE";
}
