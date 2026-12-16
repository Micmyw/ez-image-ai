import type { ToolId } from "./catalog";

export const examples = {
	compress: {
		file: "kingfisher.jpg",
		before: "kingfisher.jpg",
		after: "kingfisher-small.jpg",
		alt: "A blue and orange kingfisher beside a misty river",
		left: "Original · 418 KB",
		right: "Result · 160 KB",
		width: 1440,
		height: 960,
	},
	blur: {
		file: "street.jpg",
		before: "street.jpg",
		after: "street-edited.webp",
		alt: "A street portrait with a local blur over the face",
		left: "Original",
		right: "Face blurred",
		width: 1024,
		height: 768,
	},
	heic: {
		file: "railway.heic",
		before: "railway-source.webp",
		after: "railway.jpg",
		alt: "A train crossing a bridge above the sea",
		left: "HEIC preview",
		right: "JPG",
		width: 960,
		height: 540,
	},
} as const satisfies Record<ToolId, object>;

export function examplePath(name: string) {
	return `/images/image-tools/${name}`;
}
