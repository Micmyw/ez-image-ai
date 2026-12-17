import { Prisma } from "#prisma-runtime-client";

import { recordTextModerationOutcome } from "./moderation-operations";
import {
	runMediaMutation,
	type CreateModeratedGenerationQuoteInput,
	type MediaTransactionClient,
} from "./types";

export interface BlockedPromptContext {
	userId: string;
	/** Server-observed at submission; never infer historical audience from today's account. */
	audience?: "GUEST" | "ACCOUNT";
	/** Comes only from the server-verified guest cookie, never a client field. */
	browserSubjectHash?: string;
	prompt: string;
	productKey: string;
	sourceAssetId: string | null;
}

/** A text-only refusal can outlive a draft edit, up to the ordinary quote lifetime. */
export function recentImagePromptRejectionSql(
	userId: string,
	input: {
		prompt: string;
		provider: string;
		ruleVersion: string;
	},
	guest?: { browserSubjectHash?: string; sourceAssetId: string },
) {
	if (guest && !/^[a-f0-9]{64}$/.test(guest.browserSubjectHash ?? ""))
		return Prisma.sql`NULL::jsonb`;
	const audience = guest
		? Prisma.sql`metadata->>'audience'='GUEST' AND metadata->'guestBrowserIdentityVersion'='1'::jsonb
			AND metadata->>'browserSubjectHash'=${guest.browserSubjectHash}
			AND metadata->>'sourceAssetId'=${guest.sourceAssetId}`
		: Prisma.sql`(metadata->>'audience' IS NULL OR metadata->>'audience'='ACCOUNT')`;
	// JSONB equality keeps the exact submitted text (no whitespace or Unicode folding).
	return Prisma.sql`(
		SELECT "after" FROM audit_log
		WHERE "actorUserId"=${userId} AND action='MEDIA_TEXT_MODERATION_BLOCKED'
			AND "targetType"='GENERATION_QUOTE_REQUEST'
			AND "createdAt" > statement_timestamp() - interval '10 minutes'
			AND "createdAt" <= statement_timestamp()
			AND metadata->'prompt'=to_jsonb(${input.prompt}::text)
			AND ${audience}
			AND "after"->>'decision'='REJECT' AND "after"->>'provider'=${input.provider}
			AND "after"->>'ruleVersion'=${input.ruleVersion}
		ORDER BY "createdAt" DESC, id DESC LIMIT 1
	)`;
}

export async function recordBlockedPromptAttempt(
	moderation: CreateModeratedGenerationQuoteInput["moderation"],
	context: BlockedPromptContext,
	client: MediaTransactionClient,
) {
	const metadata = {
		schemaVersion: 1,
		...(context.audience ? { audience: context.audience } : {}),
		...(context.audience === "GUEST" &&
		context.browserSubjectHash &&
		/^[a-f0-9]{64}$/.test(context.browserSubjectHash)
			? { guestBrowserIdentityVersion: 1, browserSubjectHash: context.browserSubjectHash }
			: {}),
		prompt: context.prompt,
		productKey: context.productKey,
		sourceAssetId: context.sourceAssetId,
	};
	await runMediaMutation(
		client,
		async (tx) => {
			await recordTextModerationOutcome(
				{ targetType: "TEXT_ATTEMPT", targetId: moderation.inputFingerprint, moderation },
				tx,
			);
			const inserted = await tx.$executeRaw`
            INSERT INTO audit_log (id,"actorUserId",action,"targetType","targetId","after",metadata)
            VALUES (gen_random_uuid()::text,${context.userId},'MEDIA_TEXT_MODERATION_BLOCKED','GENERATION_QUOTE_REQUEST',
                ${moderation.inputFingerprint},${JSON.stringify(moderation)}::jsonb,${JSON.stringify(metadata)}::jsonb)`;
			if (inserted !== 1) throw new Error("MODERATION_AUDIT_MISSING");
		},
		"default",
	);
}
