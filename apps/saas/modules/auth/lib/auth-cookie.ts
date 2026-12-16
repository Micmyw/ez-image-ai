import { hasSessionCredentials } from "@repo/utils/auth-cookie";

// Use the same negative hint on the server and on initial client hydration.
// Any possible session, an RSC navigation or a private page must still resolve normally.
export function isCredentialFreePublicDocument(headers: Pick<Headers, "get" | "has">) {
	return (
		headers.has("x-next-intl-locale") && !headers.has("rsc") && !hasSessionCredentials(headers)
	);
}
