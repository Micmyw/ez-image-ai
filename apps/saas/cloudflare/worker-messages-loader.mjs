import { gzipSync } from "node:zlib";

// The Node-compatible website Worker loads each locale module on first use.
// Keeping its dictionary compressed reduces the JS source retained by the isolate.
export default function workerMessagesLoader(source) {
	const json = JSON.stringify(JSON.parse(source));
	const encoded = gzipSync(json, { level: 9 }).toString("base64");
	return [
		'import { Buffer } from "node:buffer";',
		'import { gunzipSync } from "node:zlib";',
		`export default JSON.parse(gunzipSync(Buffer.from("${encoded}", "base64")).toString("utf8"));`,
	].join("\n");
}
