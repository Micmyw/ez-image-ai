import assert from "node:assert/strict";
import test from "node:test";

import { shiftDate } from "../src/config.mjs";
import { photoGrowth } from "../src/photo-growth.mjs";

const site = { property: "sc-domain:ezimageai.com", brandTerms: ["ez image", "Former Name"] };
const end = "2026-03-30";
const row = (keys, clicks = 1, impressions = 20, position = 4.32) => ({
	keys,
	clicks,
	impressions,
	ctr: clicks / impressions,
	position,
});
const dates = Array.from({ length: 56 }, (_, i) => row([shiftDate(end, -i)]));

function fixture(days = dates) {
	const requests = [];
	const client = {
		async query(property, body) {
			assert.equal(property, site.property);
			assert.equal(body.dataState, "final");
			assert.equal(body.type, "web");
			assert.equal(
				body.aggregationType,
				body.dimensions.includes("page") ? "byPage" : "byProperty",
			);
			requests.push(body);
			const reports = {
				date: days,
				query: [
					row(["ezimage ai"], body.endDate === end ? 5 : 2),
					row(["ezimageai"], 0),
					row(["ez image editor ai"], 1),
				],
				"query,device": [row(["ezimageai", "DESKTOP"], 0), row(["ezimage ai", "MOBILE"], 2)],
				"query,country": [row(["ezimageai", "ind"], 0), row(["ezimage ai", "idn"], 3)],
				page: [row(["https://ezimageai.com/"], 19), row(["https://ezimageai.com/blur-image"], 0)],
				"page,query": [
					...["E-Z Image AI", "EzImg.ai", "former name", "ez pic"].map((query) =>
						row(["https://ezimageai.com/", query], 1),
					),
					row(["https://ezimageai.com/", "blur a name"], 3),
					row(["https://ezimageai.com/blur-image", "redact screenshot"], 0),
				],
			};
			const filter = body.dimensionFilterGroups?.[0].filters[0];
			if (filter) {
				assert.equal(filter.operator, "includingRegex");
				assert.equal(filter.dimension, body.dimensions[0]);
				const regex = new RegExp(filter.expression);
				if (filter.dimension === "page") {
					assert.equal(regex.test("https://ezimageai.com/image-to-image?lang=fr"), false);
					assert.equal(regex.test("https://ezimageai.com/reference-image-editor"), true);
				} else assert.equal(regex.test("ezimage ai reviews"), false);
			}
			const rows = reports[body.dimensions.join()];
			assert.ok(rows);
			return { rows, responseAggregationType: body.aggregationType };
		},
	};
	return { client, requests };
}

void test("compares adjacent Pacific windows across DST, keeping exact queries and page totals separate", async () => {
	const { client, requests } = fixture();
	const { previous, current, coveredDates } = await photoGrowth(client, site, end);
	assert.equal(coveredDates, 56);
	assert.equal(previous.startDate, "2026-02-03");
	assert.equal(previous.endDate, "2026-03-02");
	assert.equal(current.startDate, "2026-03-03");
	assert.equal(current.endDate, end);
	assert.equal(current.site.clicks, 28);
	assert.equal(previous.exact["ezimage ai"].clicks, 2);
	assert.deepEqual(current.exact["ezimage ai"], {
		clicks: 5,
		impressions: 20,
		ctrPct: 25,
		position: 4.32,
	});
	assert.equal(current.exact.ezimageai.ctrPct, 0);
	assert.equal(current.exact["ez image ai"], null);
	assert.equal(current.exact["ez image editor ai"].clicks, 1);
	assert.equal(current.breakdown.ezimageai.device.DESKTOP.clicks, 0);
	assert.equal(current.breakdown["ezimage ai"].device.MOBILE.clicks, 2);
	assert.equal(current.breakdown.ezimageai.country.IND.clicks, 0);
	assert.equal(current.breakdown["ezimage ai"].country.IDN.clicks, 3);
	assert.equal(current.breakdown["ezimage ai"].country.GBR, null);
	assert.equal(current.pages["/"].page.clicks, 19);
	assert.equal(current.pages["/"].visibleNonBrandClicks, 3);
	assert.equal(current.pages["/blur-image"].visibleNonBrandClicks, 0);
	assert.equal(current.pages["/compress-image"].visibleNonBrandClicks, null);
	assert.equal(current.pages["/reference-image-editor"].page, null);
	assert.equal(current.pages["/heic-to-jpg"].page, null);
	assert.equal(current.pages["/image-to-image"].page, null);
	assert.equal(requests.length, 11);
});

void test("rejects other properties and invalid dates before contacting the client", async () => {
	const { client, requests } = fixture();
	await assert.rejects(
		photoGrowth(client, { ...site, property: "sc-domain:example.com" }, end),
		/EzImageAI/,
	);
	await assert.rejects(photoGrowth(client, site, "2026-02-30"), /YYYY-MM-DD/);
	assert.equal(requests.length, 0);
});

void test("does not attribute missing, duplicate or unfinalized site dates to zero traffic", async () => {
	for (const days of [dates.slice(1), dates.slice(0, 55), [...dates.slice(0, 55), dates[0]]]) {
		const { client, requests } = fixture(days);
		await assert.rejects(photoGrowth(client, site, end), /finalized/);
		assert.equal(requests.length, 1);
	}
});

void test("rejects wrong aggregation or API row truncation", async () => {
	for (const response of [
		{ rows: dates, responseAggregationType: "byPage" },
		{ rows: Array(25000).fill(dates[0]) },
	]) {
		await assert.rejects(photoGrowth({ query: async () => response }, site, end), /Incomplete/);
	}
});
