"use client";

import { ArrowUp } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import styles from "./guide.module.css";

export function GuideNavigation({ sections }: { sections: { id: string; link: string }[] }) {
	const nav = useRef<HTMLElement>(null);
	const [current, setCurrent] = useState<string>();
	useEffect(() => {
		const bar = nav.current;
		if (!bar) return;
		const targets = sections.map(({ id }) => document.getElementById(id));
		let frame = 0;
		function measure() {
			frame = 0;
			if (!bar) return;
			// Account for the sticky site header and a wrapped index on small screens.
			const line = bar.getBoundingClientRect().bottom + 48;
			let active: string | undefined;
			for (const section of targets) {
				if (section && section.getBoundingClientRect().top <= line) active = section.id;
			}
			setCurrent(active);
		}
		const schedule = () => {
			if (!frame) frame = requestAnimationFrame(measure);
		};
		measure();
		window.addEventListener("scroll", schedule, { passive: true });
		window.addEventListener("resize", schedule);
		return () => {
			cancelAnimationFrame(frame);
			window.removeEventListener("scroll", schedule);
			window.removeEventListener("resize", schedule);
		};
	}, [sections]);

	return (
		<nav className={styles.index} aria-label="Guide sections" ref={nav}>
			<div>
				{sections.map(({ id, link }) => (
					<a key={id} href={`#${id}`} aria-current={current === id ? "location" : undefined}>
						{link}
					</a>
				))}
			</div>
			<a href="#tool" aria-label="Back to tool">
				<span>Back to tool</span> <ArrowUp size={17} aria-hidden />
			</a>
		</nav>
	);
}
