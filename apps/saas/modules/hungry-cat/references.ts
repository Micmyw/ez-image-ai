import type { CatReference } from "@repo/utils/lib/pvuv";

function instagram<T extends Extract<CatReference, `ig_${string}`>>(
	key: T,
	label: string,
	creator: string,
	id: string,
) {
	const href = "https://www.instagram.com/reel/" + id + "/";
	return { key, label, creator, href, platform: "Instagram", player: href + "embed/" } as const;
}

function tiktok<T extends Extract<CatReference, `tk_${string}`>>(
	key: T,
	label: string,
	creator: string,
	id: string,
) {
	return {
		key,
		label,
		creator,
		platform: "TikTok",
		player: "https://www.tiktok.com/player/v1/" + id + "?autoplay=0&rel=0",
		href: "https://www.tiktok.com/@" + creator + "/video/" + id,
	} as const;
}

// Original posts are played in their platform frames. Neither the video nor
// its thumbnail is copied into our sample bucket or sent to the model.
export const references = [
	instagram("ig_siamese", "Siamese cat", "almushlily", "DhNiZkwh5Jv"),
	instagram("ig_calico", "Calico cat", "pisukhd", "DhTreyYtm_a"),
	instagram("ig_ginger", "Orange cat", "life_of_mrpurr", "DhUseqJRUfv"),
	tiktok("tk_black", "Black cat", "merkurianin", "7722848069514988807"),
	tiktok("tk_skit", "Human cat skit", "ariaaisdelux", "7722751871013621023"),
	tiktok("tk_original", "Dogs vs. cats skit", "ariaaisdelux", "7524817588103220511"),
] as const;
export type OriginalPost = (typeof references)[number];
