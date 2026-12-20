import { parseEnv } from "node:util";

import { parseWaffoPriceReference, WAFFO_PRODUCT_ID_PATTERN } from "@repo/config/client";

const paypalKey = "PAYPAL_PLAN_ID_STARTER_MONTHLY";
const waffoKey = "WAFFO_PRODUCT_ID_STARTER_MONTHLY";

export function isStarterPlanBuildSecret(key: string) {
	return key === "STARTER_PLAN_BINDINGS" || key === paypalKey || key === waffoKey;
}

/** Add one or both production channels without replacing the encrypted environment bundle. */
export function withStarterPlanBindings(source: string, override: string | undefined): string {
	if (override === undefined) return source;
	const invalid = () => new Error("CLOUDFLARE_STARTER_PLAN_BINDINGS_INVALID");
	let bindings: unknown;
	try {
		bindings = JSON.parse(override);
	} catch {
		throw invalid();
	}
	if (!bindings || typeof bindings !== "object" || Array.isArray(bindings)) throw invalid();
	const entries = Object.entries(bindings);
	if (entries.length === 0) throw invalid();
	const previous = parseEnv(source);
	const additions: string[] = [];
	for (const [key, value] of entries) {
		if (typeof value !== "string" || (previous[key] && previous[key] !== value)) throw invalid();
		if (key === paypalKey) {
			if (previous.PAYPAL_ENVIRONMENT !== "live" || !/^P-[A-Z0-9-]+$/.test(value)) throw invalid();
		} else if (key === waffoKey) {
			if (previous.WAFFO_ENVIRONMENT !== "prod" || !WAFFO_PRODUCT_ID_PATTERN.test(value))
				throw invalid();
		} else {
			throw invalid();
		}
		// A version-qualified annual price must not share its native product with Starter.
		for (const [name, existing] of Object.entries(previous)) {
			if (!existing || key === name) continue;
			if (name.startsWith("PAYPAL_PLAN_ID_") && existing === value) throw invalid();
			if (
				name.startsWith("WAFFO_PRODUCT_ID_") &&
				parseWaffoPriceReference(existing)?.productId === value
			)
				throw invalid();
		}
		if (!previous[key]) additions.push(`${key}=${value}`);
	}
	if (!additions.length) return source;
	const merged = `${source}\n${additions.join("\n")}\n`;
	const next = parseEnv(merged);
	if (entries.some(([key, value]) => next[key] !== value)) throw invalid();
	return merged;
}
