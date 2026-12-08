import { POST as handleRpc } from "../../../../../api/[[...rest]]/route";

/** The browser sends its path-scoped claim cookie only to this submission.
 * Dispatch in-process through the normal RPC auth, origin and admission middleware. */
export function POST(request: Request) {
	const url = new URL(request.url);
	url.pathname = "/api/rpc/media/submitGuestGeneration";
	return handleRpc(new Request(url, request));
}
