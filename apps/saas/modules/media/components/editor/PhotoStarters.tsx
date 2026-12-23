import { photoStarters } from "@media/lib/photo-starters";
import { Check, Contrast, Sun, PanelsTopLeft } from "lucide-react";
import { useEffect, useRef } from "react";

import styles from "./PhotoStarters.module.css";

const icons = [Contrast, Sun, PanelsTopLeft];

export function PhotoStarters({
	value,
	onChange,
	disabled,
}: {
	value: string;
	onChange: (prompt: string) => void;
	disabled?: boolean;
}) {
	const row = useRef<HTMLFieldSetElement>(null);
	// A short phone may gain an extra row of model controls after the picker closes.
	// Reveal the action once, without focusing a field or pulling a scrolled page back.
	useEffect(() => {
		if (!row.current || !window.matchMedia("(max-width: 600px)").matches) return;
		const form = row.current.closest("form");
		const action = form?.querySelector<HTMLButtonElement>(
			'.studio-submit, [data-test="landing-generate"]',
		);
		if (!form || !action || document.activeElement?.matches("textarea, input:not([type=file])"))
			return;
		const start = form.getBoundingClientRect().top;
		const overflow = action.getBoundingClientRect().bottom - window.innerHeight;
		if (start > 0 && start < window.innerHeight && overflow > 0) {
			// Leave room below the button for its focus ring and the edge of the card.
			window.scrollBy({ top: Math.ceil(overflow) + 24, behavior: "instant" });
		}
	}, []);
	// Never invite a one-tap replacement over a custom instruction.
	if (value && !photoStarters.some(({ prompt }) => prompt === value)) return null;
	return (
		<fieldset ref={row} className={styles.choices} aria-label="Quick photo edits">
			{photoStarters.map(({ prompt, label }, index) => {
				const selected = value === prompt;
				const Icon = selected ? Check : icons[index]!;
				return (
					<button
						key={label}
						type="button"
						aria-pressed={selected}
						disabled={disabled}
						onClick={() => {
							if (!selected) onChange(prompt);
						}}
					>
						<Icon size={15} aria-hidden="true" />
						{label}
					</button>
				);
			})}
		</fieldset>
	);
}
