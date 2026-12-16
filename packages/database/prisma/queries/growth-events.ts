import { recordGrowthEventWithQuery, type GrowthEventInput } from "../../shared/growth-events";
import { queryAnalyticsObservation } from "../client";

export function recordGrowthEvent(event: GrowthEventInput) {
	return recordGrowthEventWithQuery(queryAnalyticsObservation, event);
}
