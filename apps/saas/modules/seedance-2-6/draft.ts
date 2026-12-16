import {
	serializeVideoDraft,
	videoConfirmationKey,
	videoDraftKey,
} from "../video-v1/draft-storage";
import type { Clip } from "./studio";

// Only the existing 2.5 editor reads this owner-bound draft. No quote, job or
// confirmation is created here. Even an unreadable confirmation is left alone.
export function saveSeedanceDraft(
	storage: Pick<Storage, "getItem" | "setItem">,
	owner: string,
	clip: Clip,
	prompt: string,
	replace: () => boolean,
) {
	const key = videoDraftKey(owner);
	const confirmation = videoConfirmationKey(owner);
	if (storage.getItem(confirmation) !== null) return "pending";
	const previous = storage.getItem(key);
	if (previous !== null && !replace()) return "cancelled";
	if (storage.getItem(confirmation) !== null || previous !== storage.getItem(key)) return "pending";
	storage.setItem(
		key,
		serializeVideoDraft(
			{
				productKey: "video-seedance-2-5",
				mode: "text-to-video",
				prompt,
				inputAssetId: null,
				duration: clip.seconds,
				resolution: "720p",
				aspectRatio: clip.aspectRatio,
				sound: true,
			},
			owner,
		),
	);
	return "saved";
}
