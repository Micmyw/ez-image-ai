import {
	recordGrowthObservationsWithQuery,
	type GrowthObservationBatch,
} from "../../shared/growth-events";
import { queryAnalyticsObservation } from "../client";

// Keep editor impressions independent from admin reporting and media orchestration.
export { recordAggregateTraffic } from "./aggregate-traffic";
export { recordGrowthEvent } from "./growth-events";
export { setPvuvAnalyticsConsent } from "./users";

export function recordGrowthObservations(batch: GrowthObservationBatch) {
	return recordGrowthObservationsWithQuery(queryAnalyticsObservation, batch);
}
