import { db } from "@repo/database/client";
import { consumeMediaRateLimit } from "@repo/database/media-rate-limit";
import { getLogContext } from "@repo/logs";

import { createFlowTiming } from "./flow-timing";

export async function enforceMediaRateLimit(
	userId: string,
	action: string,
	database: Parameters<typeof consumeMediaRateLimit>[2] = db,
): Promise<void> {
	await createFlowTiming({ requestId: getLogContext().requestId }).measure(
		"admission.rateLimit",
		() => consumeMediaRateLimit(userId, action, database),
	);
}
