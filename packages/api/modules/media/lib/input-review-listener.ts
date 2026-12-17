import { inputReviewSignal } from "@repo/jobs/realtime/context";

export function pauseReview(ms: number, signal?: AbortSignal) {
	if (signal?.aborted || ms <= 0) return;
	return new Promise<void>((resolve) => {
		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

// Only a pending, owner-bound SQL read opens a private listener. A close, a
// lost connection and an early commit all mean exactly one thing: re-read.
export async function listenForReview(
	assetId: string,
	signal?: AbortSignal,
	handshakeMs?: 500 | 1_000,
) {
	const response = await inputReviewSignal(assetId, "GET", signal, handshakeMs);
	if (response?.status === 204) return { signal: AbortSignal.abort() };
	const socket = (response as { webSocket?: WebSocket & { accept(): void } } | null)?.webSocket;
	if (response?.status !== 101 || !socket) return;
	const wake = new AbortController();
	const notify = () => wake.abort();
	socket.addEventListener("close", notify, { once: true });
	socket.addEventListener("error", notify, { once: true });
	try {
		socket.accept();
		return {
			signal: signal ? AbortSignal.any([signal, wake.signal]) : wake.signal,
			socket,
		};
	} catch {
		// A failed upgrade must not change the outcome of the upload.
		return;
	}
}

// The editor may submit while PENDING. A socket shortens the wait, but
// cannot remove the recovery read. Slow reviews use the editor's 5s backoff.
export async function waitForReferenceChange<T extends { status: string } | null>(
	reference: { assetId: string; createdAt: string },
	initial: T,
	read: () => Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	const started = Date.now();
	// A cold listener has up to one second inside the first two-second wait.
	const listener = await listenForReview(reference.assetId, signal, 1_000);
	if (!listener) {
		signal?.throwIfAborted();
		return initial;
	}
	try {
		const interval = started - Date.parse(reference.createdAt) >= 20_000 ? 5_000 : 2_000;
		const deadline = started + 10_000;
		let result = initial;
		// Anchor reads to the request. SQL time must not cut off the last
		// notification window or force catch-up reads after a missed interval.
		for (let next = started + interval; next <= deadline; next += interval) {
			const delay = next - Date.now();
			if (delay < 0) continue;
			await pauseReview(delay, listener.signal);
			signal?.throwIfAborted();
			const signalled = listener.signal.aborted;
			result = await read();
			signal?.throwIfAborted();
			if (result?.status !== "PENDING" || signalled) return result;
		}
		// A commit can race the final in-flight SQL snapshot.
		return listener.signal.aborted ? read() : result;
	} finally {
		listener.socket?.close(1000);
	}
}
