import type { CSSProperties } from "react";

import styles from "./tools.module.css";

export function ToolSlider({
	label,
	value,
	min = 5,
	max = 100,
	onChange,
}: {
	label: string;
	value: number;
	min?: number;
	max?: number;
	onChange: (value: number) => void;
}) {
	const bounded = Math.max(min, Math.min(max, value));
	return (
		<input
			className={styles.slider}
			aria-label={label}
			type="range"
			min={min}
			max={max}
			value={bounded}
			style={{ "--fill": ((bounded - min) / (max - min)) * 100 + "%" } as CSSProperties}
			onChange={(event) => onChange(event.target.valueAsNumber)}
		/>
	);
}
