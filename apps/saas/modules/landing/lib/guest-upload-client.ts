import {
	type GuestDraftHandoff,
	GUEST_DRAFT_HANDOFFS,
	isGuestTrialModel,
	GUEST_UPLOAD_MAX_BYTES,
	GUEST_UPLOAD_PATH,
} from "@repo/config/guest-trial";

import { imageUploadChecksum, prepareImageUpload } from "../../media/lib/prepare-image-upload";
import type {
	GuestDraftUploadCheckpoint,
	GuestDraftSubmission,
	GuestUploadPreparationInput,
	GuestUploadReceipt,
} from "./guest-draft-client";
import { guestUploadRetryAt, validateLandingImageFile } from "./guest-draft-client";

export async function prepareGuestPhoto(
	source: File,
	maximumBytes = GUEST_UPLOAD_MAX_BYTES,
	options = { checksum: true },
) {
	const file = await prepareImageUpload(source, maximumBytes, options);
	validateLandingImageFile(file, maximumBytes);
	return file;
}

export async function prepareGuestDraftUpload(
	input: GuestUploadPreparationInput,
	options: {
		fetcher?: typeof fetch;
		preparation?: { maximumAttempts?: number; wait?: (milliseconds: number) => Promise<void> };
		now?: () => number;
	} = {},
): Promise<GuestDraftUploadCheckpoint> {
	let checkpoint = input.checkpoint;
	if (checkpoint?.retryUploadAt && checkpoint.retryUploadAt > (options.now ?? Date.now)())
		throw new Error("GUEST_UPLOAD_RATE_LIMITED");
	const file = await prepareGuestPhoto(input.file, input.maximumBytes);
	const sha256 =
		checkpoint?.preparedFile === file ? checkpoint.sha256 : await imageUploadChecksum(file);
	if (
		checkpoint &&
		(checkpoint.sha256 !== sha256 ||
			checkpoint.preparedFile.type !== file.type ||
			checkpoint.preparedFile.size !== file.size ||
			checkpoint.capabilityVersion !== input.capabilityVersion)
	) {
		throw new Error("GUEST_UPLOAD_RETRY_INPUT_CHANGED");
	}
	checkpoint ??= {
		preparedFile: file,
		sha256,
		requestId: crypto.randomUUID(),
		capabilityVersion: input.capabilityVersion,
		intentProductKey: input.productKey,
	};
	if (!checkpoint.receipt) {
		// From the moment a retry starts, a lost reply must be probed again.
		if (checkpoint.retryUploadAt) checkpoint = { ...checkpoint, retryUploadAt: undefined };
		input.onCheckpoint?.(checkpoint);
		input.onUploadStart?.();
		const receipt = await uploadReference(checkpoint, input, options);
		checkpoint = { ...checkpoint, receipt };
		input.onCheckpoint?.(checkpoint);
	}
	if (Date.parse(checkpoint.receipt!.expiresAt) <= (options.now ?? Date.now)())
		throw new Error("GUEST_UPLOAD_SESSION_EXPIRED");
	return checkpoint;
}

export async function submitPreparedGuestDraft(
	input: GuestDraftSubmission,
	options: {
		fetcher?: typeof fetch;
		maximumAttempts?: number;
		wait?: (milliseconds: number) => Promise<void>;
	} = {},
): Promise<{ handoff: GuestDraftHandoff; sourceAssetId: string }> {
	const prompt = input.prompt.trim();
	if (!prompt) throw new Error("PROMPT_REQUIRED");
	const { checkpoint } = input;
	if (!checkpoint.receipt || !(Date.parse(checkpoint.receipt.expiresAt) > Date.now()))
		throw new Error("GUEST_UPLOAD_SESSION_EXPIRED");
	if (input.capabilityVersion !== checkpoint.capabilityVersion)
		throw new Error("GUEST_UPLOAD_RETRY_INPUT_CHANGED");
	// The exact wire body is also the retry identity. Construct it once and
	// never send browser-only state, raw files or challenge tokens at this step.
	const body = JSON.stringify({
		requestId: checkpoint.requestId,
		accountOnly: input.accountOnly || undefined,
		returnTo: input.returnTo || undefined,
		capabilityVersion: input.capabilityVersion,
		productKey: input.productKey,
		skuKey: input.skuKey,
		sha256: checkpoint.sha256,
		prompt,
		aspectRatio: input.aspectRatio,
		outputFormat: input.outputFormat,
		background: input.background,
		frameCount: input.frameCount,
		frameDurationMs: input.frameDurationMs,
	});
	if (checkpoint.requestFingerprint && checkpoint.requestFingerprint !== body)
		throw new Error("GUEST_UPLOAD_RETRY_INPUT_CHANGED");
	input.onCheckpoint?.({ ...checkpoint, requestFingerprint: body });
	const handoff = await requestHandoff(
		body,
		!input.accountOnly && isGuestTrialModel(input.productKey, input.skuKey),
		options,
		Boolean(checkpoint.requestFingerprint),
	).catch((error: unknown) => {
		if (
			error instanceof Error &&
			[
				"GUEST_UPLOAD_COMPLETION_TIMEOUT",
				"GUEST_UPLOAD_CONTENT_REJECTED",
				"GUEST_UPLOAD_REVIEW_REQUIRED",
				"GUEST_UPLOAD_SAFETY_UNAVAILABLE",
			].includes(error.message)
		) {
			// These are confirmed responses that created no claim. A later Generate
			// may change its prompt/settings while keeping the same immutable file.
			input.onCheckpoint?.({ ...checkpoint, requestFingerprint: undefined });
		}
		throw error;
	});
	return { handoff, sourceAssetId: checkpoint.receipt.assetId };
}

async function uploadReference(
	checkpoint: GuestDraftUploadCheckpoint,
	input: GuestUploadPreparationInput,
	options: {
		fetcher?: typeof fetch;
		preparation?: { maximumAttempts?: number; wait?: (milliseconds: number) => Promise<void> };
	},
): Promise<GuestUploadReceipt> {
	const {
		preparedFile: file,
		requestId,
		capabilityVersion,
		intentProductKey: productKey,
		sha256,
	} = checkpoint;
	const metadata = JSON.stringify({
		requestId,
		capabilityVersion,
		productKey,
		sha256,
		contentType: file.type,
		bytes: file.size,
		journey: input.journey,
	});
	const maximum = options.preparation?.maximumAttempts ?? 60;
	if (!Number.isInteger(maximum) || maximum < 1 || maximum > 60)
		throw new Error("GUEST_UPLOAD_PREPARATION_OPTIONS_INVALID");
	let probe = Boolean(input.checkpoint && !input.checkpoint.retryUploadAt);
	let interrupted = false;
	for (let attempt = 1; attempt <= maximum; attempt++) {
		const headers: Record<string, string> = { "x-ezpic-upload": metadata };
		if (probe) headers["x-ezpic-upload-status"] = "1";
		else {
			headers["Content-Type"] = file.type;
			headers["x-turnstile-token"] = input.turnstileToken;
		}
		let response: Response | undefined;
		let reply: Partial<GuestUploadReceipt> & {
			status?: unknown;
			retryAfterMs?: unknown;
			message?: unknown;
		};
		try {
			response = await (options.fetcher ?? fetch)(GUEST_UPLOAD_PATH, {
				method: "POST",
				credentials: "same-origin",
				redirect: "error",
				headers,
				body: probe ? undefined : file,
				signal: AbortSignal.timeout(120_000),
			});
			if (!response.ok) {
				if (response.status === 410) throw new Error("GUEST_UPLOAD_SESSION_EXPIRED");
				const failure = (await response.json().catch(() => null)) as { message?: unknown } | null;
				if (
					(response.status === 400 && failure?.message === "GUEST_UPLOAD_INVALID_IMAGE") ||
					(response.status === 409 && failure?.message === "GUEST_UPLOAD_REQUEST_CONFLICT") ||
					failure?.message === "GUEST_UPLOAD_PREVIOUS_PENDING" ||
					failure?.message === "GUEST_BROWSER_COOKIE_REQUIRED"
				)
					throw new Error(failure.message);
				if (response.status === 429) {
					const retryUploadAt = guestUploadRetryAt(response.headers.get("Retry-After"));
					if (!probe && failure?.message === "GUEST_UPLOAD_RATE_LIMITED" && retryUploadAt)
						input.onCheckpoint?.({ ...checkpoint, retryUploadAt });
					throw new Error("GUEST_UPLOAD_RATE_LIMITED");
				}
				throw new Error("GUEST_UPLOAD_PREPARATION_FAILED");
			}
			reply = await response.json();
		} catch (error) {
			// Never resend an interrupted transfer speculatively. Probe this exact
			// browser/request/file first, without another file or challenge.
			if (interrupted || attempt === maximum || !isInterruptedCompletion(response, error))
				throw error;
			interrupted = true;
			probe = true;
			continue;
		}
		if (
			reply?.status === "SEALED" &&
			typeof reply.assetId === "string" &&
			reply.assetId &&
			typeof reply.expiresAt === "string" &&
			Number.isFinite(Date.parse(reply.expiresAt))
		) {
			return { assetId: reply.assetId, expiresAt: reply.expiresAt };
		}
		if (probe && reply?.status === "RETRY" && !interrupted) {
			probe = false;
			continue;
		}
		if (
			reply?.status !== "PENDING" ||
			typeof reply.retryAfterMs !== "number" ||
			!Number.isInteger(reply.retryAfterMs) ||
			reply.retryAfterMs < 100 ||
			reply.retryAfterMs > 5000
		)
			throw new Error("GUEST_UPLOAD_PREPARATION_FAILED");
		probe = true;
		if (attempt < maximum) await (options.preparation?.wait ?? delay)(reply.retryAfterMs);
	}
	throw new Error("GUEST_UPLOAD_PREPARATION_TIMEOUT");
}

async function requestHandoff(
	body: string,
	guestEligible: boolean,
	options: NonNullable<Parameters<typeof submitPreparedGuestDraft>[1]>,
	recoveringSubmission: boolean,
): Promise<GuestDraftHandoff> {
	// A single pending response may already include several server-side reads.
	const deadline = Date.now() + 30000;
	const maximumAttempts = options.maximumAttempts ?? 60;
	if (!Number.isInteger(maximumAttempts) || maximumAttempts < 1 || maximumAttempts > 60) {
		throw new Error("GUEST_UPLOAD_COMPLETION_OPTIONS_INVALID");
	}
	const wait = options.wait ?? delay;
	const fetcher = options.fetcher ?? fetch;
	let retriedInterruption = false;
	for (let attempt = 1; attempt <= maximumAttempts; attempt += 1) {
		let response: Response | undefined;
		let result: {
			status?: unknown;
			retryAfterMs?: unknown;
			handoff?: unknown;
			code?: unknown;
			moderationReason?: unknown;
		};
		try {
			response = await fetcher("/api/media/guest-drafts/upload-completions", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				redirect: "error",
				body,
				signal: AbortSignal.timeout(45_000),
			});
			if (response.status === 409) throw new Error("DRAFT_RETRY_REQUIRED");
			if (response.status === 410) throw new Error("GUEST_UPLOAD_SESSION_EXPIRED");
			if (response.status === 429) throw new Error("GUEST_UPLOAD_RATE_LIMITED");
			if (!response.ok) throw new Error("GUEST_UPLOAD_COMPLETION_FAILED");
			result = await response.json();
		} catch (error) {
			// Retry only the original submission. If it committed, the server can
			// return that same unclaimed draft to the browser that created it.
			if (
				attempt === maximumAttempts ||
				retriedInterruption ||
				!isInterruptedCompletion(response, error)
			)
				throw error;
			retriedInterruption = true;
			continue;
		}
		if (result.status === "FAILED") {
			if (
				typeof result.code !== "string" ||
				![
					"GUEST_UPLOAD_CONTENT_REJECTED",
					"GUEST_UPLOAD_REVIEW_REQUIRED",
					"GUEST_UPLOAD_SAFETY_UNAVAILABLE",
				].includes(result.code)
			)
				throw new Error("GUEST_UPLOAD_COMPLETION_INVALID");
			throw Object.assign(
				new Error(result.code),
				result.code === "GUEST_UPLOAD_CONTENT_REJECTED" &&
					result.moderationReason === "sexualContent"
					? { moderationReason: "sexualContent" }
					: {},
			);
		}
		if (result.status === "PENDING") {
			if (
				typeof result.retryAfterMs !== "number" ||
				!Number.isInteger(result.retryAfterMs) ||
				result.retryAfterMs < 100 ||
				result.retryAfterMs > 5_000
			) {
				throw new Error("GUEST_UPLOAD_COMPLETION_INVALID");
			}
			if (attempt === maximumAttempts || Date.now() + result.retryAfterMs >= deadline) {
				// A prior interrupted request may still own the one-use claim.
				throw new Error(
					retriedInterruption || recoveringSubmission
						? "GUEST_UPLOAD_COMPLETION_FAILED"
						: "GUEST_UPLOAD_COMPLETION_TIMEOUT",
				);
			}
			await wait(result.retryAfterMs);
			continue;
		}
		const handoff = GUEST_DRAFT_HANDOFFS.find((value) => value === result.handoff);
		if (result.status !== "READY" || !handoff || (handoff === "SESSION_READY" && !guestEligible))
			throw new Error("GUEST_UPLOAD_COMPLETION_INVALID");
		return handoff;
	}
	throw new Error("GUEST_UPLOAD_COMPLETION_TIMEOUT");
}

function isInterruptedCompletion(response: Response | undefined, error: unknown): boolean {
	if (response && !response.ok) {
		return (
			[502, 503, 504, 520, 521, 522, 523, 524].includes(response.status) ||
			(response.status === 500 && !response.headers.get("Content-Type")?.includes("json"))
		);
	}
	return (
		error instanceof TypeError ||
		(response?.ok && error instanceof SyntaxError) === true ||
		(error instanceof DOMException &&
			(error.name === "TimeoutError" || error.name === "AbortError"))
	);
}

async function delay(milliseconds: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, milliseconds));
}
