import "next/dist/server/node-environment-baseline";
import { unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import { describe, expect, it } from "vitest";

import { references } from "./modules/hungry-cat/references";
import nextConfig from "./next.config";

describe("Turnstile content security policy", () => {
	it("grants just the six original frames on the cat tool, with no platform scripts", async () => {
		const response = await unstable_getResponseFromNextConfig({
			url: "https://ezimageai.com/hungry-cat-at-5-am-ai",
			nextConfig,
		});
		const csp = response.headers.get("content-security-policy")!.split("; ");
		const frames = csp.filter((line) => line.startsWith("frame-src "));
		expect(frames).toHaveLength(1);
		const players = references.map(({ player }) => player.split("?")[0]);
		expect(new Set(players).size).toBe(6);
		for (const player of players)
			expect(player).toMatch(
				/^https:\/\/www\.(instagram\.com\/reel\/[\w-]+\/embed\/|tiktok\.com\/player\/v1\/\d{19})$/,
			);
		expect(frames[0].split(" ").slice(1)).toEqual([
			...players,
			"https://challenges.cloudflare.com",
			"https://accounts.google.com/gsi/",
		]);
		expect(csp.filter((line) => !line.startsWith("frame-src ")).join(" ")).not.toMatch(
			/instagram|tiktok/,
		);
	});
	it.each([
		"/",
		"/try",
		"/login",
		"/blog/private-image-editing-workflow",
		"/blog/ai-image-editing-prompts",
		"/blog/tesco-ai-meal-planning-assistant",
		"/blog/tesco-ai-meal-planning-assistant?blogAdTest=banner",
		"/blog/tesco-ai-meal-planning-assistant?blogAdTest=native",
	])("allows verification without advertising frames on %s", async (pathname) => {
		const response = await unstable_getResponseFromNextConfig({
			url: `https://ezimageai.com${pathname}`,
			nextConfig,
		});
		const directives = new Map(
			(response.headers.get("content-security-policy") ?? "").split(";").map((value) => {
				const [name, ...sources] = value.trim().split(/\s+/);
				return [name, sources];
			}),
		);

		expect(directives.get("script-src")).toContain("https://challenges.cloudflare.com");
		expect(directives.get("script-src")).toContain("https://www.clarity.ms");
		expect(directives.get("script-src")).toContain("https://www.googletagmanager.com");
		expect(directives.get("script-src")).toContain("https://accounts.google.com/gsi/client");
		expect(directives.get("frame-src")).toEqual([
			"https://challenges.cloudflare.com",
			"https://accounts.google.com/gsi/",
		]);
		expect(directives.get("style-src")).toContain("https://accounts.google.com/gsi/style");
		expect(directives.get("default-src")).toEqual(["'self'"]);
		expect(directives.get("frame-ancestors")).toEqual(["'none'"]);
	});
});
