import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@repo/ui/components/dialog", () => ({
	Dialog: ({ children, open }: { children: React.ReactNode; open: boolean }) =>
		open ? <div>{children}</div> : null,
	DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
	DialogDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
	DialogFooter: ({ children }: { children: React.ReactNode }) => <footer>{children}</footer>,
	DialogHeader: ({ children }: { children: React.ReactNode }) => <header>{children}</header>,
	DialogTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
}));
vi.mock("@repo/ui/components/button", () => ({
	Button: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
}));
vi.mock("./StarterOfferLink", () => ({
	StarterOfferLink: ({
		requiredCredits,
		disabled,
	}: {
		requiredCredits: number;
		disabled: boolean;
	}) => (
		<button type="button" disabled={disabled}>
			Starter monthly · {requiredCredits} credits per edit
		</button>
	),
}));
vi.mock("./SelectedImagePassOffer", () => ({
	SelectedImagePassOffer: () => <button type="button">Image Pass</button>,
}));
vi.mock("next-intl", () => ({
	useTranslations: () => (key: string, values?: Record<string, number | string>) =>
		({
			title: "Unlock more image models",
			description:
				"Your image, instruction, and model settings stay saved while you compare plans.",
			modelDescription: `${values?.model} is included in paid plans.`,
			"planNames.starter": "Starter",
			"planNames.creator": "Pro",
			"planNames.ultimate": "Ultimate",
			"planNames.studio": "Max",
			monthlyCredits: `${values?.credits} credits/mo`,
			planDetails: `${values?.megabytes} MB images${values && "concurrency" in values ? ` / ${values.concurrency} edits at once` : ""}`,
			cancel: "Keep editing",
			continue: "Choose a plan",
		})[key] ?? key,
}));

import { EditorUpgradeDialog } from "./EditorUpgradeDialog";

describe("EditorUpgradeDialog", () => {
	it("offers Starter once at the current cost while retaining Image Pass and all-plan navigation", () => {
		const markup = renderToStaticMarkup(
			<EditorUpgradeDialog
				open
				onOpenChange={vi.fn()}
				onContinue={vi.fn()}
				onImagePass={vi.fn()}
				onStarter={() => true}
				requiredCredits={17}
			/>,
		);
		expect(markup.match(/Starter/g)).toHaveLength(1);
		expect(markup).toContain("Starter monthly · 17 credits per edit");
		expect(markup).toContain("Image Pass");
		expect(markup).not.toContain("700 credits/mo");
		expect(markup.indexOf("Starter monthly")).toBeLessThan(markup.indexOf("Image Pass"));
		expect(markup).toContain("Choose a plan");
		expect(markup).toContain("Keep editing");
	});

	it("offers the implemented paid plans while promising to keep editor context", () => {
		const markup = renderToStaticMarkup(
			<EditorUpgradeDialog
				modelLabel="Seedream 5 Pro"
				open
				onOpenChange={vi.fn()}
				onContinue={vi.fn()}
			/>,
		);
		const visibleText = markup.replaceAll(/<[^>]+>/g, " ");

		expect(visibleText).toContain("Unlock more image models");
		expect(visibleText).toContain("Seedream 5 Pro is included");
		expect(visibleText).toContain("image, instruction, and model settings stay saved");
		expect(visibleText).toContain("Starter");
		expect(visibleText).toContain("250 credits/mo");
		expect(visibleText).toContain("Pro");
		expect(visibleText).toContain("Ultimate");
		expect(visibleText).toContain("Max");
		expect(visibleText).toContain("700 credits/mo");
		expect(visibleText).toContain("1800 credits/mo");
		expect(visibleText).toContain("3000 credits/mo");
		expect(visibleText).toContain("20 MB images");
		expect(visibleText).not.toContain("edits at once");
		expect(visibleText).toContain("Choose a plan");
		expect(visibleText).not.toMatch(/image-quality|provider|video|SKU/i);
	});
});
