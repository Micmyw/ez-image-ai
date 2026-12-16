import type { ToolId } from "./catalog";

export function ToolMark({ tool, className }: { tool: ToolId; className?: string }) {
	return (
		<svg className={className} width="42" height="26" viewBox="0 0 42 26" aria-hidden>
			{tool === "compress" ? (
				<g stroke="currentColor" strokeWidth="2.5" fill="none">
					{[0, 6, 12, 18].map((i) => (
						<rect
							key={i}
							x={1.5 + i}
							y={2.5 + i / 5}
							width={38 - 1.6 * i}
							height={21 - i / 2.5}
							rx={4}
							opacity={0.25 + i / 24}
						/>
					))}
				</g>
			) : tool === "blur" ? (
				<g fill="currentColor">
					{Array.from({ length: 24 }, (_, i) => (
						<circle
							key={i}
							cx={3 + (i % 6) * 7}
							cy={3 + Math.floor(i / 6) * 6.6}
							r={2.9 - (i % 6) * 0.32}
							opacity={1 - (i % 6) * 0.14}
						/>
					))}
				</g>
			) : (
				<g stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" fill="none">
					<rect x="2" y="2" width="15" height="22" rx="3" opacity=".6" />
					<path d="M11 13h14m-5-5 5 5-5 5" />
					<path d="M24 5h12a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H24" />
				</g>
			)}
		</svg>
	);
}
