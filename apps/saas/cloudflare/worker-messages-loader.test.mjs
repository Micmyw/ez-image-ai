import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import workerMessagesLoader from "./worker-messages-loader.mjs";

await test("the compact Worker dictionaries retain every localized message", async () => {
	for (const locale of ["en", "de", "es", "fr"]) {
		for (const name of ["saas", "marketing"]) {
			const source = await readFile(
				new URL(`../../../packages/i18n/translations/${locale}/${name}.json`, import.meta.url),
				"utf8",
			);
			const original = JSON.parse(source);
			const moduleSource = workerMessagesLoader(source);
			const { default: messages } = await import(
				`data:text/javascript,${encodeURIComponent(moduleSource)}`
			);
			assert.deepEqual(messages, original);
			assert(Buffer.byteLength(moduleSource) < Buffer.byteLength(JSON.stringify(original)));
		}
	}
});
