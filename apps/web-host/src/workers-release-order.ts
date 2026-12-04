interface WorkerReleaseTarget {
	account_id: string;
	name: string;
}

async function readWorker<T>(
	target: WorkerReleaseTarget,
	suffix: string,
	token: string,
	request: typeof fetch,
): Promise<T> {
	const response = await request(
		`https://api.cloudflare.com/client/v4/accounts/${target.account_id}/workers/scripts/${encodeURIComponent(target.name)}/${suffix}`,
		{ headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) },
	);
	if (!response.ok) throw new Error(`DEPLOYMENT_VERIFICATION_API_FAILED: ${response.status}`);
	const body = (await response.json()) as { success: boolean; result: T };
	if (!body.success) throw new Error("DEPLOYMENT_VERIFICATION_API_FAILED");
	return body.result;
}

export async function readFullWorkerDeployment(
	target: WorkerReleaseTarget,
	token: string,
	request: typeof fetch = fetch,
) {
	const current = await readWorker<{
		deployments?: Array<{ versions?: Array<{ version_id: string; percentage: number }> }>;
	}>(target, "deployments", token, request);
	const versions = current.deployments?.[0]?.versions;
	if (versions?.length !== 1 || versions[0].percentage !== 100) return null;
	const { version_id: id } = versions[0];
	const details = await readWorker<{ annotations?: Record<string, string> }>(
		target,
		`versions/${encodeURIComponent(id)}`,
		token,
		request,
	);
	return { id, tag: details.annotations?.["workers/tag"] };
}

/** The site may enqueue a newly eligible model as soon as its traffic switches. */
export async function waitForJobsDeployment(
	target: WorkerReleaseTarget,
	sha: string,
	token: string,
	options: {
		request?: typeof fetch;
		sleep?: (milliseconds: number) => Promise<void>;
		attempts?: number;
	} = {},
) {
	const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const attempts = options.attempts ?? 16;
	for (let i = 0; i < attempts; i++) {
		const live = await readFullWorkerDeployment(target, token, options.request);
		if (live?.tag === sha) return live;
		if (i < attempts - 1) await sleep(12_000);
	}
	throw new Error(`JOBS_RELEASE_NOT_ACTIVE: ${target.name}`);
}
