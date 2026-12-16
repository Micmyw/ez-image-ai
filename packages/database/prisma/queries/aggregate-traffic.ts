import {
	recordAggregateTrafficWithQuery,
	type AggregateTrafficInput,
} from "../../shared/aggregate-traffic";
import { queryAnalyticsObservation } from "../client";

export function recordAggregateTraffic(event: AggregateTrafficInput) {
	return recordAggregateTrafficWithQuery(queryAnalyticsObservation, event);
}
