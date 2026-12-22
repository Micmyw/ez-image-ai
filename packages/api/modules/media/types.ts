import { mediaModelInputSchema } from "@repo/ai/media/catalog/schemas";
import { EZPIC_PRODUCT_KEYS, productModelKeySchema } from "@repo/config";
import { z } from "zod";

import { isValidCurrentEzPicImageSelection } from "./lib/public-generation-input";

export const createQuoteInputSchema = z
	.strictObject({
		productKey: z.enum(EZPIC_PRODUCT_KEYS),
		fundingSource: z.enum(["CREDITS", "IMAGE_PASS"]).optional(),
		generationAccess: z.literal("paid").optional(),
		input: mediaModelInputSchema,
		parentJobId: z.string().min(1).max(128).optional(),
		temporaryReferenceToken: z.string().min(1).max(2048).optional(),
		referenceTemporaryToken: z.string().min(1).max(2048).optional(),
	})
	.superRefine((value, context) => {
		if (
			value.referenceTemporaryToken &&
			(value.input.kind !== "image-to-image" || !value.input.referenceAssetId)
		) {
			context.addIssue({
				code: "custom",
				message: "A reference token requires a second image",
				path: ["referenceTemporaryToken"],
			});
		}
		if (isValidCurrentEzPicImageSelection(value.productKey, value.input)) return;
		context.addIssue({
			code: "custom",
			message: "Invalid image SKU selection",
			path: ["input", "skuKey"],
		});
	});

// Preparation and Generate always share the same key and displayed price.
export const createGenerationInputSchema = z
	.object({
		idempotencyKey: z.string().trim().min(8).max(128),
		expectedCredits: z.string().regex(/^[1-9]\d{0,9}$/),
	})
	.strict();

export const jobIdInputSchema = z.object({ jobId: z.string().min(1).max(128) });
export const cursorInputSchema = z.object({
	cursor: z.string().max(512).optional(),
	limit: z.number().int().min(1).max(100).default(20),
});

export const listJobsInputSchema = z.union([
	cursorInputSchema
		.extend({
			status: z.enum(["active", "succeeded", "failed", "canceled"]).optional(),
			productKey: productModelKeySchema.optional(),
		})
		.strict(),
	z.strictObject({ recent: z.literal(true) }),
	z.strictObject({ jobIds: z.array(jobIdInputSchema.shape.jobId).min(1).max(50) }),
]);

export const listAssetsInputSchema = cursorInputSchema.extend({
	kind: z.enum(["image", "video"]).optional(),
});

interface CursorValue {
	createdAt: Date;
	id: string;
}

interface EditSessionCursorValue {
	updatedAt: Date;
	id: string;
}

export function encodeCursor(value: CursorValue): string {
	return Buffer.from(
		JSON.stringify({ createdAt: value.createdAt.toISOString(), id: value.id }),
	).toString("base64url");
}

export function decodeCursor(value: string | undefined): CursorValue | undefined {
	if (!value) return undefined;
	try {
		const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as {
			createdAt?: string;
			id?: string;
		};
		const createdAt = new Date(decoded.createdAt ?? "");
		if (!decoded.id || Number.isNaN(createdAt.getTime())) throw new Error("invalid");
		return { createdAt, id: decoded.id };
	} catch {
		throw new Error("INVALID_CURSOR");
	}
}

export function encodeEditSessionCursor(value: EditSessionCursorValue): string {
	return Buffer.from(
		JSON.stringify({ updatedAt: value.updatedAt.toISOString(), id: value.id }),
	).toString("base64url");
}

export function decodeEditSessionCursor(
	value: string | undefined,
): EditSessionCursorValue | undefined {
	if (!value) return undefined;
	try {
		const decoded = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as {
			updatedAt?: string;
			id?: string;
		};
		const updatedAt = new Date(decoded.updatedAt ?? "");
		if (!decoded.id || Number.isNaN(updatedAt.getTime())) throw new Error("invalid");
		return { updatedAt, id: decoded.id };
	} catch {
		throw new Error("INVALID_CURSOR");
	}
}

export const editSessionIdInputSchema = z.object({
	sessionId: z.string().min(1).max(128),
});

export const renameEditSessionInputSchema = editSessionIdInputSchema.extend({
	title: z.string().trim().min(1).max(120),
});

export function jsonBigInt(value: bigint): string {
	return value.toString();
}
