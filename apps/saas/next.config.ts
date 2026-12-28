import path from "node:path";

// @ts-expect-error - PrismaPlugin is not typed
import { PrismaPlugin } from "@prisma/nextjs-monorepo-workaround-plugin";
import { createMDX } from "fumadocs-mdx/next";
import type { NextConfig } from "next";
import nextIntlPlugin from "next-intl/plugin";

import { resolvePrecompiledWasmExternal } from "./cloudflare/wasm-external.mjs";
import { references } from "./modules/hungry-cat/references";
import { resolveMediaCspTransportPolicy } from "./storage-connect-origin";

const withNextIntl = nextIntlPlugin("./modules/i18n/request.ts");
const withMDX = createMDX({
	configPath: "source.config.ts",
	outDir: ".source",
});

const isProduction = process.env.NODE_ENV === "production";
const isWorkersBuild = process.env.EZPIC_WORKERS_BUILD === "true";
const { storageConnectSource, upgradeInsecureRequests } = resolveMediaCspTransportPolicy(
	process.env,
);
const contentSecurityPolicy = [
	"default-src 'self'",
	"base-uri 'self'",
	"form-action 'self'",
	"frame-ancestors 'none'",
	"object-src 'none'",
	"script-src 'self' 'unsafe-inline' https://www.pvuv.ai/f.js https://www.googletagmanager.com https://www.clarity.ms https://scripts.clarity.ms https://static.cloudflareinsights.com https://challenges.cloudflare.com https://accounts.google.com/gsi/client" +
		(isProduction ? "" : " 'unsafe-eval'"),
	"frame-src https://challenges.cloudflare.com https://accounts.google.com/gsi/",
	"style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style",
	`img-src 'self' blob: data: https:${storageConnectSource ? ` ${storageConnectSource}` : ""}`,
	"media-src 'self' blob: https:",
	"font-src 'self' data:",
	`connect-src 'self' https:${storageConnectSource ? ` ${storageConnectSource}` : ""}${isProduction ? "" : " ws:"}`,
	"worker-src 'self' blob:",
	...(upgradeInsecureRequests ? ["upgrade-insecure-requests"] : []),
].join("; ");

const securityHeaders = [
	{ key: "Content-Security-Policy", value: contentSecurityPolicy },
	{ key: "X-Content-Type-Options", value: "nosniff" },
	{ key: "X-Frame-Options", value: "DENY" },
	{ key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
	{ key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
	...(isProduction
		? [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" }]
		: []),
];

const catPlayerSources = references.map(({ player }) => player.split("?")[0]).join(" ");

const nextConfig: NextConfig = {
	...(process.env.EZPIC_STANDALONE_BUILD === "true"
		? { output: "standalone", outputFileTracingRoot: path.resolve(import.meta.dirname, "../..") }
		: {}),
	transpilePackages: ["@repo/api", "@repo/auth", "@repo/database", "@repo/logs", "@repo/ui"],
	experimental: {
		// Keep Webpack from merging unrelated studio and account styles with
		// the homepage feedback trigger and pricing cards. Turbopack uses its default.
		cssChunking: Boolean(process.env.TURBOPACK),
		optimizePackageImports: ["@repo/ui"],
	},
	...(isWorkersBuild
		? { serverExternalPackages: ["@prisma/client", "@prisma/adapter-pg", "pg"] }
		: {}),
	images: {
		// Local proxies may resolve public image hosts to private synthetic addresses.
		unoptimized: !isProduction && process.env.EZPIC_LOCAL_ORIGINAL_IMAGE_PREVIEW === "true",
		remotePatterns: [
			{ protocol: "https", hostname: "ezairapvideo.com", pathname: "/rap/styles/**" },
			{ protocol: "https", hostname: "ezairapvideo.com", pathname: "/effects/**" },
			{ protocol: "https", hostname: "ezairapvideo.com", pathname: "/flyingcar/templates/v1/**" },
			{ protocol: "https", hostname: "media.ezairapvideo.com", pathname: "/rap/styles/**" },
			{ protocol: "https", hostname: "media.ezairapvideo.com", pathname: "/effects/**" },
			{
				// google profile images
				protocol: "https",
				hostname: "lh3.googleusercontent.com",
			},
			{
				// github profile images
				protocol: "https",
				hostname: "avatars.githubusercontent.com",
			},
		],
	},
	async headers() {
		return [
			{ source: "/(.*)", headers: securityHeaders },
			{
				source: "/hungry-cat-at-5-am-ai",
				headers: [
					{
						key: "Content-Security-Policy",
						value: contentSecurityPolicy.replace(
							"frame-src ",
							"frame-src " + catPlayerSources + " ",
						),
					},
				],
			},
			...[
				"/docs/api/:path*",
				"/docs/og/:path*",
				"/docs/llms.txt",
				"/docs/llms-full.txt",
				"/docs/llms.mdx/:path*",
			].map((source) => ({
				source,
				headers: [{ key: "X-Robots-Tag", value: "noindex, follow" }],
			})),
		];
	},
	async redirects() {
		return [
			{
				source: "/legal/privacy-policy",
				destination: "/privacy",
				permanent: true,
			},
			{
				source: "/legal/terms",
				destination: "/terms",
				permanent: true,
			},
			{
				source: "/:locale(de|es|fr)",
				destination: "/",
				permanent: true,
			},
			{
				source: "/:locale(de|es|fr)/:path*",
				destination: "/:path*",
				permanent: true,
			},
			{
				source: "/settings",
				destination: "/settings/general",
				permanent: true,
			},
			{
				source: "/:organizationSlug/settings",
				destination: "/:organizationSlug/settings/general",
				permanent: true,
			},
			{
				source: "/admin",
				destination: "/admin/users",
				permanent: true,
			},
		];
	},
	webpack: (config, { webpack, isServer, nextRuntime }) => {
		// The same package imports resolve to different Prisma clients and WASM
		// loaders. Never reuse a compiled server module across these targets.
		if (isServer && config.cache?.type === "filesystem") {
			config.cache.name += isWorkersBuild ? "-workers" : "-node";
		}
		config.plugins.push(
			new webpack.IgnorePlugin({
				resourceRegExp: isWorkersBuild ? /^pg-native$/ : /^pg-native$|^cloudflare:sockets$/,
			}),
		);

		if (isServer && isWorkersBuild) {
			// Keep a single Hono app and Better Auth instance in the outer Worker.
			// Other Next.js builds and client-side auth remain unchanged.
			if (nextRuntime === "nodejs") {
				const apiBridge = path.resolve(import.meta.dirname, "cloudflare/api-bridge.ts");
				config.resolve.alias["@repo/api/app$"] = apiBridge;
				config.resolve.alias["@repo/auth$"] = apiBridge;
			}
			// Select worker-safe package implementations before Next bundles shared code.
			config.resolve.conditionNames = ["workerd", ...(config.resolve.conditionNames ?? ["..."])];
			// Keep Prisma/SVG precompiled module imports for OpenNext/Wrangler. Webpack's
			// WASM loader would compile bytes at runtime, which Workers does not permit.
			config.plugins.push(
				new webpack.ExternalsPlugin(
					"import",
					(
						{ context, request }: { context?: string; request?: string },
						callback: (error?: Error, result?: string) => void,
					) => {
						callback(undefined, resolvePrecompiledWasmExternal({ context, request }));
					},
				),
			);
		}

		if (isServer) {
			// These immutable JSON dictionaries do not depend on React's RSC/SSR
			// conditions. Give them one server layer instead of repeating identical
			// payloads for every importing application layer.
			config.module.rules.push({
				test: /[\\/]packages[\\/]i18n[\\/]translations[\\/].*\.json$/,
				layer: "shared-i18n",
			});
			if (isWorkersBuild && nextRuntime === "nodejs") {
				config.module.rules.push({
					test: /[\\/]packages[\\/]i18n[\\/]translations[\\/][^\\/]+[\\/](saas|marketing)\.json$/,
					type: "javascript/auto",
					use: path.resolve(import.meta.dirname, "cloudflare/worker-messages-loader.mjs"),
				});
			}
			config.plugins.push(new PrismaPlugin());
		}

		return config;
	},
};

export default withMDX(withNextIntl(nextConfig));
