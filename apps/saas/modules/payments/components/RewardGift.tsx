import { useId } from "react";

export function RewardGift({ className }: { className?: string }) {
	const id = useId();
	const paint = (name: string) => `url(#${id}-${name})`;
	return (
		<svg
			className={className}
			viewBox="0 0 120 100"
			width="120"
			height="100"
			fill="none"
			aria-hidden="true"
			focusable="false"
		>
			<defs>
				<linearGradient id={`${id}-front`} x2=".45" y2="1">
					<stop stopColor="#8750df" />
					<stop offset=".35" stopColor="#ad79ff" />
					<stop offset="1" stopColor="#7540d8" />
				</linearGradient>
				<linearGradient id={`${id}-side`} x2="1" y2=".5">
					<stop stopColor="#5420a9" />
					<stop offset=".7" stopColor="#763ade" />
					<stop offset="1" stopColor="#9055f3" />
				</linearGradient>
				<linearGradient id={`${id}-lid`} x2=".8" y2=".85">
					<stop stopColor="#f4deff" />
					<stop offset=".52" stopColor="#c493ff" />
					<stop offset="1" stopColor="#9160ff" />
				</linearGradient>
				<linearGradient id={`${id}-silk`} x2="1" y2="0">
					<stop stopColor="#f4a344" />
					<stop offset=".22" stopColor="#ffda8c" />
					<stop offset=".44" stopColor="#fff1be" />
					<stop offset=".78" stopColor="#ffc568" />
					<stop offset="1" stopColor="#e78834" />
				</linearGradient>
				<linearGradient id={`${id}-bow`} x1=".32" y1="0" x2=".62" y2="1">
					<stop stopColor="#ffcf68" />
					<stop offset=".25" stopColor="#fff4c4" />
					<stop offset=".5" stopColor="#ffce70" />
					<stop offset=".8" stopColor="#e88831" />
					<stop offset="1" stopColor="#ffbb57" />
				</linearGradient>
				<linearGradient id={`${id}-fold`} x2=".5" y2="1">
					<stop stopColor="#a54618" />
					<stop offset=".5" stopColor="#e2822c" />
					<stop offset="1" stopColor="#ffd677" />
				</linearGradient>
				<radialGradient id={`${id}-shadow`}>
					<stop stopColor="#0c031f" stopOpacity=".75" />
					<stop offset="1" stopColor="#1c053c" stopOpacity="0" />
				</radialGradient>
				<path
					id={`${id}-spark`}
					d="M0-9C.8-2.7 1.9-1 7 0 1.9 1 .8 2.7 0 9-.8 2.7-1.9 1-7 0-1.9-1-.8-2.7 0-9Z"
				/>
			</defs>
			<ellipse cx="60" cy="87" rx="49" ry="12" fill={paint("shadow")} />
			<g strokeLinejoin="round">
				<path fill={paint("front")} d="M25 43 63 54V92L30 81Q27 80 27 77Z" />
				<path fill={paint("side")} d="M63 54 93 41 91 74Q91 77 88 78L63 92Z" />
				<path
					d="M27 50 28.3 77Q28.5 79 31 80L62 90.6M63 60V91"
					stroke="#e1bcff"
					strokeOpacity=".47"
				/>
				<path d="M39 48 50 52 50.5 87.8 40 84.4Z" fill={paint("silk")} />
				<path d="M75 51 83 47 81.8 81.5 73.8 86Z" fill={paint("fold")} />
				<path d="M39.7 54 40.5 84M74.9 55 74.2 85" stroke="#fff2b7" strokeOpacity=".7" />
				<path fill="#380b65" opacity=".4" d="M25.3 47 63 58 92.5 43 92.2 50 63 65 25.7 53Z" />
				<path fill={paint("lid")} d="M22 36 54 22Q56 21 59 22L96 33 63 50Z" />
				<path fill={paint("front")} d="M22 36 63 50V61L24 48Q22 47.5 22 45Z" />
				<path fill={paint("side")} d="M63 50 96 33 95.5 43Q95.5 45 94 45.6L63 61Z" />
				<path stroke="#f6dbff" strokeOpacity=".82" d="M22 36 63 50 96 33M63 50V60" />
				<path d="M36 41 69 25 80 28.3 47.5 44.8Z" fill={paint("bow")} />
				<path d="M36 40.8 47.5 44.7 47.7 55.9 36.3 52.1Z" fill={paint("silk")} />
				<path d="M35 30.3 44.5 26.2 86 38.2 77 43Z" fill={paint("silk")} />
				<path d="M77 42.7 86 38.1 85.7 49.7 76.8 54.2Z" fill={paint("fold")} />
				<path d="M36 41 47.5 44.8M77 43 86 38.3" stroke="#fff1b4" />
				<ellipse cx="58" cy="32" rx="29" ry="9" fill={paint("shadow")} opacity=".55" />
				<path
					fill={paint("bow")}
					d="M58 33Q53 41 47 45L46 40 40 40Q48 37 53 31ZM62 31Q68 37 76 38L71 41 71 45Q64 42 59 34Z"
				/>
				<path
					fill={paint("bow")}
					d="M58 33C49 31 28 34 29 22 30 11 36 7 44 12 51 16 56 24 60 30Z"
				/>
				<path fill={paint("fold")} d="M56 31C47 30 31 30 32 22 33 16 46 21 56 31Z" />
				<path d="M32 19Q36 11 43 14" stroke="#fffae0" strokeWidth="1.3" strokeLinecap="round" />
				<path fill={paint("bow")} d="M58 30C60 18 69 5 78 7 86 8 90 19 83 25 77 30 69 31 61 33Z" />
				<path fill={paint("fold")} d="M63 30C65 24 78 10 83 16 88 23 72 29 63 30Z" />
				<path d="M68 15Q76 5 82 12" stroke="#fff9dd" strokeWidth="1.5" strokeLinecap="round" />
				<path fill={paint("bow")} d="M54 27Q57 23 63 25L66 32Q63 37 56 35Z" />
				<path d="M55 27Q58 24.8 62 26" stroke="#fff2ba" strokeWidth="1.5" strokeLinecap="round" />
			</g>
			<g transform="translate(99 59) rotate(22)">
				<ellipse rx="10" ry="12.8" cx="2.2" fill={paint("fold")} />
				<ellipse rx="10" ry="12.8" fill={paint("bow")} stroke="#ffdc83" />
				<ellipse rx="7.6" ry="10" fill={paint("fold")} stroke="#fff2b3" strokeWidth=".8" />
				<use href={`#${id}-spark`} fill="#fff2b3" transform="scale(.74)" />
			</g>
			<use href={`#${id}-spark`} fill="#ffda85" transform="translate(14 28) scale(.76)" />
			<use href={`#${id}-spark`} fill="#fff2cd" transform="translate(102 17)" />
			<use href={`#${id}-spark`} fill="#d9b8ff" transform="translate(15 70) scale(.56)" />
		</svg>
	);
}
