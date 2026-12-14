// Content-addressed on purpose. Only these demo files can be resolved by the public route.
export const CLIPS = ["art", "flora", "stage", "skate"] as const;
export type Clip = (typeof CLIPS)[number];
export const CLIP_ROOT = "/magi-2/clips/";
export const CLIP_FILES = {
	art: {
		web: "art-720-e2ec55d688afeb98.mp4",
		original: "art-1080-01f847c8f459fa2b.mp4",
	},
	flora: {
		web: "flora-720-153a4a017b3a482e.mp4",
		original: "flora-1080-7e823798bc17774a.mp4",
	},
	stage: {
		web: "stage-720-32037edcf6bf66c7.mp4",
		original: "stage-1080-07dde840e694e704.mp4",
	},
	skate: {
		web: "skate-720-74b919817b592339.mp4",
		original: "skate-1080-5c5be9adaa219335.mp4",
	},
} as const;

export function isClip(name: string): name is Clip {
	return CLIPS.some((clip) => clip === name);
}
