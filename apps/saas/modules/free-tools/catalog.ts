// The English-only navigation, home shelf and related links share these destinations.
// Keep the processing modules out of this import graph.
export const freeImageTools = [
	{
		id: "compress",
		href: "/compress-image",
		englishLabel: "Compress Image",
		englishDescription: "Reduce the file size of JPG, PNG and WebP images.",
		icon: "compress",
	},
	{
		id: "blur",
		href: "/blur-image",
		englishLabel: "Blur Image",
		englishDescription: "Blur or pixelate faces, text or a whole photo.",
		icon: "blur",
	},
	{
		id: "heic",
		href: "/heic-to-jpg",
		englishLabel: "HEIC to JPG",
		englishDescription: "Turn iPhone photos into shareable JPGs.",
		icon: "convert",
	},
] as const;

export type ToolId = (typeof freeImageTools)[number]["id"];

export function freeTool(id: ToolId) {
	return freeImageTools.find((tool) => tool.id === id)!;
}

export const freeToolGroup = {
	id: "free",
	englishLabel: "Free Tools",
	links: freeImageTools,
} as const;

export function toolCover(id: string) {
	return `/images/image-tools/${id}.webp`;
}
