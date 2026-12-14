import { MAGI_MODEL_CONTRACT_VERSION, MAGI_VIDEO_KEY } from "./video-models";

export const SAND_MAGI_MODEL = "magi-2";

/** Bind only this frozen ordinary order to the native v2 adapter. Never infer routing from a URL. */
export function isSandVideoOrder(snapshot: {
	productKey?: unknown;
	modelContractVersion?: unknown;
	videoEffectTemplate?: unknown;
	requestKind?: unknown;
}) {
	const magi = snapshot.productKey === MAGI_VIDEO_KEY;
	if (
		magi !== (snapshot.modelContractVersion === MAGI_MODEL_CONTRACT_VERSION) ||
		(magi && (snapshot.videoEffectTemplate !== undefined || snapshot.requestKind !== undefined))
	)
		throw new Error("VIDEO_MODEL_CONTRACT_UNAVAILABLE");
	return magi;
}
