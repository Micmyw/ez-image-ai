import { currentRemoteMediaTransport } from "@repo/storage/lib/remote-media-runtime";

import { serveMagiClip } from "../../../../../modules/magi-2/clips.server";

export function GET(request: Request) {
	return serveMagiClip(request, currentRemoteMediaTransport()?.privateBucket);
}

export const HEAD = GET;
