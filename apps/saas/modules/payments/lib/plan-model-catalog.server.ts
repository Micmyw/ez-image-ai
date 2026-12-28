import "server-only";
import { ACTIVE_VIDEO_MODELS } from "@repo/config/video-models";

import type { PlanVideoGroup } from "./plan-benefits";

// Only display names cross the server boundary. The editor owns availability and quotes.
export function planVideoCatalog(): PlanVideoGroup[] {
	const families = new Set<PlanVideoGroup["family"]>(["Seedance", "HappyWan", "Kling", "Veo"]);
	for (const entry of ACTIVE_VIDEO_MODELS) families.add(entry.family);
	return [...families].flatMap((family) => {
		const models = ACTIVE_VIDEO_MODELS.filter((entry) => entry.family === family).map(
			(entry) => entry.label,
		);
		return models.length ? [{ family, models }] : [];
	});
}
