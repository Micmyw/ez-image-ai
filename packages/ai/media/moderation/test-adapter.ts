import type {
	MediaSafetyAdapter,
	ModerateAssetInput,
	ModerateTextInput,
	ModerationDecision,
	ModerationSubmission,
	RetrieveModerationInput,
	SubmitVideoInput,
} from "./types";
export class TestMediaSafetyAdapter implements MediaSafetyAdapter {
	constructor(private readonly result: ModerationDecision["decision"] = "ALLOW") {}
	async moderateText(input: ModerateTextInput): Promise<ModerationDecision> {
		return this.decision(input.ruleVersion);
	}
	async moderateImage(input: ModerateAssetInput): Promise<ModerationDecision> {
		return this.decision(input.ruleVersion);
	}
	async submitVideo(input: SubmitVideoInput): Promise<ModerationSubmission> {
		return {
			moderationTaskId: `test:${input.assetUrl}`,
			status: "QUEUED",
			ruleVersion: input.ruleVersion,
			idempotency: {
				key: input.idempotencyKey,
				providerSupported: true,
				replayed: false,
			},
		};
	}
	async retrieveVideo(input: RetrieveModerationInput): Promise<ModerationDecision> {
		return this.decision(input.ruleVersion);
	}
	private decision(ruleVersion: string): ModerationDecision {
		return { decision: this.result, reasonCode: "TEST_DECISION", ruleVersion };
	}
}

export type SafetyAdapterSelection = {
	kind: "test";
	nodeEnv: "development" | "test" | "production";
	allowTestAdapter: true;
};
export function createMediaSafetyAdapter(selection: SafetyAdapterSelection): MediaSafetyAdapter {
	if (selection.kind !== "test") throw new Error("Unsupported media safety adapter");
	if (selection.nodeEnv === "production")
		throw new Error("The test safety adapter is forbidden in production");
	if (
		(selection.nodeEnv !== "test" && selection.nodeEnv !== "development") ||
		selection.allowTestAdapter !== true
	)
		throw new Error("The test safety adapter requires an explicitly enabled local environment");
	return new TestMediaSafetyAdapter();
}
