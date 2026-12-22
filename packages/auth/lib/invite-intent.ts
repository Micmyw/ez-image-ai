import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { getBaseUrl } from "@repo/utils/lib/base-url";
import { parseCookie, stringifySetCookie } from "cookie";

const lifetime = 7 * 86_400;
const browserLifetime = 400 * 86_400;
export const inviteCodePattern = /^[a-f0-9]{32}$/;

export function inviteOrigin() {
	const url = new URL(getBaseUrl(process.env.NEXT_PUBLIC_SAAS_URL, 3000));
	if (
		url.protocol !== "https:" &&
		!(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
	)
		throw new Error("INVITE_ORIGIN_CONFIGURATION_REQUIRED");
	return url.origin;
}

function cookieSettings(name: "invite" | "invite_browser") {
	const secure = inviteOrigin().startsWith("https:");
	return {
		name: `${secure ? "__Host-" : ""}ezpic_${name}`,
		secure,
		path: "/",
		httpOnly: true,
		sameSite: "lax" as const,
	};
}

function mac(value: string) {
	const secret = process.env.BETTER_AUTH_SECRET;
	if (!secret || secret.length < 32) throw new Error("INVITE_SECRET_CONFIGURATION_REQUIRED");
	return createHmac("sha256", secret).update(`invite-reward-v1:${value}`).digest("hex");
}

function valid(value: string, signature: string) {
	return (
		/^[a-f0-9]{64}$/.test(signature) &&
		timingSafeEqual(Buffer.from(mac(value)), Buffer.from(signature))
	);
}

function readBrowser(headers: Headers) {
	const cookie = parseCookie(headers.get("cookie") ?? "")[cookieSettings("invite_browser").name];
	const match = cookie?.match(/^([a-f0-9]{64})\.([a-f0-9]{64})$/);
	return match && valid(`browser:${match[1]}`, match[2]!) ? mac(`subject:${match[1]}`) : null;
}

/** Stable solely for referral abuse checks. Clearing cookies can still create a new browser. */
export function ensureInviteBrowser(headers: Headers, responseHeaders: Headers) {
	const existing = readBrowser(headers);
	if (existing) return existing;
	const nonce = randomBytes(32).toString("hex");
	responseHeaders.append(
		"Set-Cookie",
		stringifySetCookie({
			...cookieSettings("invite_browser"),
			value: `${nonce}.${mac(`browser:${nonce}`)}`,
			maxAge: browserLifetime,
		}),
	);
	return mac(`subject:${nonce}`);
}

export function readInviteIntent(headers: Headers) {
	if (!headers.get("cookie")?.includes("ezpic_invite=")) return null;
	const cookie = parseCookie(headers.get("cookie") ?? "")[cookieSettings("invite").name];
	const parts = cookie?.split(".");
	if (!parts || parts.length !== 3) return null;
	const [code = "", time = "", signature = ""] = parts;
	if (!inviteCodePattern.test(code) || !/^\d{13}$/.test(time)) return null;
	const age = Date.now() - Number(time);
	if (age < 0 || age >= lifetime * 1000) return null;
	const browserHash = readBrowser(headers);
	if (!browserHash || !valid(`intent:${browserHash}:${code}:${time}`, signature)) return null;
	return { code, clickedAt: new Date(Number(time)), browserHash };
}

export function writeInviteIntent(code: string, headers: Headers, responseHeaders: Headers) {
	if (!inviteCodePattern.test(code) || readInviteIntent(headers)) return;
	const browserHash = ensureInviteBrowser(headers, responseHeaders);
	const time = Date.now();
	responseHeaders.append(
		"Set-Cookie",
		stringifySetCookie({
			...cookieSettings("invite"),
			value: `${code}.${time}.${mac(`intent:${browserHash}:${code}:${time}`)}`,
			maxAge: lifetime,
		}),
	);
}

export function inviteCookieToClear(headers: Headers | undefined) {
	if (!headers?.get("cookie")?.includes("ezpic_invite=")) return null;
	try {
		const { name, ...settings } = cookieSettings("invite");
		return { name, options: { ...settings, maxAge: 0 } };
	} catch {
		// Invalid invite configuration must not prevent ordinary sign-in or sign-out.
		return null;
	}
}
