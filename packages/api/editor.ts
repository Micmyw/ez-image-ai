import { createApiTransport, handleApiProcedure } from "./http";

// Auth and upload boundaries are shared by both entry points.
export const editor = createApiTransport("editor").use("*", handleApiProcedure);
