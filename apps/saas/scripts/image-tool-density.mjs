// Measure the English text a visitor can read. No stemming, boosted terms or
// shortcuts through stop words. Internal editorial checks are not ranking rules.
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const topics = {
	"compress-image": [
		["image", "compress", "images", "png", "jpg"],
		["compress image", "file size", "image size", "compress images"],
		[
			"compress an image",
			"image file size",
			"compress image files",
			"compress images online",
			"image to 100",
			"compress image size",
		],
	],
	"blur-image": [
		["blur", "image", "photo", "face", "pixelate"],
		["blur image", "blur faces", "blur text", "pixelate image", "face blur"],
		[
			"blur a face",
			"blur an image",
			"blur image backgrounds",
			"blur the background",
			"blur a photo",
		],
	],
	"heic-to-jpg": [
		["heic", "jpg"],
		[
			"heic file",
			"heic files",
			"jpg file",
			"jpg files",
			"jpg converter",
			"convert heic",
			"iphone photos",
		],
		["heic to jpg", "convert heic to", "to jpg converter"],
	],
};

const grammar = new Set(
	(
		"a an the and or nor but if so yet is am are be been being was were do does did " +
		"have has had can could will would should may might must shall i me we us you he her she him they them " +
		"my your his our its their yours mine this these that those it who whom whose which what how why where when " +
		"to into from by up for as on at in onto of out over under with without off about through before after " +
		"than then until while once between within across around during both also only still more most much all " +
		"each every any some other one another same no not just there here too very again even " +
		"you'll it's that's there's you're don't can't isn't won't doesn't"
	).split(/\s+/),
);

// Every phrase starts at an actual word position. Punctuation or a block
// boundary ends a run. Keep numbers such as 1,024 and 2.6 in a single token.
export function measureCopy(text) {
	const runs = text
		.normalize("NFKC")
		.toLowerCase()
		.replaceAll("’", "'")
		.replace(/(?<=\d),(?=\d{3}\b)/g, "")
		.split(/[\t\n\r!?;:|…—–/→()·×&]+|[,.](?!\d)/u)
		.map((part) => part.match(/[a-z][a-z0-9]*(?:'[a-z]+)*|\d+(?:\.\d+)*/g) ?? []);
	const words = runs.reduce((sum, run) => sum + run.length, 0);
	const lists = [new Map(), new Map(), new Map()];
	let offset = 0;
	for (const run of runs) {
		for (let i = 0; i < run.length; i++, offset++) {
			const quarter = Math.floor((offset * 4) / words);
			for (let n = 1; n <= 3 && i + n <= run.length; n++) {
				const phrase = run.slice(i, i + n).join(" ");
				const map = lists[n - 1];
				const item = map.get(phrase) ?? { phrase, count: 0, quarters: [0, 0, 0, 0] };
				item.count++;
				item.quarters[quarter]++;
				map.set(phrase, item);
			}
		}
	}
	const grams = lists.map((list, n) => {
		const rows = [...list.values()].sort(
			(a, b) => b.count - a.count || a.phrase.localeCompare(b.phrase, "en"),
		);
		let rawRank = 0,
			topicRank = 0,
			matched = 0,
			previous = 0;
		return rows.map((item, i) => {
			if (rows[i - 1]?.count !== item.count) rawRank = i + 1;
			// Retain two meaningful words in a phrase, including their connector
			// (e.g. "blur a face"). The unfiltered list remains available.
			const meaningful =
				item.phrase.split(" ").filter((word) => !grammar.has(word)).length >= Math.min(n + 1, 2);
			if (meaningful) {
				matched++;
				if (previous !== item.count) topicRank = matched;
				previous = item.count;
			}
			return {
				...item,
				percent: Number(((100 * item.count) / words).toFixed(3)),
				rawRank,
				topicRank: meaningful ? topicRank : null,
			};
		});
	});
	return { words, grams };
}

export function auditCopy(slug, samples) {
	const focus = topics[slug];
	const primary = slug.replaceAll("-", " ");
	const scopes = {};
	const findings = [];
	for (const [key, text] of Object.entries(samples)) {
		const { words, grams } = measureCopy(text);
		const head = grams[primary.split(" ").length - 1].find((row) => row.phrase === primary);
		const groups = grams.map((rows, i) => {
			const top = rows.filter((row) => row.topicRank !== null);
			const best = top.find((row) => focus[i].includes(row.phrase));
			if (!best || best.topicRank > 3 || best.count < 3)
				findings.push(
					key + " lacks a repeated topical " + (i + 1) + "-gram in the first three ranks",
				);
			return {
				raw: rows.slice(0, 15),
				topics: top.slice(0, 15),
				targets: rows.filter((row) => focus[i].includes(row.phrase)),
			};
		});
		if (words < 1200 || words > 1600) findings.push(key + " has " + words + " words");
		if (!head?.topicRank || head.topicRank > 3)
			findings.push(key + " does not rank " + primary + " among the first three topic ranks");
		if (!head || head.quarters.includes(0) || Math.max(...head.quarters) > head.count / 2)
			findings.push(key + " has missing or clustered mentions of " + primary);
		scopes[key] = { words, primary: head, groups };
	}
	return { slug, scopes, findings };
}

async function readPage(page, slug) {
	const response = await page.goto("/" + slug, { waitUntil: "domcontentloaded" });
	if (!response?.ok() || new URL(page.url()).pathname !== "/" + slug)
		throw new Error("Cannot read " + slug);
	await page.locator("#tool fieldset:enabled").first().waitFor();
	return page.evaluate(() => {
		const main = document.querySelector("main");
		const initialMain = main.innerText;
		const initialPage = document.body.innerText;
		for (const question of main.querySelectorAll("details")) question.open = true;
		return { initialMain, initialPage, main: main.innerText, page: document.body.innerText };
	});
}

async function main() {
	const { values } = parseArgs({
		options: {
			origin: { type: "string", default: "http://127.0.0.1:3000" },
			out: { type: "string" },
			check: { type: "boolean" },
		},
	});
	const base = new URL(values.origin);
	if (
		!["localhost", "127.0.0.1", "[::1]"].includes(base.hostname) ||
		!["http:", "https:"].includes(base.protocol)
	)
		throw new Error("Use a local preview origin.");
	const { chromium } = await import("@playwright/test");
	const browser = await chromium.launch();
	try {
		const context = await browser.newContext({
			baseURL: base.origin,
			viewport: { width: 1440, height: 900 },
		});
		await context.addCookies([
			{ name: "consent", value: "false", url: base.origin },
			{ name: "consent_version", value: "2", url: base.origin },
		]);
		await context.route(/^https?:/, (route) =>
			new URL(route.request().url()).origin === base.origin ? route.continue() : route.abort(),
		);
		const page = await context.newPage();
		const reports = [];
		for (const slug of Object.keys(topics)) {
			const samples = await readPage(page, slug);
			const report = auditCopy(slug, samples);
			reports.push({ ...report, samples });
			console.log("/" + slug);
			for (const [key, scope] of Object.entries(report.scopes)) {
				console.log(
					"  " +
						key +
						" · " +
						scope.words +
						" words · " +
						scope.groups
							.map((group) =>
								group.topics
									.slice(0, 3)
									.map((row) => row.phrase + " " + row.percent + "%")
									.join(", "),
							)
							.join(" | "),
				);
			}
			for (const finding of report.findings) console.warn("  Review " + finding);
			if (values.check && report.findings.length) process.exitCode = 1;
		}
		if (values.out) await writeFile(values.out, JSON.stringify(reports, null, 2) + "\n");
	} finally {
		await browser.close();
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
