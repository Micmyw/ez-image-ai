import { createHmac, timingSafeEqual } from "node:crypto";

import { imageResultContextSchema, type ImageResultContext } from "@repo/config/image-result";

// A wake-only notification signs the same fields with an empty review context.
function signature(attemptId: string, context: string, secret: string) {
	return createHmac("sha256", secret).update(`kie-completion:v2:${attemptId}:${context}`).digest();
}

export function kieCompletionCallbackUrl(
	attemptId: string,
	environment: Record<string, string | undefined> = process.env,
	context?: ImageResultContext,
): string | undefined {
	const secret = environment.WORKFLOWS_DISPATCH_SECRET;
	if (!environment.NEXT_PUBLIC_SAAS_URL || !secret || secret.length < 32) return undefined;
	const url = new URL("/api/webhooks/ai/kie", environment.NEXT_PUBLIC_SAAS_URL);
	if (url.protocol !== "https:") return undefined;
	url.searchParams.set("attempt", attemptId);
	let encoded = "";
	if (context) {
		const parsed = imageResultContextSchema.parse(context);
		if (parsed.attemptId !== attemptId) throw new Error("CALLBACK_CONTEXT_MISMATCH");
		encoded = Buffer.from(JSON.stringify(parsed)).toString("base64url");
		url.searchParams.set("context", encoded);
	}
	url.searchParams.set("token", signature(attemptId, encoded, secret).toString("base64url"));
	return url.toString();
}

export function verifyKieCompletionCallback(
	url: URL,
	secret: string | undefined,
): { attemptId: string; context?: ImageResultContext } | null {
	const attemptId = url.searchParams.get("attempt");
	const token = url.searchParams.get("token");
	if (
		!secret ||
		secret.length < 32 ||
		!attemptId ||
		!/^[\w-]{1,128}$/.test(attemptId) ||
		!token ||
		!/^[\w-]{43}$/.test(token)
	)
		return null;
	const encoded = url.searchParams.get("context") ?? "";
	if (encoded.length > 2048) return null;
	const expected = signature(attemptId, encoded, secret).toString("base64url");
	if (!timingSafeEqual(Buffer.from(token), Buffer.from(expected))) return null;
	if (!encoded) return { attemptId };
	try {
		const context = imageResultContextSchema.parse(
			JSON.parse(Buffer.from(encoded, "base64url").toString()),
		);
		if (context.attemptId !== attemptId) return null;
		return context.expiresAt > Date.now() ? { attemptId, context } : { attemptId };
	} catch {
		return null;
	}
}
