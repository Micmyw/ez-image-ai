"use client";

import { HUNGRY_CAT_BEATS, HUNGRY_CAT_LINES as lines } from "@repo/config/hungry-cat";
import { Clock3, Subtitles } from "lucide-react";

import { trackCat } from "./analytics";
import { catCaptions, catClockTrack } from "./studio";

import styles from "./studio.module.css";

const script = [
	<>
		Your cat jumps onto the bed. “{lines.wake}” You mumble off camera, “{lines.snooze}”
	</>,
	<>It scratches the wall, then turns. “{lines.wall}”</>,
	<>It covers its eyes in the corner. A few sobs, then silence.</>,
	<>
		“{lines.ask}” You answer off camera, “{lines.reply}” Cue the howl.
	</>,
	<>Bat in paw, your cat says, “{lines.water}” Down goes the bottle.</>,
];

export function CatScript() {
	return (
		<details
			className={styles.script}
			onToggle={(event) => {
				if (event.currentTarget.open) trackCat({ step: "script_opened" });
			}}
		>
			<summary>See the script and time stamps</summary>
			<dl>
				{HUNGRY_CAT_BEATS.map(({ clock }, index) => (
					<div key={clock}>
						<dt>{clock}</dt>
						<dd>{script[index]}</dd>
					</div>
				))}
			</dl>
			<p>
				Both qualities use these lines. If the timing or clock text varies, you can adjust these
				tracks in your video editor.
			</p>
			<div className={styles.tracks}>
				<a
					className={styles.captions}
					download="hungry-cat-at-5am.srt"
					href={"data:application/x-subrip;charset=utf-8," + encodeURIComponent(catCaptions())}
					onClick={() => trackCat({ step: "captions_clicked" })}
				>
					<Subtitles size={17} aria-hidden /> Download optional captions (.srt)
				</a>
				<a
					className={styles.captions}
					download="hungry-cat-clock.ass"
					href={"data:text/x-ssa;charset=utf-8," + encodeURIComponent(catClockTrack())}
					onClick={() => trackCat({ step: "clock_clicked" })}
				>
					<Clock3 size={17} aria-hidden /> Centered clock (.ass)
				</a>
			</div>
		</details>
	);
}
