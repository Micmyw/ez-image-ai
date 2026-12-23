import { ChevronDown, Maximize2 } from "lucide-react";
import { useState } from "react";

import type { Settings } from "./compress";
import type { OutputType } from "./files";

import batch from "./batch.module.css";
import styles from "./tools.module.css";

export const formatLabels = {
	"image/jpeg": "JPG",
	"image/png": "PNG",
	"image/webp": "WebP",
	same: "Same as original",
} as const;

export function FormatPicker({
	value,
	heic,
	onChange,
	disabled,
}: {
	value: OutputType | "same";
	heic: boolean;
	onChange: (value: OutputType | "same") => void;
	disabled?: boolean;
}) {
	return (
		<label className={styles.field}>
			Output format
			<select
				disabled={disabled}
				value={value}
				onChange={(event) => onChange(event.target.value as OutputType | "same")}
			>
				{!heic && <option value="same">Same as original</option>}
				<option value="image/jpeg">JPG</option>
				<option value="image/png">PNG</option>
				<option value="image/webp">WebP</option>
			</select>
		</label>
	);
}

const presets = [
	{ label: "Form", limit: 200, edge: null, format: "image/jpeg" },
	{ label: "Web", limit: 300, edge: 1280, format: "image/webp" },
	{ label: "Share", limit: 1000, edge: 1920, format: "image/jpeg" },
] as const;

type Controls = { settings: Settings; onChange: (value: Partial<Settings>) => void };

export function ExportPresets({ settings, onChange }: Controls) {
	return (
		<fieldset className={styles.presets} aria-label="Quick export settings">
			{presets.map(({ label, limit, edge, format }) => {
				const selected =
					settings.format === format &&
					settings.targetKB === limit &&
					(settings.maxHeight ?? null) === edge &&
					(settings.maxWidth ?? null) === edge &&
					settings.strict &&
					!settings.resizeIfNeeded;
				return (
					<button
						type="button"
						key={label}
						aria-pressed={!!selected}
						onClick={() =>
							onChange({
								format,
								targetKB: limit,
								strict: true,
								maxWidth: edge,
								maxHeight: edge,
								resizeIfNeeded: false,
							})
						}
					>
						<span>
							{label} · {formatLabels[format]}
						</span>
						<strong>{limit === 1000 ? "< 1 MB" : `< ${limit} KB`}</strong>
						<span>{edge ? `${edge} px max` : "Keep size"}</span>
					</button>
				);
			})}
		</fieldset>
	);
}

export function SizeOptions({ settings, onChange }: Controls) {
	const [open, setOpen] = useState(false);
	const { maxWidth, maxHeight } = settings;
	const limited = maxWidth != null || maxHeight != null;
	return (
		<div className={batch.dimensions}>
			<button type="button" aria-label="Resize" aria-expanded={open} onClick={() => setOpen(!open)}>
				<Maximize2 size={15} /> Resize
				<span>
					{limited ? `Max ${maxWidth ?? "Auto"} × ${maxHeight ?? "Auto"} px` : "Original size"}
				</span>
				<ChevronDown size={16} />
			</button>
			{open && (
				<>
					<div className={batch.limits}>
						{(["maxWidth", "maxHeight"] as const).map((key) => (
							<label key={key}>
								{key === "maxWidth" ? "Max width (px)" : "Max height (px)"}
								<input
									type="number"
									min={1}
									max={8192}
									step={1}
									placeholder="Auto"
									inputMode="numeric"
									value={settings[key] ?? ""}
									onChange={(event) =>
										onChange({
											[key]: event.target.value === "" ? null : event.target.valueAsNumber,
										})
									}
								/>
							</label>
						))}
					</div>
					<div className={batch.sizeHint}>
						<p>Set one or both limits. Keeps proportions without cropping or enlarging.</p>
						<button
							type="button"
							disabled={!limited}
							onClick={() => onChange({ maxWidth: null, maxHeight: null })}
						>
							Reset size
						</button>
					</div>
				</>
			)}
		</div>
	);
}
