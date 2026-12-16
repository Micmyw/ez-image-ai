import { describe, expect, it } from "vitest";

import { getJobPresentation, getJobPollingInterval } from "./job-status";
import { reconcileJobSnapshot } from "./job-status";

describe("status snapshots", () => {
	it("ignores a late old response but accepts real revocation at the same job version", () => {
		const current = {
			id: "j",
			version: 4,
			observedAt: 200,
			assets: ["a"],
		};
		expect(reconcileJobSnapshot(current, { ...current, observedAt: 100, assets: [] })).toBe(
			current,
		);
		const revoked = { ...current, observedAt: 300, assets: [] };
		expect(reconcileJobSnapshot(current, revoked)).toBe(revoked);
	});
	it("continues lightweight authorization refresh after settlement", () => {
		expect(
			getJobPollingInterval({ status: "SUCCEEDED", isDocumentVisible: true, hasReadyOutput: true }),
		).toBe(30_000);
	});
});

describe("getJobPresentation", () => {
	it("shows reference checks only before provider submission and preserves terminal results", () => {
		expect(
			getJobPresentation({ status: "DISPATCH_QUEUED", inputReferenceState: "VERIFYING" }),
		).toEqual({
			stage: "checkingReference",
			progress: null,
			terminal: false,
		});
		expect(getJobPresentation({ status: "SUCCEEDED", inputReferenceState: "EXPIRED" }).stage).toBe(
			"ready",
		);
		expect(getJobPresentation({ status: "FAILED", inputReferenceState: "VERIFYING" }).stage).toBe(
			"failed",
		);
	});
	it("shows an approved output while finalization is still running without ending polling", () => {
		expect(getJobPresentation({ status: "FINALIZING", hasReadyOutput: true })).toEqual({
			stage: "ready",
			progress: null,
			terminal: false,
		});
		expect(getJobPollingInterval({ status: "FINALIZING", isDocumentVisible: true })).toBe(2_000);
		expect(getJobPresentation({ status: "FAILED", hasReadyOutput: true }).stage).toBe("failed");
	});

	it.each([
		["RESERVED", "reserved"],
		["DISPATCH_QUEUED", "queued"],
		["SUBMITTING", "starting"],
		["PROVIDER_PENDING", "queued"],
		["PROVIDER_RUNNING", "creating"],
		["NEEDS_RECONCILIATION", "confirming"],
		["FINALIZING", "finishing"],
		["SUCCEEDED", "ready"],
		["FAILED", "failed"],
		["CANCELED", "canceled"],
	])("maps %s to the user stage %s", (status, stage) => {
		expect(getJobPresentation({ status })).toEqual({
			stage,
			progress: null,
			terminal: ["ready", "failed", "canceled"].includes(stage),
		});
	});

	it("shows a percentage only while there is real provider progress", () => {
		expect(getJobPresentation({ status: "PROVIDER_RUNNING", progress: 42 }).progress).toBe(42);
		expect(getJobPresentation({ status: "PROVIDER_RUNNING" }).progress).toBeNull();
		expect(getJobPresentation({ status: "FINALIZING", progress: 100 }).progress).toBeNull();
	});
});

describe("getJobPollingInterval", () => {
	it.each(["SUCCEEDED", "FAILED", "CANCELED"])(
		"keeps refreshing %s until all reserved credits are accounted for",
		(status) => {
			const input = {
				status,
				isDocumentVisible: true,
				credits: { creditsReserved: "5", creditsCharged: "0", creditsReleased: "0" },
			};
			expect(getJobPollingInterval(input)).toBe(2_000);
			expect(getJobPollingInterval({ ...input, isDocumentVisible: false })).toBe(15_000);
			expect(
				getJobPollingInterval({
					...input,
					credits: { ...input.credits, creditsReleased: "5" },
				}),
			).toBe(false);
			expect(
				getJobPollingInterval({
					...input,
					credits: { ...input.credits, creditsCharged: "3", creditsReleased: "2" },
				}),
			).toBe(false);
		},
	);

	it("stops polling terminal jobs and slows polling in a background tab", () => {
		expect(getJobPollingInterval({ status: "SUCCEEDED", isDocumentVisible: true })).toBe(false);
		expect(getJobPollingInterval({ status: "PROVIDER_RUNNING", isDocumentVisible: true })).toBe(
			2_000,
		);
		expect(getJobPollingInterval({ status: "PROVIDER_RUNNING", isDocumentVisible: false })).toBe(
			15_000,
		);
		expect(
			getJobPollingInterval({
				status: "FAILED",
				failureCode: "PROVIDER_POLICY_REJECTED_BILLING_PENDING",
				isDocumentVisible: true,
				credits: { creditsReserved: "5", creditsCharged: "0", creditsReleased: "0" },
			}),
		).toBe(15_000);
		expect(
			getJobPollingInterval({
				status: "FAILED",
				failureCode: "PROVIDER_POLICY_REJECTED_BILLING_PENDING",
				isDocumentVisible: true,
				credits: { creditsReserved: "0", creditsCharged: "0", creditsReleased: "0" },
			}),
		).toBe(15_000);
		expect(getJobPollingInterval({ status: "NEEDS_RECONCILIATION", isDocumentVisible: true })).toBe(
			15_000,
		);
	});
});
