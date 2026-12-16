/** Public literals used by the feedback UI before the consent-gated dispatcher loads. */
export const GENERATION_JOURNEY_OBSERVED = "generation_journey_observed_v1";
export const GENERATION_JOURNEY_CONFIRMED = "generation_journey_confirmed_v1";
export const JOURNEY_FEEDBACK_TOPICS = [
	"result",
	"waiting",
	"upload",
	"login",
	"price_credits",
	"other",
] as const;
