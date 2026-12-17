import assert from "node:assert/strict";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { getBotType } from "next/dist/shared/lib/router/utils/is-bot.js";

import { SHOWCASE_ITEMS } from "../modules/landing/lib/showcase-items.ts";
import {
	documentHeaders,
	editorDocumentGroup,
	editorDocumentPath,
	editorDocumentPrefix,
} from "./public-metadata-paths.mjs";
import { assets, createWebsiteRuntime } from "./website-runtime.mjs";

const agents = ["Mozilla/5.0", "Googlebot", "Twitterbot/1.0"];
const choices = {
	undecided: "",
	accepted: "consent=true; consent_version=2",
	declined: "consent=false",
};
export const editorDocumentCount = 72 + SHOWCASE_ITEMS.length * agents.length;

// No request-derived content is ever used to build a shared document. Render only
// explicit navigation URLs with empty credentials, disabled billing and no network.
export function* documentVariants() {
	for (const pathname of ["/", "/create"]) {
		for (const lang of ["en", "de", "es", "fr"]) {
			const endpoint = pathname + (lang === "en" ? "" : `?lang=${lang}`);
			for (const [consent, cookie] of Object.entries(choices)) {
				for (const agent of agents) {
					const bot = getBotType(agent) ?? "browser";
					const variant = {
						endpoint,
						canonical: endpoint,
						lang,
						consent,
						bot,
						cookie,
						agent,
						group: editorDocumentGroup(pathname),
						filename: editorDocumentPath({ path: pathname, lang, consent, bot }),
					};
					yield variant;
					// These URLs render different prompts even before hydration. Only
					// bake the public keys from the same catalog as the prompt selector.
					if (pathname === "/create" && lang === "en" && consent === "undecided") {
						for (const { key } of SHOWCASE_ITEMS) {
							assert.match(key, /^[a-zA-Z0-9_-]+$/);
							yield {
								...variant,
								endpoint: `/create?example=${key}`,
								filename: editorDocumentPath({ path: pathname, lang, consent, bot, example: key }),
							};
						}
					}
				}
			}
		}
	}
}

export async function editorBuildOrigin() {
	const robots = await readFile(path.join(assets, "robots.txt"), "utf8");
	const origin = new URL(robots.match(/^Sitemap:\s+(\S+)\s*$/m)?.[1]).origin;
	assert.match(origin, /^https?:\/\//);
	return origin;
}

export function verifyEditorDocument({ response, body }, entry, origin) {
	const { headers } = response;
	assert.equal(headers.get("content-type"), "text/html; charset=utf-8");
	assert.equal(headers.get("cache-control"), "private, no-store");
	assert.equal(headers.get("cdn-cache-control"), "no-store");
	for (const name of ["set-cookie", "x-robots-tag", "location", "content-range"])
		assert.equal(headers.has(name), false, name);
	assert.match(headers.get("content-security-policy") ?? "", /default-src 'self'/);
	assert.equal(headers.get("x-frame-options"), "DENY");
	assert.equal(headers.get("x-content-type-options"), "nosniff");
	assert.ok(Buffer.byteLength(body) < 2_000_000);
	assert.ok(
		body.startsWith(`<!DOCTYPE html><html lang="${entry.lang}"`) && body.endsWith("</html>"),
		entry.filename,
	);
	assert.match(body, /<section\b[^>]*\bid="image-editor"/);
	assert.ok(body.includes(String.raw`\"initialNoSession\":true`), entry.filename);
	assert.ok(
		body.includes(String.raw`\"initialConsentStatus\":\"${entry.consent}\"`),
		entry.filename,
	);
	assert.doesNotMatch(
		body,
		/artifact-smoke-only-|artifact_callback_only_|NEXT_REDIRECT|NEXT_HTTP_ERROR_FALLBACK/,
	);
	assert.match(body, /<meta\b(?=[^>]*\bname="robots")(?=[^>]*\bcontent="index,\s*follow")[^>]*>/);
	const canonical = body.match(/<link\b(?=[^>]*\brel="canonical")[^>]*\bhref="([^"]+)"/)?.[1];
	assert.equal(new URL(canonical).href, new URL(entry.canonical, origin).href);
	return Object.fromEntries(
		documentHeaders.flatMap((name) => {
			const value = headers.get(name);
			if (value === null) return [];
			assert(!/[\r\n]/.test(value) && value.length < 1900, name);
			return [[name, value]];
		}),
	);
}

export async function stageEditorDocuments(canonicalOrigin) {
	const origin = await editorBuildOrigin();
	if (canonicalOrigin) assert.equal(origin, new URL(canonicalOrigin).origin);
	const { runtime, blockedOutboundOrigins, requestDocument } = await createWebsiteRuntime({
		origin,
	});
	const documents = new Map();
	// Preload links belong to the page that uses them. A homepage illustration
	// must not trigger a download on /create.
	const pageHeaders = new Map();
	let sharedHeaders;
	try {
		for (const entry of documentVariants()) {
			const document = await requestDocument(entry.endpoint, {
				headers: {
					"user-agent": entry.agent,
					cookie: entry.cookie,
					"cache-control": "no-cache",
				},
			});
			assert.equal(document.response.headers.get("x-edge-cache"), "MISS", entry.filename);
			const headers = verifyEditorDocument(document, entry, origin);
			if (!pageHeaders.has(entry.group)) {
				const { link: _preloads, ...common } = headers;
				sharedHeaders ??= common;
				assert.deepEqual(common, sharedHeaders, entry.filename);
				pageHeaders.set(entry.group, headers);
			} else assert.deepEqual(headers, pageHeaders.get(entry.group), entry.filename);
			assert(!documents.has(entry.filename));
			documents.set(entry.filename, document.body);
		}
		assert.deepEqual(blockedOutboundOrigins, []);
	} finally {
		await runtime.dispose();
	}
	assert.equal(documents.size, editorDocumentCount);
	// A fresh OpenNext asset directory is mandatory. Never inherit old HTML.
	await mkdir(path.join(assets, editorDocumentPrefix));
	for (const [filename, body] of documents)
		await writeFile(path.join(assets, filename), body, { flag: "wx" });
	const rules = [...pageHeaders].flatMap(([group, headers]) => [
		`${group}*`,
		"  Content-Type: application/octet-stream",
		"  X-Robots-Tag: noindex",
		`  X-Editor-Origin: ${origin}`,
		...Object.entries(headers).map(([name, value]) => `  ${name}: ${value}`),
	]);
	await appendFile(path.join(assets, "_headers"), "\n" + rules.join("\n") + "\n");
	console.log(`Staged ${documents.size} anonymous editor documents from the local Worker.`);
}
