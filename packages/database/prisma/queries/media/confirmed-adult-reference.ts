import { z } from "zod";

// Presentation only, after the caller matches a terminal reject to the current input.
const adultOnly = z.object({
	evidence: z.object({
		models: z.tuple([z.literal("nsfw-filter-2")]),
		requestId: z.string().min(1),
		seeapi: z.object({
			taskId: z.string().min(1),
			flagged: z.literal(true),
			specialCare: z.tuple([]),
			nsfw: z
				.array(z.enum(["nudity", "sexual_activity", "sexual_suggestive"]))
				.min(1)
				.max(3),
		}),
	}),
});

export function isConfirmedAdultReference(raw: unknown, taskId: string | null) {
	if (!taskId) return false;
	const parsed = adultOnly.safeParse(raw);
	return (
		parsed.success &&
		parsed.data.evidence.requestId === taskId &&
		parsed.data.evidence.seeapi.taskId === taskId
	);
}
