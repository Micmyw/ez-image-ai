import type { MarketingMessages } from "@repo/i18n";
import type { Ref } from "react";

import type { PreparedScene } from "../lib/motion-scenes";

// Homepage scrubbing owns the canvas ref. In the editor show the same stack open.
export function MotionStack({
	art,
	copy,
	canvasRef,
}: {
	art: PreparedScene;
	copy: MarketingMessages["home"]["motionPhoto"];
	canvasRef?: Ref<HTMLCanvasElement>;
}) {
	const front = art.masks.length;
	return (
		<span className="motion-surface">
			<canvas
				width={960}
				height={560}
				aria-hidden="true"
				ref={
					canvasRef ??
					((node) => {
						if (node) art.spread(node.getContext("2d")!, 1);
					})
				}
			/>
			<span className="motion-labels">
				{art.parts.map((_, i) => (
					<span key={i} style={{ top: `${77.5 - (55 * i) / front}%` }}>
						{i === 0 ? copy.back : i === front ? copy.front : `${copy.middle} ${i}`}
					</span>
				))}
			</span>
		</span>
	);
}
