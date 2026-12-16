import assert from "node:assert/strict";
/** Offline assertions over the actual runtime driver's eight current workflow runs.
 * Reject missing traces rather than interpreting them as zero scanner calls.
 * This command performs no network requests or database/storage writes.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const dir = path.resolve(
	process.argv[2] ?? fileURLToPath(new URL("../../../.cache/first-image/", import.meta.url)),
);
function blocks(log) {
	const rows = [];
	for (const match of log.matchAll(/^([a-zA-Z][\w.-]+) \{\r?\n([\s\S]*?)^\}/gm)) {
		const row = { tag: match[1] };
		for (const field of match[2].matchAll(
			/^\s+(\w+): (?:'([^']*)'|"([^"]*)"|(-?\d+(?:\.\d+)?)|(null)|(true|false)),?\r?$/gm,
		))
			row[field[1]] =
				field[2] ??
				field[3] ??
				(field[4] !== undefined ? Number(field[4]) : field[5] ? null : field[6] === "true");
		rows.push(row);
	}
	return rows;
}
const samples = [];
let harness;
for (const busy of ["idle", "busy"])
	for (const review of ["immediate", "delayed"])
		for (const mode of ["poll", "callback"]) {
			const label = `${mode}-${busy}-${review}-rpc`;
			const data = JSON.parse(fs.readFileSync(path.join(dir, `${label}.json`), "utf8"));
			const log = fs.readFileSync(path.join(dir, `${label}.log`), "utf8");
			const { job, observations, browserTimes, artifactSha256, harnessSources } = data;
			assert.equal(data.label, label);
			assert.equal(data.concurrency, 1);
			assert.equal(data.maintenanceBusy, busy === "busy");
			assert.equal(data.imageCallbacks, mode === "callback");
			assert.equal(data.browser.mode, "minimal-preview-polling");
			assert.equal(data.browser.pollIntervalMs, 250);
			assert.deepEqual(data.measurementModes, {
				inputReviewMode: "submit-time",
				admissionDispatchMode: "await-dispatch",
			});
			const delay = review === "immediate" ? 0 : 3500;
			assert.deepEqual(data.fixtureTiming, {
				processingClockVersion: 1,
				promptReviewDelayMs: 100,
				reviewDelayMs: delay,
				generationDelayMs: 1500,
				callbackDelayMs: 0,
				generationResponseDelayMs: 0,
			});
			assert.match(artifactSha256, /^[a-f0-9]{64}$/);
			assert(harnessSources.length > 0);
			for (const source of harnessSources) assert.match(source.sha256, /^[a-f0-9]{64}$/);
			harness ??= { artifactSha256, harnessSources };
			assert.deepEqual(
				{ artifactSha256, harnessSources },
				harness,
				label + " mixed runtime or driver",
			);
			assert.equal(data.summary.allSucceeded, true);
			assert.deepEqual(data.backgroundErrors, []);
			assert.deepEqual(data.errors, []);
			assert.equal(data.scanner, "not scheduled");
			assert.equal(job.status, "SUCCEEDED");
			assert.equal(job.attempts, 1);
			assert.equal(job.settlement, "5");
			assert.equal(browserTimes.intersectsViewport, true);
			assert.equal(browserTimes.naturalWidth, data.outputFixture.width);
			assert.equal(browserTimes.naturalHeight, data.outputFixture.height);
			assert.equal(data.ledger.length, 2);
			for (const type of ["RESERVE", "SETTLE"]) {
				const entry = data.ledger.find((row) => row.type === type);
				assert.equal(entry?.amount, "5");
				assert(entry.referenceKey.includes(job.id));
			}
			const tasks = blocks(log).filter((row) => row.tag === "media.task.started");
			assert.equal(
				tasks.length,
				log.match(/^media\.task\.started /gm)?.length,
				label + " incomplete trace",
			);
			assert(tasks.every((row) => row.taskId && Number.isFinite(row.startedAt)));
			const scans = tasks.filter((row) => row.taskId === "media-deliver-outbox").length;
			assert.equal(scans, 0, label + " global scan entered normal path");
			const dispatch = tasks.find(
				(row) => row.taskId.startsWith("media-dispatch-image-") && row.jobId === job.id,
			);
			assert.equal(dispatch?.parentTaskId, "media-execute-event");
			assert(
				tasks.some(
					(row) =>
						row.taskId === "media-execute-event" && row.outboxEventId === dispatch.outboxEventId,
				),
			);
			for (const assetId of [job.inputAssetId, job.outputAssetId])
				assert(
					tasks.some((row) => row.taskId === "media-verify-upload" && row.assetId === assetId),
					label + " missing review",
				);
			for (const task of ["media-finalize-generation", "media-settle-generation"])
				assert(
					tasks.some((row) => row.taskId === task && row.jobId === job.id),
					label + " missing " + task,
				);
			const events = (stage) => observations.filter((row) => row.stage === stage);
			assert.equal(events("maintenance.released").length, Number(data.maintenanceBusy));
			if (data.maintenanceBusy) assert.equal(events("maintenance.released")[0].status, 200);
			assert.equal(events("kie.accepted").length, 1);
			const kie = events("kie.accepted")[0];
			const complete = events("kie.completed").find((row) => row.id === kie.id);
			assert.equal(kie.readyAt - kie.at, 1500);
			assert.equal(events("seeapi.submit").length, 2);
			const callbacks = events("seeapi.callback.returned");
			if (!data.imageCallbacks) assert.equal(callbacks.length, 0);
			for (const role of ["input", "output"]) {
				const submission = events("seeapi.submit").find((row) => row.role === role);
				assert.equal(submission.readyAt - submission.at, delay);
				if (data.imageCallbacks)
					assert(callbacks.some((row) => row.id === submission.id && row.status === 202));
				if (delay)
					assert(events("seeapi.query").some((row) => row.id === submission.id && row.done));
			}
			const { click, received, decoded, visible } = browserTimes;
			assert([click, kie.at, complete.at, received, decoded, visible].every(Number.isFinite));
			assert(click <= kie.at && kie.at <= complete.at && received <= decoded && decoded <= visible);
			const storage = {};
			for (const { method } of events("storage.http")) storage[method] = (storage[method] ?? 0) + 1;
			samples.push({
				label,
				jobId: job.id,
				globalScans: scans,
				storage,
				clickToKieAccepted: kie.at - click,
				kieCompleteToVisible: visible - complete.at,
				clickToVisible: visible - click,
				receivedToVisible: visible - received,
				modelQueries: events("kie.query").length,
				reviewQueries: events("seeapi.query").length,
				modelSubmissions: events("kie.accepted").length,
				reviewSubmissions: events("seeapi.submit").length,
				settlements: data.ledger.filter((row) => row.type === "SETTLE").length,
			});
		}
assert.equal(new Set(samples.map((row) => row.jobId)).size, 8);
fs.writeFileSync(
	path.join(dir, "matrix-summary.json"),
	JSON.stringify(
		{
			boundary:
				"Local workerd Workflow/DO, PostgreSQL, MinIO, protected oRPC and minimal Chromium preview at 250ms. Fixed-time supplier fixtures. Review callbacks or authenticated polling. One sample per cell, milliseconds.",
			...harness,
			samples,
		},
		null,
		2,
	),
);
for (const sample of samples) console.log(JSON.stringify(sample));
