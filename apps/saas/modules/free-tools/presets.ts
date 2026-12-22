// Keep the same per-file limits on the landing panel and in the editor.
export const targetPresets = {
	compress: [50, 100, 200],
	heic: [500, 1000, 2000],
} as const;

export function targetLabel(kb: number) {
	return kb % 1000 === 0 ? `${kb / 1000} MB` : `${kb} KB`;
}
