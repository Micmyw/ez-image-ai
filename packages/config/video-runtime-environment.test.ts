import { describe, expect, it } from "vitest";

import {
	expandVideoRuntimeEnvironment,
	hydrateVideoRuntimeEnvironment,
	packVideoRuntimeEnvironment,
	parseHotelLobbyRuntimeOverride,
	parseVideoRuntimeConfig,
	VIDEO_RUNTIME_ENVIRONMENT_KEYS,
	VIDEO_PRIVATE_REFERENCE_ENVIRONMENT_KEYS,
} from "./video-runtime-environment";

const policy = {
	VIDEO_V1_ACCESS: "internal",
	VIDEO_MODEL_CONTRACT_VERSION: "fixture-model-contract",
	HAPPYWAN_PRICE_ACCEPTED_VERSION: "fixture-happywan-tariff",
	SEEDANCE_26_PRICE_ACCEPTED_VERSION: "fixture-seedance-26-tariff",
	VIDEO_V1_OUTPUT_ALLOWED_HOSTS: "cdn.example.test",
	VIDEO_V1_UPLOAD_CORS_READY: "true",
	VIDEO_COST_STORAGE_MICROS: "100",
	HOTEL_LOBBY_DUO_PRICE_VERSION: "fixture-price-only",
	HOTEL_LOBBY_DUO_ACCESS: "authenticated",
	HOTEL_LOBBY_DUO_PRICE_MARKUP_BPS: "20000",
	HOTEL_LOBBY_DUO_PAYMENT_FEE_BPS: "750",
	HOTEL_LOBBY_DUO_PAYMENT_COST_BASIS: "fixture-only-payment-approval",
	HOTEL_LOBBY_DUO_SCENE_PROVIDER_COST_MICROS: "20000",
	VIDEO_INTERNAL_FUNDING: JSON.stringify({
		userIds: ["fixture-user"],
		validUntil: "2100-01-01T00:00:00.000Z",
		reason: "fixture-only-authorized-scope",
	}),
};

describe("private video runtime environment transport", () => {
	it("accepts retired price timestamps in old bundles without conflicts and omits only their exact names from new packs", () => {
		const legacy = {
			...policy,
			VIDEO_PRICE_VALID_UNTIL: "2000-01-01",
			HOTEL_LOBBY_DUO_PRICE_VALID_UNTIL: "invalid-date",
		};
		const input = {
			VIDEO_RUNTIME_CONFIG: JSON.stringify(legacy),
			VIDEO_PRICE_VALID_UNTIL: "different-flat",
			HOTEL_LOBBY_DUO_PRICE_VALID_UNTIL: "another-flat",
			OTHER_PRICE_VALID_UNTIL: "unchanged",
		};
		expect(() => expandVideoRuntimeEnvironment(input)).not.toThrow();
		const packed = packVideoRuntimeEnvironment(input);
		expect(parseVideoRuntimeConfig(packed.VIDEO_RUNTIME_CONFIG)).toEqual(policy);
		expect(packed).toMatchObject({ OTHER_PRICE_VALID_UNTIL: "unchanged" });
		expect(packed).not.toHaveProperty("VIDEO_PRICE_VALID_UNTIL");
		expect(packed).not.toHaveProperty("HOTEL_LOBBY_DUO_PRICE_VALID_UNTIL");
		expect(() =>
			expandVideoRuntimeEnvironment({ ...input, VIDEO_COST_STORAGE_MICROS: "different" }),
		).toThrow("VIDEO_RUNTIME_CONFIG_CONFLICT");
	});
	it("reads a legacy global admission limit but omits it from new packs", () => {
		const legacy = { ...policy, VIDEO_V1_GLOBAL_CONCURRENCY: "5" };
		const input = {
			VIDEO_RUNTIME_CONFIG: JSON.stringify(legacy),
			VIDEO_V1_GLOBAL_CONCURRENCY: "retired-conflicting-value",
		};
		expect(parseVideoRuntimeConfig(input.VIDEO_RUNTIME_CONFIG)).toEqual(legacy);
		expect(() => expandVideoRuntimeEnvironment(input)).not.toThrow();
		const packed = packVideoRuntimeEnvironment(input);
		expect(parseVideoRuntimeConfig(packed.VIDEO_RUNTIME_CONFIG)).toEqual(policy);
		expect(packed).not.toHaveProperty("VIDEO_V1_GLOBAL_CONCURRENCY");
	});
	it("reads the retired provider capacity without conflicts and omits it from new packs", () => {
		const legacy = { ...policy, VIDEO_V1_PROVIDER_CONCURRENCY: "2" };
		const input = {
			VIDEO_RUNTIME_CONFIG: JSON.stringify(legacy),
			VIDEO_V1_PROVIDER_CONCURRENCY: "different-flat-value",
			VIDEO_V1_PROVIDER_CONCURRENCY_EXTRA: "unchanged",
		};
		expect(parseVideoRuntimeConfig(input.VIDEO_RUNTIME_CONFIG)).toEqual(legacy);
		expect(expandVideoRuntimeEnvironment(input)).toMatchObject(legacy);
		const packed = packVideoRuntimeEnvironment(input);
		expect(parseVideoRuntimeConfig(packed.VIDEO_RUNTIME_CONFIG)).toEqual(policy);
		expect(packed).not.toHaveProperty("VIDEO_V1_PROVIDER_CONCURRENCY");
		expect(packed.VIDEO_V1_PROVIDER_CONCURRENCY_EXTRA).toBe("unchanged");
		expect(input.VIDEO_V1_PROVIDER_CONCURRENCY).toBe("different-flat-value");
	});
	it("reads obsolete access fields for compatibility and drops them from new runtime packs", () => {
		const legacy = {
			...policy,
			VIDEO_V1_ALLOWED_USER_IDS: "historical-user-fixture",
			VIDEO_MODEL_ALLOWED_OPTIONS: "obsolete-model-option-format",
		};
		const input = {
			VIDEO_RUNTIME_CONFIG: JSON.stringify(legacy),
			VIDEO_V1_ALLOWED_USER_IDS: "obsolete-flat-user-fixture",
			VIDEO_MODEL_ALLOWED_OPTIONS: "obsolete-flat-options",
			KIE_API_KEY: "unchanged-provider-fixture",
		};
		expect(parseVideoRuntimeConfig(input.VIDEO_RUNTIME_CONFIG)).toEqual(legacy);
		expect(() => expandVideoRuntimeEnvironment(input)).not.toThrow();
		const packed = packVideoRuntimeEnvironment(input);
		expect(parseVideoRuntimeConfig(packed.VIDEO_RUNTIME_CONFIG)).toEqual(policy);
		expect(packed.KIE_API_KEY).toBe("unchanged-provider-fixture");
		for (const key of ["VIDEO_V1_ALLOWED_USER_IDS", "VIDEO_MODEL_ALLOWED_OPTIONS"])
			expect(packed).not.toHaveProperty(key);
	});
	it("limits build-only template patches to template policy, never funding or ordinary access", () => {
		expect(parseHotelLobbyRuntimeOverride('{"HOTEL_LOBBY_DUO_ACCESS":"authenticated"}')).toEqual({
			HOTEL_LOBBY_DUO_ACCESS: "authenticated",
		});
		for (const key of [
			"VIDEO_V1_ACCESS",
			"VIDEO_MODEL_CONTRACT_VERSION",
			"VIDEO_INTERNAL_FUNDING",
			"HOTEL_LOBBY_DUO_INTERNAL_FUNDING",
			"HOTEL_LOBBY_DUO_ENABLED",
			"HOTEL_LOBBY_DUO_BUILD_ENABLED",
			"KIE_API_KEY",
			"HOTEL_LOBBY_DUO_RUNTIME_CONFIG",
		])
			expect(() =>
				parseHotelLobbyRuntimeOverride(JSON.stringify({ [key]: "secret-not-echoed" })),
			).toThrow(/^HOTEL_LOBBY_RUNTIME_OVERRIDE_INVALID$/);
		for (const value of [
			"{}",
			"invalid",
			'{"HOTEL_LOBBY_DUO_ACCESS":"public"}',
			'{"HOTEL_LOBBY_DUO_ACCESS":" authenticated"}',
			JSON.stringify({ HOTEL_LOBBY_DUO_PRICE_BASIS: "界".repeat(1800) }),
		])
			expect(() => parseHotelLobbyRuntimeOverride(value)).toThrow(
				/^HOTEL_LOBBY_RUNTIME_OVERRIDE_INVALID$/,
			);
	});
	it("round trips policy and leaves kill switch, image flags and credentials separate", () => {
		const input = {
			...policy,
			VIDEO_V1_ENABLED: "false",
			HOTEL_LOBBY_DUO_ENABLED: "false",
			KIE_API_KEY: "fixture-only",
			SEEAPI_WEBHOOK_SIGNING_KEYS: "fixture-only",
			MEDIA_GENERATION_ENABLED: "true",
		};
		const packed = packVideoRuntimeEnvironment(input);
		expect(parseVideoRuntimeConfig(packed.VIDEO_RUNTIME_CONFIG)).toEqual(policy);
		for (const key of Object.keys(policy)) expect(packed).not.toHaveProperty(key);
		expect(packed).toMatchObject({
			VIDEO_V1_ENABLED: "false",
			KIE_API_KEY: "fixture-only",
			SEEAPI_WEBHOOK_SIGNING_KEYS: "fixture-only",
			MEDIA_GENERATION_ENABLED: "true",
		});
		expect(expandVideoRuntimeEnvironment(packed)).toMatchObject(input);
		expect(packVideoRuntimeEnvironment(packed)).toEqual(packed);
		expect(input).not.toHaveProperty("VIDEO_RUNTIME_CONFIG");
	});
	it("preserves legacy flat input and accepts identical mixed input", () => {
		expect(expandVideoRuntimeEnvironment(policy)).toEqual(policy);
		expect(
			expandVideoRuntimeEnvironment({ ...policy, VIDEO_RUNTIME_CONFIG: JSON.stringify(policy) }),
		).toMatchObject(policy);
		expect(packVideoRuntimeEnvironment({ KIE_API_KEY: "fixture" })).toEqual({
			KIE_API_KEY: "fixture",
		});
		expect(packVideoRuntimeEnvironment({})).not.toHaveProperty("VIDEO_INTERNAL_FUNDING");
	});
	it.each([
		"KIE_API_KEY",
		"SAND_API_KEY",
		"KIE_WEBHOOK_SECRET",
		"SEEAPI_API_KEY",
		"SEEAPI_WEBHOOK_SIGNING_KEYS",
		"VIDEO_SEEAPI_CALLBACK_SECRET",
		"WAFFO_PRIVATE_KEY",
		"VIDEO_V1_ENABLED",
		"VIDEO_V1_BUILD_ACCESS",
		"VIDEO_V1_BUILD_PRICE_VERSION",
		"VIDEO_V1_BUILD_PRICE_BASIS",
		"VIDEO_V1_BUILD_PRICE_EXPIRY",
		"HOTEL_LOBBY_DUO_ENABLED",
		"RUMPELSTILTSKIN_ENABLED",
		...VIDEO_PRIVATE_REFERENCE_ENVIRONMENT_KEYS,
		"VIDEO_WORKFLOW",
		"VIDEO_MEDIA_BUCKET",
		"NEXT_PUBLIC_VIDEO_RUNTIME_CONFIG",
		"UNKNOWN",
		"__proto__",
	])("rejects forbidden field %s without leaking its value", (key) => {
		const encoded = JSON.stringify({ [key]: "do-not-print-fixture" });
		expect(() => parseVideoRuntimeConfig(encoded)).toThrow(/^VIDEO_RUNTIME_CONFIG_INVALID$/);
	});
	it.each([
		undefined,
		null,
		"",
		"[{}]",
		"null",
		"true",
		"broken",
		'{"VIDEO_V1_ACCESS":true}',
		'{"VIDEO_V1_ACCESS":{}}',
		'{"VIDEO_V1_ACCESS":null}',
		JSON.stringify({ VIDEO_PRICE_BASIS: "line\nbreak" }),
		JSON.stringify({ VIDEO_PRICE_BASIS: "界".repeat(1800) }),
	])("rejects malformed, nonstring, control-character or oversized content", (value) => {
		expect(() => parseVideoRuntimeConfig(value)).toThrow(/^VIDEO_RUNTIME_CONFIG_INVALID$/);
	});
	it("rejects conflicting source values at expansion and packaging before mutation", () => {
		const input = {
			VIDEO_RUNTIME_CONFIG: JSON.stringify({ ...policy, VIDEO_V1_PROVIDER_POLL_SECONDS: "30" }),
			VIDEO_V1_PROVIDER_POLL_SECONDS: "60",
		};
		expect(() => expandVideoRuntimeEnvironment(input)).toThrow("VIDEO_RUNTIME_CONFIG_CONFLICT");
		expect(() => packVideoRuntimeEnvironment(input)).toThrow("VIDEO_RUNTIME_CONFIG_CONFLICT");
		expect(input.VIDEO_V1_PROVIDER_POLL_SECONDS).toBe("60");
	});
	it("hydrates every allowed field and preserves unrelated process credentials", () => {
		const packedPolicy = Object.fromEntries(
			VIDEO_RUNTIME_ENVIRONMENT_KEYS.map((key) => [key, "fixture-policy"]),
		);
		const target = { KIE_API_KEY: "process-fixture", MEDIA_GENERATION_ENABLED: "true" } as Record<
			string,
			string | undefined
		>;
		const binding = {};
		const result = hydrateVideoRuntimeEnvironment(
			{
				VIDEO_RUNTIME_CONFIG: JSON.stringify(packedPolicy),
				VIDEO_V1_ENABLED: "true",
				VIDEO_WORKFLOW: binding,
			},
			target,
		);
		expect(target).toMatchObject({
			...packedPolicy,
			VIDEO_V1_ENABLED: "true",
			KIE_API_KEY: "process-fixture",
			MEDIA_GENERATION_ENABLED: "true",
		});
		expect(result.VIDEO_WORKFLOW).toBe(binding);
	});
	it("refreshes the snapshot without stale policies or restoration across async consumers", async () => {
		const target: Record<string, string | undefined> = {};
		const input = { VIDEO_RUNTIME_CONFIG: JSON.stringify(policy), VIDEO_V1_ENABLED: "false" };
		const reads = await Promise.all(
			Array.from({ length: 4 }, async () => {
				hydrateVideoRuntimeEnvironment(input, target);
				await Promise.resolve();
				return { ...target };
			}),
		);
		for (const read of reads) expect(read).toEqual(reads[0]);
		hydrateVideoRuntimeEnvironment(
			{ VIDEO_V1_ENABLED: "true", VIDEO_V1_ACCESS: "internal" },
			target,
		);
		expect(target).toEqual({
			VIDEO_V1_ENABLED: "true",
			HOTEL_LOBBY_DUO_ENABLED: "false",
			RUMPELSTILTSKIN_ENABLED: "true",
			VIDEO_V1_ACCESS: "internal",
		});
		hydrateVideoRuntimeEnvironment({}, target);
		expect(target).toEqual({
			VIDEO_V1_ENABLED: "false",
			HOTEL_LOBBY_DUO_ENABLED: "false",
			RUMPELSTILTSKIN_ENABLED: "true",
		});
	});
	it.each([
		JSON.stringify({ VIDEO_V1_ENABLED: "true" }),
		"broken",
		JSON.stringify({ KIE_API_KEY: "fixture" }),
	])("closes invalid runtime policy without disrupting unrelated image settings", (encoded) => {
		const target: Record<string, string | undefined> = {
			...policy,
			VIDEO_V1_ENABLED: "true",
			MEDIA_GENERATION_ENABLED: "true",
		};
		const result = hydrateVideoRuntimeEnvironment(
			{ VIDEO_RUNTIME_CONFIG: encoded, VIDEO_V1_ENABLED: "true", ...policy },
			target,
		);
		expect(target).toEqual({
			VIDEO_V1_ENABLED: "false",
			HOTEL_LOBBY_DUO_ENABLED: "false",
			RUMPELSTILTSKIN_ENABLED: "false",
			MEDIA_GENERATION_ENABLED: "true",
		});
		expect(result.VIDEO_V1_ENABLED).toBe("false");
		expect(result).not.toHaveProperty("VIDEO_RUNTIME_CONFIG");
	});
	it("closes conflicting flat/packed runtime policy and never derives enabled from policy", () => {
		const target: Record<string, string | undefined> = {};
		hydrateVideoRuntimeEnvironment(
			{
				VIDEO_RUNTIME_CONFIG: JSON.stringify(policy),
				VIDEO_V1_ACCESS: "public",
				VIDEO_V1_ENABLED: "true",
			},
			target,
		);
		expect(target).toEqual({
			VIDEO_V1_ENABLED: "false",
			HOTEL_LOBBY_DUO_ENABLED: "false",
			RUMPELSTILTSKIN_ENABLED: "false",
		});
		hydrateVideoRuntimeEnvironment({ VIDEO_RUNTIME_CONFIG: JSON.stringify(policy) }, target);
		expect(target.VIDEO_V1_ENABLED).toBe("false");
	});
	it("hydrates the independent template switch and clears it between versions", () => {
		const target: Record<string, string | undefined> = {};
		hydrateVideoRuntimeEnvironment(
			{ VIDEO_V1_ENABLED: "true", HOTEL_LOBBY_DUO_ENABLED: "true" },
			target,
		);
		expect(target.HOTEL_LOBBY_DUO_ENABLED).toBe("true");
		hydrateVideoRuntimeEnvironment({ VIDEO_V1_ENABLED: "true" }, target);
		expect(target.HOTEL_LOBBY_DUO_ENABLED).toBe("false");
		hydrateVideoRuntimeEnvironment(
			{ HOTEL_LOBBY_DUO_ENABLED: "true", VIDEO_RUNTIME_CONFIG: "invalid" },
			target,
		);
		expect(target.HOTEL_LOBBY_DUO_ENABLED).toBe("false");
	});
});

describe("private motion-reference test transport", () => {
	it("defaults customer entry visibility on while preserving explicit closes and rejecting malformed switches", () => {
		const target: Record<string, string | undefined> = {};
		expect(hydrateVideoRuntimeEnvironment({}, target).RUMPELSTILTSKIN_ENABLED).toBe("true");
		for (const enabled of ["false", "TRUE", " true", ""])
			expect(
				hydrateVideoRuntimeEnvironment({ RUMPELSTILTSKIN_ENABLED: enabled }, target)
					.RUMPELSTILTSKIN_ENABLED,
			).toBe("false");
	});
	it("bounds two private approvals separately without widening the shared pack", () => {
		const input = {
			RUMPELSTILTSKIN_ENABLED: "false",
			RUMPELSTILTSKIN_ACCESS: "internal",
			RUMPELSTILTSKIN_ALLOWED_USER_IDS: "synthetic-tester",
			RUMPELSTILTSKIN_APPROVED_MOTION_REFERENCE: "x".repeat(5000),
			RUMPELSTILTSKIN_COST_APPROVAL: "y".repeat(5000),
		};
		const packed = packVideoRuntimeEnvironment(input);
		const policy = parseVideoRuntimeConfig(packed.VIDEO_RUNTIME_CONFIG);
		expect(policy).toEqual({
			RUMPELSTILTSKIN_ACCESS: "internal",
			RUMPELSTILTSKIN_ALLOWED_USER_IDS: "synthetic-tester",
		});
		for (const key of VIDEO_PRIVATE_REFERENCE_ENVIRONMENT_KEYS) {
			expect(packed[key]).toBe(input[key]);
			expect(policy).not.toHaveProperty(key);
		}
		expect(expandVideoRuntimeEnvironment(packed)).toMatchObject(input);
		expect(() =>
			parseVideoRuntimeConfig(JSON.stringify({ VIDEO_PRICE_BASIS: "x".repeat(5000) })),
		).toThrow(/^VIDEO_RUNTIME_CONFIG_INVALID$/);
	});
	it.each(VIDEO_PRIVATE_REFERENCE_ENVIRONMENT_KEYS)(
		"rejects invalid private binding %s without including its contents",
		(key) => {
			for (const value of [true, "x".repeat(5001), "界".repeat(1667), "opaque\nINJECTED=true"]) {
				expect(() => expandVideoRuntimeEnvironment({ [key]: value })).toThrow(
					/^VIDEO_PRIVATE_REFERENCE_CONFIG_INVALID$/,
				);
			}
		},
	);
	it("hydrates private approvals and clears every stale test field on the next version", () => {
		const target: Record<string, string | undefined> = {};
		const source = {
			RUMPELSTILTSKIN_ENABLED: "true",
			RUMPELSTILTSKIN_APPROVED_MOTION_REFERENCE: '{"synthetic":"motion"}',
			RUMPELSTILTSKIN_COST_APPROVAL: '{"synthetic":"cost"}',
			VIDEO_RUNTIME_CONFIG: JSON.stringify({
				RUMPELSTILTSKIN_ACCESS: "internal",
				RUMPELSTILTSKIN_ALLOWED_USER_IDS: "synthetic-tester",
				RUMPELSTILTSKIN_ACCEPTED_TEMPLATE_VERSION: "synthetic-version",
			}),
		};
		hydrateVideoRuntimeEnvironment(source, target);
		expect(target).toMatchObject(expandVideoRuntimeEnvironment(source));
		hydrateVideoRuntimeEnvironment({}, target);
		expect(target).toEqual({
			VIDEO_V1_ENABLED: "false",
			HOTEL_LOBBY_DUO_ENABLED: "false",
			RUMPELSTILTSKIN_ENABLED: "true",
		});
	});
	it("closes an invalid private reference without disrupting image work", () => {
		const target: Record<string, string | undefined> = { MEDIA_GENERATION_ENABLED: "true" };
		const result = hydrateVideoRuntimeEnvironment(
			{
				VIDEO_V1_ENABLED: "true",
				RUMPELSTILTSKIN_ENABLED: "true",
				RUMPELSTILTSKIN_APPROVED_MOTION_REFERENCE: "x".repeat(5001),
			},
			target,
		);
		expect(result.RUMPELSTILTSKIN_ENABLED).toBe("false");
		expect(result).not.toHaveProperty("RUMPELSTILTSKIN_APPROVED_MOTION_REFERENCE");
		expect(target).toEqual({
			VIDEO_V1_ENABLED: "false",
			HOTEL_LOBBY_DUO_ENABLED: "false",
			RUMPELSTILTSKIN_ENABLED: "false",
			MEDIA_GENERATION_ENABLED: "true",
		});
	});
});
