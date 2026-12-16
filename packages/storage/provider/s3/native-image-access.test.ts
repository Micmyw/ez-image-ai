import { createHash } from "node:crypto";

import { afterEach, expect, it, vi } from "vitest";

import {
	createSignedReadUrl,
	headObject,
	putGuestReference,
	readMediaHeader,
	tryWriteImmutableGenerationImage,
	verifyProviderOriginalReadUrl,
} from "../../index";
import { runWithRemoteMediaTransport } from "../../lib/remote-media-runtime";

vi.mock("@aws-sdk/client-s3", () => {
	throw new Error("Native image access initialized S3");
});
vi.mock("@aws-sdk/s3-request-presigner", () => {
	throw new Error("Native image access initialized the AWS signer");
});

afterEach(() => vi.unstubAllEnvs());

it("signs private originals and handles native R2 bytes without loading the AWS SDK", async () => {
	vi.stubEnv("WORKFLOWS_DISPATCH_SECRET", "only-for-this-local-image-access-test");
	vi.stubEnv("NEXT_PUBLIC_SAAS_URL", "https://app.test");
	const location = { bucket: "media" as const, key: "users/test/assets/test/original.png" };
	const key = "provider-original-v1/" + location.key;
	const url = new URL(await createSignedReadUrl({ ...location, key }));
	expect(verifyProviderOriginalReadUrl(url)).toMatchObject({ key, scope: "approved" });
	const missingScope = new URL(url);
	missingScope.searchParams.delete("scope");
	expect(verifyProviderOriginalReadUrl(missingScope)).toBeNull();
	url.searchParams.set("key", key.replace("/test/", "/another/"));
	expect(verifyProviderOriginalReadUrl(url)).toBeNull();

	const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
	const metadata = {
		size: png.length,
		httpEtag: '"local"',
		httpMetadata: { contentType: "image/png" },
	};
	const bytes = () => new Blob([png]).stream();
	await runWithRemoteMediaTransport(
		{
			exactHostsOnly: true,
			resolve: vi.fn(),
			request: vi.fn(),
			privateBucket: {
				head: async () => metadata,
				get: async () => ({ ...metadata, body: bytes() }),
			},
			privateImageWriter: {
				put: async (path, body, options) => {
					expect(path).toBe(location.key);
					expect(options.onlyIf.get("if-none-match")).toBe("*");
					if (body instanceof Uint8Array) {
						expect(body).toBe(png);
						expect(options.sha256).toBe(options.customMetadata?.sha256);
						if (options.sha256 !== createHash("sha256").update(body).digest("hex"))
							throw new Error("R2 checksum mismatch");
						expect(options.customMetadata?.sha256).toBe(
							createHash("sha256").update(png).digest("hex"),
						);
					} else expect(Buffer.from(await new Response(body).arrayBuffer())).toEqual(png);
					return metadata;
				},
			},
		},
		async () => {
			const expectedSha256 = createHash("sha256").update(png).digest("hex");
			await expect(
				putGuestReference({
					...location,
					body: bytes(),
					contentType: "image/png",
					contentLength: png.length,
					expectedSha256,
				}),
			).resolves.toMatchObject({ sha256: expectedSha256, bytes: png.length });
			const reserve = vi.fn(async (_size: number) => {});
			await expect(
				tryWriteImmutableGenerationImage({
					...location,
					contentType: "image/png",
					body: png,
					expectedBodySha256: "bad-digest",
					reserve,
					freshClaim: true,
				}),
			).rejects.toThrow("ORIGINAL_IDENTITY_CHANGED");
			expect(reserve).not.toHaveBeenCalled();
			await expect(
				tryWriteImmutableGenerationImage({
					...location,
					contentType: "image/png",
					body: png,
					expectedBodySha256: "b".repeat(64),
					reserve: vi.fn(),
					freshClaim: true,
				}),
			).rejects.toThrow("ORIGINAL_IDENTITY_CHANGED");
			await expect(
				tryWriteImmutableGenerationImage({
					...location,
					contentType: "image/png",
					body: png,
					expectedBodySha256: expectedSha256,
					reserve,
					freshClaim: true,
				}),
			).resolves.toMatchObject({
				sha256: expectedSha256,
				bytes: png.byteLength,
				etag: metadata.httpEtag,
			});
			expect(reserve).toHaveBeenCalledExactlyOnceWith(png.byteLength);
			expect(await headObject(location)).toMatchObject({
				contentLength: png.length,
				etag: metadata.httpEtag,
			});
			expect(await readMediaHeader(location)).toEqual(png);
		},
	);
});
