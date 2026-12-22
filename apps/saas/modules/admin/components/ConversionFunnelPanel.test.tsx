import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import en from "../../../../../packages/i18n/translations/en/saas.json";
import { ADMIN_DISPLAY_LOCALE, getAdminDisplayMessages } from "../lib/messages";

const state = vi.hoisted(() => ({
	data: undefined as unknown,
	selections: [] as Array<{ value: string; options: Array<{ value: string }> }>,
}));
vi.mock("./CheckoutDiagnosticsPanel", () => ({ CheckoutDiagnosticsPanel: () => null }));
vi.mock("../lib/capabilities-client", () => ({
	useAdminOperation: () => ({ data: state.data, isPending: false, refetch: vi.fn() }),
}));
vi.mock("./CapabilityUi", () => ({
	CapabilitySection: ({ children, description }: { children: ReactNode; description: string }) => (
		<section>
			{description}
			{children}
		</section>
	),
	CapabilityError: () => null,
	CapabilityLoading: () => null,
	CapabilitySelect: (props: {
		value: string;
		options: Array<{ value: string; label: string }>;
	}) => {
		state.selections.push(props);
		return (
			<select value={props.value} onChange={() => undefined}>
				{props.options.map((o) => (
					<option key={o.value} value={o.value}>
						{o.label}
					</option>
				))}
			</select>
		);
	},
}));
import { ConversionFunnelPanel } from "./ConversionFunnelPanel";

describe("conversion panel evidence labels", () => {
	it.each([
		["en", en],
		[ADMIN_DISPLAY_LOCALE, { ...en, admin: getAdminDisplayMessages(en.admin) }],
	] as const)(
		"separates missing observations from authoritative zero payments in %s",
		(locale, messages) => {
			const nsfw = {
				browsers: { triggered: 1, clear: 2, unknown: 4 },
				attempts: { triggered: 2, clear: 3, unknown: 6 },
			};
			const unknown = { triggered: 0, clear: 0, unknown: 1 };
			state.data = {
				homepageIdeas: [
					{
						idea: "watercolor",
						placement: "showcase",
						previewVisitors: 3,
						previewClicks: 7,
						createVisitors: 2,
						createClicks: 4,
					},
					{
						idea: "christmas",
						placement: "quick-start",
						previewVisitors: 0,
						previewClicks: 0,
						createVisitors: 1,
						createClicks: 2,
					},
				],
				portraitPacks: [
					{ placement: "editor", cta: "invitation", exposed: 4, clicked: 1 },
					{ placement: "public-page", cta: "draw", exposed: 0, clicked: 0 },
				],
				experiments: [
					{
						experimentId: "homepage-headline-v1",
						variants: ["control", "prompt"].map((variant) => ({ variant, exposed: 1 })),
					},
					{
						experimentId: "homepage-headline-v2",
						variants: [
							{ variant: "control", exposed: 8, nsfw },
							{ variant: "prompt", exposed: 2, nsfw: { browsers: unknown, attempts: unknown } },
						],
					},
					{
						experimentId: "editor-outfit-v1",
						variants: [{ variant: "edit", exposed: 10, nsfw }],
					},
				],
				activity: [],
				totals: {
					signups: 2,
					generated: 1,
					succeeded: 1,
					purchaseClicked: 0,
					checkouts: 0,
					paid: 0,
				},
				traffic: { browsers: 0, pageViews: 0 },
				aggregateTraffic: {
					since: "2026-10-21T00:00:00Z",
					views: 12,
					sources: [{ source: "chatgpt.com", views: 12 }],
				},
				generationObservations: [
					{
						mediaKind: "video",
						phase: "blocked",
						publicModel: null,
						textLength: "1-50",
						inputCount: 0,
						reason: "insufficient_credits",
						observations: 2,
					},
				],
				visitorCohort: {
					registeredBrowsers: 0,
					successfulBrowsers: 0,
					paidBrowsers: 0,
					registrationRate: null,
				},
				coverage: {
					usersWithBrowserEvents: 0,
					unknownSourceUsers: 2,
					internalBrowsersExcluded: 1,
					firstObservedAt: null,
				},
				firstAttempt: { attempted: 1, succeeded: 1, failed: 0 },
				sources: ["unknown"],
				rows: [
					{
						source: "unknown",
						browsers: 0,
						signups: 2,
						generated: 1,
						succeeded: 1,
						purchaseClicked: 0,
						checkouts: 0,
						paid: 0,
					},
				],
				pricingActivity: [
					{ action: "pricing_credits_clicked", events: 4, browsers: 2 },
					{ action: "pricing_plan_selected", events: 3, browsers: 1 },
				],
				checkoutProducts: [
					{ productKind: "IMAGE_PASS", clicked: 0, requested: 0, redirected: 0, failed: 0 },
				],
				checkoutFailures: [{ category: "network", events: 1 }],
				failures: [{ reason: "INPUT_CONTENT_REJECTED", jobs: 1 }],
			};
			state.selections = [];
			const errors: unknown[] = [];
			const markup = renderToStaticMarkup(
				<NextIntlClientProvider
					locale={locale}
					messages={messages}
					timeZone="UTC"
					onError={(error) => errors.push(error)}
				>
					<ConversionFunnelPanel />
				</NextIntlClientProvider>,
			);
			const labels = messages.admin.conversion;
			expect(errors).toEqual([]);
			const report = labels.experimentReport;
			expect(markup).toContain(report["homepage-headline-v1"]);
			expect(markup).toContain(report["homepage-headline-v2"]);
			expect(markup.split(report.headlineControl)).toHaveLength(5);
			expect(markup.split(report.newCohortPaid)).toHaveLength(3);
			expect(markup).toContain(report.prompt);
			expect(markup).toContain(report.promptV2);
			// Old snapshots have no breakdown. Only the current headline has one here.
			expect(markup.split(report.nsfw.title)).toHaveLength(2);
			expect(markup).toContain(report.nsfw.basis);
			const tables = [...markup.matchAll(/<table\b[^>]*><caption\b[\s\S]*?<\/table>/g)]
				.map(([table]) => table.replace(/<[^>]*>/g, " ").replace(/\s+/g, " "))
				.filter((table) => table.includes(report.promptV2));
			expect(tables).toHaveLength(2);
			expect(tables[0]).toContain(report.nsfw.browsers);
			expect(tables[0]).toContain(`${report.nsfw.total} 7 1`);
			expect(tables[0]).toContain(`${report.nsfw.triggered} 1 (33.3%) 0 (—)`);
			expect(tables[0]).toContain(`${report.nsfw.clear} 2 (66.7%) 0 (—)`);
			expect(tables[0]).toContain(`${report.nsfw.unknown} 4 1`);
			expect(tables[1]).toContain(report.nsfw.attempts);
			expect(tables[1]).toContain(`${report.nsfw.total} 11 1`);
			expect(tables[1]).toContain(`${report.nsfw.triggered} 2 (40.0%) 0 (—)`);
			expect(tables[1]).toContain(`${report.nsfw.clear} 3 (60.0%) 0 (—)`);
			expect(markup).toContain(labels.noObservations);
			expect(markup).toContain("50.0%");
			expect(markup).toContain(labels.sourceBasis);
			expect(markup).toContain(labels.pricingActivity.pricing_credits_clicked);
			expect(markup).toContain(labels.pricingActivity.pricing_plan_selected);
			expect(markup).toContain(labels.pricingActivity.basis);
			expect(markup).toContain(labels.INPUT_CONTENT_REJECTED);
			expect(markup).toContain(labels.checkoutErrors.network);
			expect(markup).toContain(labels.IMAGE_PASS);
			expect(markup).toContain(labels.homepageIdeas.title);
			expect(markup).toContain(labels.homepageIdeas.createVisitors);
			expect(markup).toContain(labels.homepageIdeas.previewClicks);
			expect(markup).toContain(labels.homepageIdeas.ideas.watercolor);
			expect(markup).toContain(labels.homepageIdeas.placements.showcase);
			expect(markup).toContain(labels.homepageIdeas.placements["quick-start"]);
			expect(markup).toContain(labels.portraitPacks.title);
			expect(markup).toContain(labels.portraitPacks.placements.editor);
			expect(markup).toContain(labels.portraitPacks.ctas.invitation);
			expect(markup).toContain("25%");
			expect(markup).toContain(messages.admin.capabilities.analytics.ranges["30d"]);
			expect(markup).toContain(`aria-label="${labels.paid}" min="0" max="2" value="0"`);
			expect(state.selections.slice(1).every((s) => s.options[0]?.value === "__all__")).toBe(true);
		},
	);
});
