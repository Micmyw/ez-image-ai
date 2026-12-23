export const photoStarters = [
	{
		label: "Enhance",
		prompt: "Balance light and color. Keep details natural.",
	},
	{
		label: "Soft light",
		prompt: "Add soft window light. Keep the subject and setting.",
	},
	{
		label: "Backdrop",
		prompt: "Keep the subject. Add a warm gray studio backdrop with soft shadows.",
	},
] as const;

export function supportsPhotoStarters(pathname: string, locale: string) {
	return locale === "en" && ["/", "/create", "/image-to-image"].includes(pathname);
}
