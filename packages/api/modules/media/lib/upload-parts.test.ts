import { describe, expect, it } from "vitest";

import { validateMultipartCompletionParts } from "./upload-parts";

describe("multipart upload part policy", () => {
	it("requires one ordered unique completion entry for every expected part", () => {
		expect(() =>
			validateMultipartCompletionParts(
				[
					{ partNumber: 1, etag: "one" },
					{ partNumber: 2, etag: "two" },
					{ partNumber: 3, etag: "three" },
				],
				17,
				8,
			),
		).not.toThrow();
		expect(() =>
			validateMultipartCompletionParts(
				[
					{ partNumber: 1, etag: "one" },
					{ partNumber: 1, etag: "duplicate" },
				],
				17,
				8,
			),
		).toThrow("ordered");
		expect(() =>
			validateMultipartCompletionParts(
				[
					{ partNumber: 2, etag: "two" },
					{ partNumber: 1, etag: "one" },
					{ partNumber: 3, etag: "three" },
				],
				17,
				8,
			),
		).toThrow("ordered");
		expect(() =>
			validateMultipartCompletionParts(
				[
					{ partNumber: 1, etag: "one" },
					{ partNumber: 2, etag: "two" },
				],
				17,
				8,
			),
		).toThrow("every expected part");
	});
});
