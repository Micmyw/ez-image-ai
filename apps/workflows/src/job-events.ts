import { readBoundedBody, verifyRequest } from "@repo/jobs/orchestration/auth";
import { mediaJobEventsStub, type MediaJobEventsNamespace } from "@repo/jobs/realtime/context";
import { MEDIA_JOB_EVENTS_PATH, readMediaJobHint } from "@repo/jobs/realtime/contracts";

export { MEDIA_JOB_EVENTS_PATH };

export async function handleJobEventsRequest(
	request: Request,
	environment: { MEDIA_JOB_EVENTS?: MediaJobEventsNamespace; WORKFLOWS_DISPATCH_SECRET?: string },
): Promise<Response> {
	if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
	let body: string;
	try {
		body = await readBoundedBody(request, 65_536);
	} catch {
		return new Response("Invalid body", { status: 400 });
	}
	if (
		!(await verifyRequest(
			environment.WORKFLOWS_DISPATCH_SECRET ?? "",
			request.method,
			MEDIA_JOB_EVENTS_PATH,
			body,
			request.headers,
		))
	)
		return new Response("Unauthorized", { status: 401 });
	let notification;
	try {
		const input = JSON.parse(body);
		if (
			input?.type === "image-result" &&
			typeof input.jobId === "string" &&
			/^[\w-]{1,128}$/.test(input.jobId)
		) {
			if (!environment.MEDIA_JOB_EVENTS) return new Response("Unavailable", { status: 503 });
			const result = await mediaJobEventsStub(
				environment.MEDIA_JOB_EVENTS,
				input.jobId,
			).imageResult(input.jobId, input);
			return result.receipt
				? Response.json(result.receipt, {
						status: result.status,
						headers: { "Cache-Control": "private, no-store" },
					})
				: new Response(null, { status: result.status });
		}
		if (new TextEncoder().encode(body).byteLength > 2_048)
			return new Response("Invalid notification", { status: 400 });
		notification = readMediaJobHint(input);
	} catch {
		return new Response("Invalid notification", { status: 400 });
	}
	if (!environment.MEDIA_JOB_EVENTS) return new Response("Unavailable", { status: 503 });
	const eventId = await mediaJobEventsStub(
		environment.MEDIA_JOB_EVENTS,
		notification.jobId,
	).publish(notification);
	return eventId === notification.eventId
		? Response.json({ persisted: true, eventId })
		: new Response(null, { status: 409 });
}
