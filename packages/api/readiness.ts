import {
	assertWorkflowsConfiguration,
	launchControlFailureField,
	serverEnvironmentFailureField,
	validateEzPicLaunchEnvironment,
	validateServerEnvironment,
} from "@repo/config/server";
import { getSnapshotReader } from "@repo/database/client";
import { logger } from "@repo/logs";
import { checkStorageMetadataAccess } from "@repo/storage";
import { hasSessionCredentials } from "@repo/utils/auth-cookie";
import type { Context } from "hono";

// All five checks run for both public and administrator requests. Only a
// verified administrator can see the per-check results.
export async function readiness(c: Context) {
	const checks = await Promise.allSettled([
		Promise.resolve().then(() =>
			validateServerEnvironment(process.env, { requireProviderCredentials: false }),
		),
		getSnapshotReader().$queryRaw`SELECT 1 AS "ready"`,
		checkStorageMetadataAccess(),
		Promise.resolve().then(() => assertWorkflowsConfiguration(process.env)),
		Promise.resolve().then(() => assertEzPicLaunchReadinessEnvironment()),
	]);
	const ready = checks.every((check) => check.status === "fulfilled");
	if (checks[0].status === "rejected") {
		logger.warn("readiness.configuration.failed", {
			field: serverEnvironmentFailureField(checks[0].reason),
		});
	} else if (checks[4].status === "rejected") {
		logger.warn("readiness.launch.failed", {
			field: launchControlFailureField(checks[4].reason),
		});
	}
	c.header("Cache-Control", "private, no-store");
	const isAdmin = await isReadinessAdmin(c.req.raw.headers);
	return c.json(
		{
			status: ready ? "ready" : "not_ready",
			...(isAdmin
				? {
						checks: ["configuration", "database", "storage", "workflows", "launch"].map(
							(name, index) => ({
								name,
								ok: checks[index]?.status === "fulfilled",
								error: checks[index]?.status === "rejected" ? "Readiness check failed" : undefined,
							}),
						),
					}
				: {}),
		},
		ready ? 200 : 503,
	);
}

async function isReadinessAdmin(headers: Headers) {
	if (!hasSessionCredentials(headers)) return false;
	const { auth } = await import("@repo/auth");
	const session = await auth.api.getSession({ headers, query: { disableCookieCache: true } });
	return session?.user.role === "admin" && !session.user.isAnonymous;
}

function assertEzPicLaunchReadinessEnvironment(): void {
	if (process.env.NODE_ENV === "production") {
		validateEzPicLaunchEnvironment(process.env, { requireProviderCredentials: false });
	}
}
