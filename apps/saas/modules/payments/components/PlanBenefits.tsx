"use client";

import { getPlanEntitlement, type PaidPlanId } from "@repo/config/client";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogTitle,
	DialogTrigger,
} from "@repo/ui/components/dialog";
import { CheckIcon, ChevronRightIcon, CoinsIcon, ImageIcon, VideoIcon } from "lucide-react";
import { useTranslations } from "next-intl";
import { useState, type ReactNode } from "react";

import { ImageModelIcon } from "../../media/components/ImageModelIcon";
import { VideoModelIcon } from "../../video-v1/VideoModelIcon";
import { planImageAccess, sharedPackBonus, type PlanVideoGroup } from "../lib/plan-benefits";

import styles from "./pricing.module.css";

type ModelFamily = {
	label: string;
	icon: ReactNode;
	models: readonly string[];
};

export function PlanBenefits({
	disabled,
	planId,
	yearly,
	videoCatalog = [],
}: {
	disabled: boolean;
	planId: PaidPlanId;
	yearly: boolean;
	videoCatalog?: readonly PlanVideoGroup[];
}) {
	const t = useTranslations();
	const plan = getPlanEntitlement(planId);
	const { groups, includesAll } = planImageAccess(planId);
	const monthly = t("pricing.monthlyCredits", { credits: plan.monthlyCredits });
	const name = t(`pricing.products.${planId}.title`);
	const imageFamilies = groups.map(({ family, keys }) => ({
		label: family === "GPT Image" ? t("pricing.nanoModel") : family,
		icon: <ImageModelIcon productKey={keys[0]} size={16} />,
		models: keys.map((key) => t(`media.create.products.${key}.label`)),
	}));
	const videoFamilies = videoCatalog.map(({ family, models }) => ({
		label: family,
		icon: <VideoModelIcon family={family} size={16} />,
		models,
	}));
	const sections = [
		{
			id: "images",
			label: t("pricing.benefits.images"),
			icon: <ImageIcon size={15} aria-hidden />,
			families: imageFamilies,
			description: t("pricing.benefits.imageUse"),
		},
		{
			id: "videos",
			label: t("pricing.benefits.videos"),
			icon: <VideoIcon size={16} aria-hidden />,
			families: videoFamilies,
			description: t("pricing.benefits.videoUse"),
		},
	].filter(({ families }) => families.length);
	const benefits = [
		includesAll && t("pricing.allImageModels"),
		videoFamilies.length > 0 && t("pricing.benefits.video"),
		yearly && videoFamilies.length > 0 && t("pricing.benefits.annualVideo"),
		sharedPackBonus && t("pricing.benefits.bonus", { percent: sharedPackBonus }),
		t("pricing.maximumInputSize", {
			megabytes: Math.round(plan.maximumInputBytes / 1024 / 1024),
		}),
		t("pricing.benefits.watermark"),
	];
	const title = t("pricing.benefits.modelsFor", { plan: name });
	return (
		<>
			<div className={styles.allowance} data-test="plan-access">
				<div className={styles.allowanceHeader}>
					<strong>
						<CoinsIcon size={17} aria-hidden />
						{monthly}
					</strong>
					{sections.length > 0 && (
						<Dialog>
							<DialogTrigger
								disabled={disabled}
								className={styles.details}
								aria-label={`${t("pricing.benefits.details")} · ${title}`}
								data-test="plan-model-details"
							>
								{t("pricing.benefits.details")}
								<ChevronRightIcon size={14} aria-hidden />
							</DialogTrigger>
							<DialogContent
								className={styles.dialog}
								overlayProps={{ className: "bg-black/70" }}
								closeLabel={t("studio.closePanel")}
								data-test="plan-model-dialog"
							>
								<ModelDetails title={title} monthly={monthly} sections={sections} />
							</DialogContent>
						</Dialog>
					)}
				</div>
				<p className={styles.purpose}>{t(`pricing.products.${planId}.description`)}</p>
				<div className={styles.modelColumns} data-test="plan-models">
					{sections.map(({ id, icon, label, families }) => (
						<div key={id} data-model-kind={id}>
							<p>
								{icon}
								{label}
							</p>
							<ul aria-label={label}>
								{families.slice(0, 4).map((family) => (
									<li key={family.label}>
										<span className={styles.mark}>{family.icon}</span>
										<span>{family.label}</span>
									</li>
								))}
							</ul>
						</div>
					))}
				</div>
			</div>
			<ul className={styles.permissions}>
				{benefits.map(
					(benefit) =>
						benefit && (
							<li key={benefit}>
								<CheckIcon size={16} strokeWidth={2.25} aria-hidden />
								<span>{benefit}</span>
							</li>
						),
				)}
			</ul>
		</>
	);
}

type ModelSection = {
	id: string;
	label: string;
	icon: ReactNode;
	families: ModelFamily[];
	description: string;
};

function ModelDetails({
	title,
	monthly,
	sections,
}: {
	title: string;
	monthly: string;
	sections: ModelSection[];
}) {
	const t = useTranslations();
	const [selection, setSelection] = useState<string>();
	const current = sections.find(({ id }) => selection === id) ?? sections[0];
	if (!current) return null;
	return (
		<>
			<div className={styles.dialogHeader}>
				<DialogTitle className={styles.dialogTitle}>{title}</DialogTitle>
				<DialogDescription className={styles.dialogSubtitle}>{monthly}</DialogDescription>
				<fieldset className={styles.modelSwitch} aria-label={title}>
					{sections.map(({ id, label, icon }) => (
						<button
							type="button"
							key={id}
							aria-pressed={current.id === id}
							onClick={() => setSelection(id)}
						>
							{icon}
							{label}
						</button>
					))}
				</fieldset>
			</div>
			{/* oxlint-disable jsx-a11y/no-noninteractive-tabindex -- Keyboard users need to scroll the model directory on short screens. */}
			<section
				key={current.id}
				className={styles.dialogScroll}
				aria-label={current.label}
				tabIndex={0}
				data-model-kind={current.id}
			>
				<p>{current.description}</p>
				<dl className={styles.directory}>
					{current.families.map(({ label, icon, models }) => (
						<div key={label}>
							<dt>
								<span className={styles.mark}>{icon}</span>
								{label}
							</dt>
							<dd>
								{models.map((model) => (
									<span key={model}>{model}</span>
								))}
							</dd>
						</div>
					))}
				</dl>
			</section>
			{/* oxlint-enable jsx-a11y/no-noninteractive-tabindex */}
			<p className={styles.costNote}>{t("pricing.benefits.creditNote")}</p>
		</>
	);
}
