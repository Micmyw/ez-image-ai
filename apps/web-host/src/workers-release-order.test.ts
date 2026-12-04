import { describe, expect, it, vi } from "vitest";

import { waitForJobsDeployment } from "./workers-release-order";

const jobs = { account_id: "account-test", name: "jobs-test" };
const deployments = (versions: Array<{ version_id: string; percentage: number }>) =>
	Response.json({ success: true, result: { deployments: [{ versions }] } });
const version = (tag: string) =>
	Response.json({ success: true, result: { annotations: { "workers/tag": tag } } });

describe("website release order", () => {
	it("waits through an older version and a partial rollout until Jobs is fully active", async () => {
		const sleep = vi.fn(async () => {});
		const request = vi
			.fn()
			.mockResolvedValueOnce(deployments([{ version_id: "old", percentage: 100 }]))
			.mockResolvedValueOnce(version("old-revision"))
			.mockResolvedValueOnce(
				deployments([
					{ version_id: "new", percentage: 70 },
					{ version_id: "old", percentage: 30 },
				]),
			)
			.mockResolvedValueOnce(deployments([{ version_id: "new", percentage: 100 }]))
			.mockResolvedValueOnce(version("site-revision"));
		await expect(
			waitForJobsDeployment(jobs, "site-revision", "test-token", { request, sleep, attempts: 3 }),
		).resolves.toEqual({ id: "new", tag: "site-revision" });
		expect(sleep).toHaveBeenCalledTimes(2);
		expect(request).toHaveBeenCalledTimes(5);
	});

	it("fails closed rather than publishing against an older Jobs worker", async () => {
		const request = vi
			.fn()
			.mockResolvedValueOnce(deployments([{ version_id: "old", percentage: 100 }]))
			.mockResolvedValueOnce(version("old-revision"));
		await expect(
			waitForJobsDeployment(jobs, "site-revision", "test-token", { request, attempts: 1 }),
		).rejects.toThrow("JOBS_RELEASE_NOT_ACTIVE");
		expect(request).toHaveBeenCalledTimes(2);
	});
});
