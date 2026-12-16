import { isIP, type LookupFunction } from "node:net";

import { resolveRemoteHostname } from "#remote-media-node-transport";

import { currentRemoteMediaTransport } from "./remote-media-runtime";

export interface ResolvedAddress {
	address: string;
	family: 4 | 6;
}

export interface RemoteUrlPolicyOptions {
	allowedHosts: readonly string[];
	resolve?: (hostname: string) => Promise<ResolvedAddress[]>;
}

export interface ValidatedRemoteUrl {
	url: URL;
	addresses: ResolvedAddress[];
	lookup: LookupFunction;
}

export type RemoteMediaPolicyErrorCode =
	| "OUTPUT_REMOTE_REDIRECT_POLICY_REJECTED"
	| "OUTPUT_REMOTE_URL_AUTHORITY_INVALID"
	| "OUTPUT_REMOTE_URL_HOST_NOT_ALLOWED"
	| "OUTPUT_REMOTE_URL_HTTPS_REQUIRED"
	| "OUTPUT_REMOTE_URL_INVALID"
	| "OUTPUT_REMOTE_URL_PRIVATE_ADDRESS";

/** A deterministic provider-output URL policy rejection. */
export class RemoteMediaPolicyError extends Error {
	readonly stage = "TRANSFER" as const;
	readonly retryable = false as const;

	constructor(
		readonly code: RemoteMediaPolicyErrorCode,
		message: string,
	) {
		super(message);
		this.name = "RemoteMediaPolicyError";
	}
}

function hostMatches(hostname: string, rule: string): boolean {
	const normalized = rule.toLowerCase();
	if (normalized.startsWith("*.")) {
		const suffix = normalized.slice(1);
		return hostname.endsWith(suffix) && hostname.length > suffix.length;
	}
	return hostname === normalized;
}

// Compile the fixed ranges once. DNS answers are still validated on every hop.
function ipv4Value(address: string) {
	return address.split(".").reduce((value, part) => (value << 8) + Number(part), 0);
}
const reservedIpv4 = (
	[
		["0.0.0.0", 8],
		["10.0.0.0", 8],
		["100.64.0.0", 10],
		["127.0.0.0", 8],
		["169.254.0.0", 16],
		["172.16.0.0", 12],
		["192.0.0.0", 24],
		["192.0.2.0", 24],
		["192.168.0.0", 16],
		["198.18.0.0", 15],
		["198.51.100.0", 24],
		["203.0.113.0", 24],
		["224.0.0.0", 4],
		["240.0.0.0", 4],
	] as const
).map(([base, prefix]) => ({ network: ipv4Value(base), mask: 0xffffffff << (32 - prefix) }));

function isUnsafeIpv4(value: number) {
	return reservedIpv4.some(({ network, mask }) => (value & mask) === network);
}

function expandIpv6(address: string): number[] | null {
	let lower = address.split("%", 1)[0]!;
	if (lower.includes(".")) {
		const tail = lower.lastIndexOf(":") + 1;
		const v4 = ipv4Value(lower.slice(tail));
		lower = lower.slice(0, tail) + (v4 >>> 16).toString(16) + ":" + (v4 & 0xffff).toString(16);
	}
	const [leftText, rightText] = lower.split("::", 2);
	const left = leftText ? leftText.split(":") : [];
	const right = rightText ? rightText.split(":") : [];
	const missing = 8 - left.length - right.length;
	const parts = lower.includes("::") ? [...left, ...Array(missing).fill("0"), ...right] : left;
	if (parts.length !== 8) return null;
	return parts.map((part) => Number.parseInt(part, 16));
}

function isUnsafeIpv6(address: string): boolean {
	const parts = expandIpv6(address);
	if (!parts || parts.some((part) => !Number.isInteger(part))) return true;
	if (parts.slice(0, 7).every((part) => part === 0) && (parts[7] === 0 || parts[7] === 1))
		return true;
	if ((parts[0]! & 0xfe00) === 0xfc00) return true;
	if ((parts[0]! & 0xffc0) === 0xfe80) return true;
	if ((parts[0]! & 0xff00) === 0xff00) return true;
	if (parts[0] === 0x2001 && parts[1] === 0x0db8) return true;
	if (parts.slice(0, 5).every((part) => part === 0) && parts[5] === 0xffff) {
		return isUnsafeIpv4((parts[6]! << 16) | parts[7]!);
	}
	return false;
}

function isUnsafeAddress({ address, family }: ResolvedAddress): boolean {
	if (isIP(address) !== family) return true;
	return family === 4
		? isUnsafeIpv4(ipv4Value(address))
		: family === 6
			? isUnsafeIpv6(address)
			: true;
}

export function createPinnedLookup(addresses: readonly ResolvedAddress[]): LookupFunction {
	const validated = [...addresses];
	return ((
		_hostname: string,
		options: { all?: boolean; family?: number } | number,
		callback: (
			error: NodeJS.ErrnoException | null,
			address: string | ResolvedAddress[],
			family?: number,
		) => void,
	) => {
		const requestedFamily = typeof options === "number" ? options : options.family;
		const candidates = requestedFamily
			? validated.filter((entry) => entry.family === requestedFamily)
			: validated;
		if (candidates.length === 0) {
			const error = new Error(
				"No validated remote address matches the requested family",
			) as NodeJS.ErrnoException;
			error.code = "ENOTFOUND";
			callback(error, "", 0);
			return;
		}
		if (typeof options === "object" && options.all) callback(null, candidates);
		else callback(null, candidates[0]!.address, candidates[0]!.family);
	}) as LookupFunction;
}

/** Validate the URL itself. Opening a connection also requires DNS validation below. */
export function assertAllowedRemoteAuthority(
	value: string | URL,
	allowedHosts: readonly string[],
): URL {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		throw new RemoteMediaPolicyError("OUTPUT_REMOTE_URL_INVALID", "Remote URL is invalid");
	}
	if (url.protocol !== "https:") {
		throw new RemoteMediaPolicyError(
			"OUTPUT_REMOTE_URL_HTTPS_REQUIRED",
			"Remote URL must use HTTPS",
		);
	}
	if (url.username || url.password || url.port) {
		throw new RemoteMediaPolicyError(
			"OUTPUT_REMOTE_URL_AUTHORITY_INVALID",
			"Remote URL authority is invalid",
		);
	}
	const hostname = url.hostname.toLowerCase();
	const transport = currentRemoteMediaTransport();
	if (
		!allowedHosts.some((rule) =>
			transport?.exactHostsOnly ? hostname === rule.toLowerCase() : hostMatches(hostname, rule),
		)
	) {
		throw new RemoteMediaPolicyError(
			"OUTPUT_REMOTE_URL_HOST_NOT_ALLOWED",
			"Remote URL host is not allowed",
		);
	}
	if (isIP(hostname)) {
		throw new RemoteMediaPolicyError(
			"OUTPUT_REMOTE_URL_HOST_NOT_ALLOWED",
			"Remote URL must use an allowed provider hostname",
		);
	}
	return url;
}

export async function assertAllowedRemoteUrl(
	value: string | URL,
	options: RemoteUrlPolicyOptions,
): Promise<ValidatedRemoteUrl> {
	const url = assertAllowedRemoteAuthority(value, options.allowedHosts);
	const hostname = url.hostname.toLowerCase();
	const resolver =
		options.resolve ?? currentRemoteMediaTransport()?.resolve ?? resolveRemoteHostname;
	const addresses = await resolver(hostname);
	if (addresses.length === 0 || addresses.some(isUnsafeAddress)) {
		throw new RemoteMediaPolicyError(
			"OUTPUT_REMOTE_URL_PRIVATE_ADDRESS",
			"Remote URL resolved to a private or reserved address",
		);
	}
	return { url, addresses, lookup: createPinnedLookup(addresses) };
}
