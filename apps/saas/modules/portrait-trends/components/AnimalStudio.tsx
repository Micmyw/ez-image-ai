"use client";

import { ToolPromptProvider, useToolPrompt } from "@media/lib/tool-prompt-context";
import { ArrowUpRight, Check, ChevronLeft, ChevronRight, Shuffle } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { trackPortraitAction } from "../lib/analytics";
import { animalPrompt, drawAnimal, names } from "../lib/animal";
import { ANIMALS, ANIMAL_PATH, animalChoice, type Animal, type AnimalChoice } from "../lib/paths";

import styles from "./trends.module.css";

const photos = {
	fox: [
		"A woman in a blue T-shirt on a balcony",
		"A copper fox and the same woman in a rust knit coat",
		"Copper knit",
	],
	deer: [
		"A woman in a white linen shirt with small hoop earrings",
		"The same woman in a spotted wrap beside a fallow deer",
		"Fawn jacquard",
	],
	cat: [
		"A man in a grey sweater outdoors",
		"The same man in black silk with a black cat on his shoulder",
		"Black silk",
	],
	leopard: [
		"A woman wearing denim in a café",
		"The same woman in a grey wool coat next to a snow leopard",
		"Silver wool",
	],
} as const;
function photo(animal: Animal, before = false) {
	return "/images/animal-twin/" + animal + (before ? "-photo.webp" : "-portrait.webp");
}

export function AnimalStudio({
	initialAnimal,
	children,
}: {
	initialAnimal: Animal;
	children: ReactNode;
}) {
	const search = useSearchParams();
	const looks = search.getAll("look");
	const linkedChoice = animalChoice(looks.length === 1 ? looks[0] : null);
	const [choice, setChoice] = useState(linkedChoice);
	useEffect(() => setChoice(linkedChoice), [linkedChoice]);
	const [surprise, setSurprise] = useState(initialAnimal);
	const [resultContainer, setResultContainer] = useState<HTMLDivElement | null>(null);
	const job = search.get("job");
	const last = useRef(job);
	useEffect(() => {
		// Only an accepted job advances the next draw. Uploads, quotes and retries leave it intact.
		if (job && job !== last.current && choice === "surprise")
			setSurprise((previous) => drawAnimal(previous));
		last.current = job;
	}, [job, choice]);
	function choose(next: AnimalChoice) {
		setChoice(next);
		const url = new URL(window.location.href);
		if (next === "surprise") {
			url.searchParams.delete("look");
			setSurprise((previous) => drawAnimal(previous));
		} else url.searchParams.set("look", next);
		window.history.replaceState(null, "", url);
	}
	return (
		<ToolPromptProvider
			initialPrompt={animalPrompt(choice === "surprise" ? surprise : choice)}
			initialAspectRatio="9:16"
			returnPath={ANIMAL_PATH}
			returnLook={choice}
			returnLocale="en"
			photoLabel="Upload a portrait"
			addPhotoLabel="Add photo to generate"
			resultContainer={resultContainer}
			requireReference
			rasterOnly
			lockAspectRatio
			presetOnly
		>
			<Workbench choice={choice} choose={choose} resultRef={setResultContainer}>
				{children}
			</Workbench>
		</ToolPromptProvider>
	);
}

function Workbench({
	choice,
	choose,
	children,
	resultRef,
}: {
	choice: AnimalChoice;
	resultRef: (element: HTMLDivElement | null) => void;
	choose: (choice: AnimalChoice) => void;
	children: ReactNode;
}) {
	const editor = useToolPrompt();
	const locked = !editor?.ready || editor.busy;
	const [sample, setSample] = useState<Animal>(choice === "surprise" ? "fox" : choice);
	const [before, setBefore] = useState(false);
	const job = useSearchParams().get("job");
	const [previewFor, setPreviewFor] = useState<string | null>(null);
	const browsing = Boolean(job && previewFor === job);
	const controls = useRef<HTMLFieldSetElement>(null);
	function preview(next: Animal) {
		setSample(next);
		setBefore(false);
	}
	function select(next: AnimalChoice) {
		if (locked) return;
		setPreviewFor(next === "surprise" ? null : job);
		if (next !== "surprise") preview(next);
		choose(next);
	}
	const step = (by: number) =>
		preview(ANIMALS[(ANIMALS.indexOf(sample) + by + ANIMALS.length) % ANIMALS.length]!);
	return (
		<>
			<section className={styles.hero} id="image-editor" aria-labelledby="animal-title">
				<div className={styles.intro}>
					<h1 id="animal-title">What Animal Do I Look Like?</h1>
					<p>
						Upload a selfie for a 9:16 AI fashion portrait with your animal twin. Pick a partner or
						keep it a surprise.
					</p>
				</div>
				<figure
					className={styles.stage}
					aria-label="Animal twin style preview"
					data-browsing={browsing}
				>
					{browsing && (
						<button
							type="button"
							className={styles.back}
							onClick={() => {
								setPreviewFor(null);
								requestAnimationFrame(() =>
									document.getElementById("current-editor-result")?.focus(),
								);
							}}
						>
							<ChevronLeft size={16} aria-hidden /> Back to my portrait
						</button>
					)}
					<div className={styles.pair}>
						<button
							type="button"
							className={styles.source}
							aria-pressed={before}
							aria-label={before ? "Show animal portrait" : "Enlarge original photo"}
							onClick={() => setBefore(!before)}
						>
							<img
								src={photo(sample, !before)}
								width="648"
								height="1152"
								alt={photos[sample][before ? 1 : 0]}
							/>
							<span>{before ? "Portrait" : "Before"}</span>
						</button>
						<img
							className={styles.feature}
							src={photo(sample, before)}
							width="648"
							height="1152"
							alt={photos[sample][before ? 0 : 1]}
							fetchPriority="high"
						/>
					</div>
					<figcaption className={styles.transport}>
						<button type="button" aria-label="Previous example" onClick={() => step(-1)}>
							<ChevronLeft size={19} />
						</button>
						<span aria-live="polite">
							{names[sample]} · {before ? "Original photo" : "Style preview"}
						</span>
						<button type="button" aria-label="Next example" onClick={() => step(1)}>
							<ChevronRight size={19} />
						</button>
					</figcaption>
				</figure>
				<div className={styles.result} ref={resultRef} data-clarity-mask="true" hidden={browsing} />
				<div className={styles.controls}>
					<fieldset className={styles.choices} ref={controls} disabled={locked}>
						<legend>Choose your animal</legend>
						<div className={styles.animals}>
							{(["surprise", ...ANIMALS] as const).map((item) => (
								<label key={item}>
									<input
										type="radio"
										name="animal"
										value={item}
										checked={item === choice}
										onChange={() => select(item)}
									/>
									<span className={styles.thumb}>
										{item === "surprise" ? (
											<Shuffle size={25} aria-hidden />
										) : (
											<img src={photo(item)} width="648" height="1152" alt="" />
										)}
										{item === choice && <Check className={styles.check} size={18} aria-hidden />}
									</span>
									{item === "surprise" ? "Surprise me" : names[item]}
								</label>
							))}
						</div>
					</fieldset>
					<div
						className={styles.imageEditor}
						onClickCapture={(event) => {
							// Both editor buttons open the same input. Count only the picker click.
							if (event.target instanceof HTMLInputElement && event.target.type === "file")
								trackPortraitAction("animal-twin", "upload_clicked");
						}}
					>
						{children}
					</div>
				</div>
			</section>
			<section className={styles.examples} aria-labelledby="pairings">
				<h2 id="pairings">Four animal twins, four distinct looks</h2>
				<p>
					Compare each photo with its style preview. Choose a look to use it with your own portrait.
				</p>
				<div className={styles.gallery}>
					{ANIMALS.map((animal) => (
						<button
							type="button"
							key={animal}
							disabled={locked}
							onClick={() => {
								select(animal);
								controls.current
									?.querySelector<HTMLInputElement>(`input[value="${animal}"]`)
									?.focus({ preventScroll: true });
								document.getElementById("image-editor")?.scrollIntoView({ block: "start" });
							}}
							aria-label={"Use " + names[animal] + " style"}
						>
							<span className={styles.twoFrames}>
								<img
									loading="lazy"
									src={photo(animal, true)}
									width="648"
									height="1152"
									alt={photos[animal][0]}
								/>
								<img
									loading="lazy"
									src={photo(animal)}
									width="648"
									height="1152"
									alt={photos[animal][1]}
								/>
							</span>
							<span className={styles.galleryCaption}>
								<strong>{names[animal]}</strong>
								<span>{photos[animal][2]}</span>
								<ArrowUpRight size={19} aria-hidden />
							</span>
						</button>
					))}
				</div>
			</section>
		</>
	);
}
