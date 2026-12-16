import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const BROWSER_COOKIE = /^([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/;
const production = () => process.env.NODE_ENV === "production";
const cookieName = () => (production() ? "__Host-ezpic_guest" : "ezpic_guest");

function signingSecret(): string {
	const secret = process.env.BETTER_AUTH_SECRET;
	if (!secret || secret.length < 32) throw new Error("GUEST_BROWSER_CONFIGURATION_REQUIRED");
	return secret;
}

function signature(id: string): string {
	return createHmac("sha256", signingSecret()).update(`guest-browser-v1:${id}`).digest("base64url");
}

function browserHash(id: string): string {
	return createHash("sha256").update(`guest-browser-v1:${id}`).digest("hex");
}

export function readGuestBrowserSubject(headers: Headers): string | null {
	const prefix = `${cookieName()}=`;
	const cookie = headers
		.get("cookie")
		?.split(";")
		.find((item) => item.trimStart().startsWith(prefix));
	if (!cookie) return null;
	const match = BROWSER_COOKIE.exec(cookie.trim().slice(prefix.length));
	if (!match) return null;
	const id = match[1]!;
	const supplied = match[2]!;
	const expected = signature(id);
	return timingSafeEqual(Buffer.from(expected), Buffer.from(supplied)) ? browserHash(id) : null;
}

/** The identifier is opaque and HttpOnly; resetting browser storage can create a new identity. */
export function ensureGuestBrowserSubject(headers: Headers, responseHeaders?: Headers): string {
	const existing = readGuestBrowserSubject(headers);
	if (existing) return existing;
	if (!responseHeaders) throw new Error("GUEST_BROWSER_COOKIE_REQUIRED");
	const id = randomBytes(32).toString("base64url");
	responseHeaders.append(
		"Set-Cookie",
		`${cookieName()}=${id}.${signature(id)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000${production() ? "; Secure" : ""}`,
	);
	return browserHash(id);
}

export function guestUploadIdentity(subjectHash: string, requestId: string) {
	const secret = signingSecret();
	const derive = (purpose: string) =>
		createHmac("sha256", secret)
			.update(`guest-upload-v2:${purpose}:${subjectHash}:${requestId}`)
			.digest("hex");
	return {
		ownerId: `guest_upload_${derive("owner")}`,
		assetId: `asset_${derive("asset").slice(0, 32)}`,
		sessionId: derive("session"),
		completionTokenHash: derive("completion"),
		get objectNonce() {
			return derive("object");
		},
		get stagingNonce() {
			return derive("staging");
		},
	};
}
