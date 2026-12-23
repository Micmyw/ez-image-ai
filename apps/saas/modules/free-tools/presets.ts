// Keep the same per-file limits on the landing panel and in the editor.
export const targetPresets = {
	compress: [50, 100, 200],
	heic: [500, 1000, 2000],
} as const;

export function targetLabel(kb: number) {
	return kb % 1000 === 0 ? `${kb / 1000} MB` : `${kb} KB`;
}

// A form that says "under 100 KB" may reject a file of exactly 100,000 bytes.
export function targetBytes(kb: number, strict = false) {
	return kb * 1000 - (strict ? 1 : 0);
}

export function validTarget(kb: number) {
	return Number.isInteger(kb) && kb >= 1 && kb <= 25_000;
}

export const invalidTargetMessage = "Choose a whole number between 1 and 25,000 KB.";
export const invalidEdgeMessage =
	"Choose a whole pixel limit from 1 to 8,192 px or leave it blank.";

export function validEdge(value?: number | null) {
	return value == null || (Number.isInteger(value) && value >= 1 && value <= 8192);
}
