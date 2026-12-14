/** Internal provider outcomes. Signed URLs stay in the private transfer envelope. */
export type VideoProviderSubmission =
	| { status: "ACCEPTED"; providerTaskId: string }
	| { status: "UNCERTAIN" | "DEFINITELY_REJECTED"; reasonCode: string };
export type VideoProviderResult =
	| { status: "PENDING" }
	| {
			status: "SUCCEEDED";
			outputUrl: string;
			outputUrlExpiresAt?: string;
			providerCostMicros: null;
			providerCreditsConsumed: number | null;
			providerCompletedAt: string | null;
	  }
	| {
			status: "FAILED";
			reasonCode: string;
			providerCostMicros: null;
			providerCreditsConsumed: number | null;
	  };
