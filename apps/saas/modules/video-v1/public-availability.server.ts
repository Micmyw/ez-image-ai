import "server-only";
import { videoGenerationKeys } from "@repo/config/video-models";
import { getSnapshotReader } from "@repo/database/client";
import { readDisabledVideoKeys } from "@repo/database/video-retail-eligibility";

// Only the public availability bit crosses the component boundary. If the read fails,
// the sample gallery and estimates remain available for preview.
export async function applyPublicVideoSwitches<T extends Record<string, { ready: boolean }>>(
	plans: T,
) {
	const products = Object.keys(plans).filter((key) => plans[key]?.ready);
	if (!products.length) return plans;
	const keys = videoGenerationKeys(products, true);
	let stopped: ReadonlySet<string>;
	try {
		stopped = await readDisabledVideoKeys(keys, getSnapshotReader());
	} catch {
		stopped = new Set(keys);
	}
	const result = { ...plans };
	for (const key of products as Array<keyof T & string>) {
		if (videoGenerationKeys([key], true).some((name) => stopped.has(name)))
			result[key] = { ...plans[key]!, ready: false };
	}
	return result;
}
