// node tooling/gsc/src/photo-growth.mjs --end YYYY-MM-DD
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { aggregate } from "./analyze.mjs";
import { assertDate, loadConfig, selectSite, shiftDate } from "./config.mjs";
import { createClient, queryAll } from "./google.mjs";

const property = "sc-domain:ezimageai.com";
const origin = "https://ezimageai.com";
const terms = ["ezimage ai", "ezimageai", "ez image ai", "ez image editor ai"];
const paths = [
	"/",
	"/image-to-image",
	"/reference-image-editor",
	"/compress-image",
	"/heic-to-jpg",
	"/blur-image",
];
const normalize = (value) =>
	value
		.normalize("NFKC")
		.toLowerCase()
		.replace(/[\s\p{P}]+/gu, "");
const keyed = (keys, read) => Object.fromEntries(keys.map((key) => [key, read(key)]));

function metrics(row) {
	if (!row) return null;
	const { clicks, impressions, ctr, position } = row;
	return {
		clicks,
		impressions,
		ctrPct: impressions ? Number((ctr * 100).toFixed(2)) : null,
		position: impressions ? Number(position.toFixed(2)) : null,
	};
}

export async function photoGrowth(client, site, end) {
	if (site.property !== property) throw new Error("Expected the EzImageAI domain property.");
	const start = shiftDate(assertDate(end), -55);
	const brands = [
		...new Set(["ezimage", "ezimg", "ezpic", ...site.brandTerms.map(normalize)].filter(Boolean)),
	];
	async function read(range, dimensions, filter) {
		// GSC requires page aggregation when grouping or filtering by page.
		const aggregationType = dimensions.includes("page") ? "byPage" : "byProperty";
		const { rows, aggregation, hitRowCap } = await queryAll(client, property, {
			...range,
			type: "web",
			dataState: "final",
			dimensions,
			aggregationType,
			...(filter && { dimensionFilterGroups: [{ filters: [filter] }] }),
		});
		if (
			hitRowCap ||
			(aggregation && aggregation !== aggregationType) ||
			rows.some(
				(row) =>
					row.keys.length !== dimensions.length || row.keys.some((key) => typeof key !== "string"),
			)
		)
			throw new Error(`Incomplete or unexpected GSC report for ${dimensions.join("/")}`);
		return rows;
	}
	const days = await read({ startDate: start, endDate: end }, ["date"]);
	const dates = new Set(days.map((row) => row.keys[0]));
	if (!dates.has(end)) throw new Error(`No finalized Web data for the end date ${end}.`);
	const missing = Array.from({ length: 56 }, (_, index) => shiftDate(start, index)).filter(
		(date) => !dates.has(date),
	);
	if (missing.length || days.length !== 56)
		throw new Error(
			`Expected 56 distinct finalized Web dates. Missing or duplicate dates: ${missing.join(", ")}`,
		);

	async function windowEnding(endDate) {
		const range = { startDate: shiftDate(endDate, -27), endDate };
		const query = {
			dimension: "query",
			operator: "includingRegex",
			expression: `^(${terms.join("|")})$`,
		};
		const page = {
			dimension: "page",
			operator: "includingRegex",
			expression: `^https://ezimageai[.]com(${paths.join("|")})$`,
		};
		const queries = await read(range, ["query"], query);
		const devices = await read(range, ["query", "device"], query);
		const countries = await read(range, ["query", "country"], query);
		const pages = await read(range, ["page"], page);
		const visible = await read(range, ["page", "query"], page);
		const split = (rows, term, keys) =>
			keyed(keys, (key) =>
				metrics(
					rows.find(({ keys: [name, group] }) => name === term && group.toUpperCase() === key),
				),
			);
		return {
			...range,
			site: metrics(
				aggregate(days.filter(({ keys: [date] }) => date >= range.startDate && date <= endDate)),
			),
			exact: keyed(terms, (term) => metrics(queries.find((row) => row.keys[0] === term))),
			breakdown: keyed(terms.slice(0, 2), (term) => ({
				device: split(devices, term, ["MOBILE", "DESKTOP", "TABLET"]),
				country: split(countries, term, ["USA", "IND", "IDN", "GBR"]),
			})),
			pages: keyed(paths, (path) => {
				const url = origin + path;
				const rows = visible.filter((row) => row.keys[0] === url);
				const nonBrand = rows.filter(({ keys: [, name] }) => {
					const normalized = normalize(name);
					return !brands.some((brand) => normalized.includes(brand));
				});
				return {
					page: metrics(pages.find((row) => row.keys[0] === url)),
					visibleQueryRows: rows.length,
					visibleNonBrandClicks: rows.length
						? nonBrand.reduce((n, row) => n + row.clicks, 0)
						: null,
				};
			}),
		};
	}
	return {
		property,
		type: "web",
		dataState: "final",
		timeZone: "America/Los_Angeles",
		coveredDates: days.length,
		brandFragments: brands,
		notes: [
			"站点和精确搜索词按资源统计，页面按英文规范地址独立统计。缺少报告行时用 null，不能按零处理。",
			"可见查询不含匿名词，Google 可能只返回部分行。去空格和标点后按品牌片段近似排除，可能误排或漏排。各页、各词不能相加作为全站总数。",
		],
		previous: await windowEnding(shiftDate(end, -28)),
		current: await windowEnding(end),
	};
}

async function main() {
	const { values } = parseArgs({ options: { end: { type: "string" } } });
	const end = assertDate(values.end);
	const config = await loadConfig();
	const site = selectSite(config, property);
	console.log(JSON.stringify(await photoGrowth(await createClient(config), site, end)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
	main().catch((error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
