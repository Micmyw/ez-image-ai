import {
	HUNGRY_CAT_ACTIONS as timing,
	HUNGRY_CAT_BEATS,
	HUNGRY_CAT_LINES as lines,
	HUNGRY_CAT_TITLE,
	matchesHungryCatSelection,
} from "./hungry-cat";
import type { VideoV1Input } from "./video-v1";

// Freeze this script with its preset. Changes after release need a new contract.
export const HUNGRY_CAT_CONTRACT = "hungry-cat-pov-2026-12-29.1";

// Use MiniMax H3's reference-generation layout inside the existing single
// prompt field. Shot times are editing instructions, not visible clock text.
function time(ms: number) {
	return "00:" + (ms / 1000).toFixed(3).padStart(6, "0");
}

function say(text: string) {
	return `<d>[English] ${text}</d>`;
}

const shots = [
	`Empty bed for a blink. Gray-green duvet in front, open closet left, pale wood dresser right with one green plastic bottle upright near its edge. At ${time(timing.land)}, <Subject 1> jumps onto the duvet, jolting the phone. Its nose comes inches from the lens. The flash blows out its fur for a beat, then settles. At ${time(timing.wake)}, <Subject 1> (S1) moves its jaw slightly and says in a dry, mid-pitched adult male voice, ${say(lines.wake)} At ${time(timing.stare)}, it shuts its mouth and stares straight through the camera.`,
	`From behind, <Subject 1> stands on hind legs against a beige wall, scratching rapidly with both front paws. The phone shakes slightly. Claws rasp against paint. At ${time(timing.turn)}, <Subject 1> (S1) spins, steps toward the lens on two legs and shouts in the same voice, ${say(lines.wall)}`,
	"The camera looks down in a static wide shot. Blank wall fills most of the frame. Low in the corner on the carpet, <Subject 1> (S1) sits by the baseboard, bows its head, covers both eyes with its paws and sobs absurdly loudly. Its shoulders heave. Hold the awkward distance.",
	`Back over the duvet. At ${time(timing.ask)}, <Subject 1> (S1) pops up beside the bed, tilts its head and asks very politely, ${say(lines.ask)} At ${time(timing.reply)}, the unseen sleepy owner (S2) says in an off-screen voiceover, ${say(lines.reply)} The cat's mouth stays completely closed during the reply. At ${time(timing.yowl)}, <Subject 1> (S1) grabs both sides of its head, leans back and lets out a furious yowl at the ceiling.`,
	`Wide from the pillow, the same duvet mound below. At the foot of the bed <Subject 1> (S1) stands on its hind legs beside the dresser. A black baseball bat first appears, held upright in the paw on screen left. Staring into the lens, <Subject 1> (S1) says calmly, ${say(lines.water)} At ${time(timing.bottle)}, still staring, it uses its free paw on screen right to tip the green bottle off the dresser. The bat stays upright and never swings. The bottle falls out of frame. One hollow plastic clunk, a tiny camera flinch, cut to end.`,
] as const;

export const HUNGRY_CAT_PROMPT = [
	"subject_definitions:",
	"<Subject 1> is the single cat in <Picture 1>, the uploaded reference photo.",
	"summary:",
	"[reference generation] A 15-second vertical 9:16 talking-cat meme. Over five hard-cut phone shots, <Subject 1> tries increasingly ridiculous ways to get breakfast from a sleepy owner.",
	"retention_analysis:",
	"<Subject 1> (all five shots): fully_preserved - Match the cat's face, eyes, ears, coat pattern, build, paws and tail throughout. Keep its feline anatomy when upright. Discard the photo's pose, background and lighting. Only this cat is visible, with no people, human hands, extra limbs, costumes or other animals.",
	"detailed_description:",
	"Live-action, sleepy owner's handheld phone POV from a pillow in a dark bedroom, low and slightly crooked. Harsh phone flash only, glowing eyes, hard shadows, dark corners, sensor noise and slight motion blur. No warm lamps, portrait lighting, bokeh, fades or zooms.",
	"From the first frame through the last, overlay the exact clock string given for each shot in small bold white letters with a thin black outline at the exact CENTER of the screen. No space before lowercase am. Keep the clock fixed on screen even as the camera moves. Replace it instantly at each hard cut. No other text or dialogue subtitles. Never read the clock aloud.",
	...HUNGRY_CAT_BEATS.map(({ at, clock }, i) => {
		const start = i === 0 ? "Clock reads" : `At ${time(at)}, hard cut. Clock reads`;
		return `[Shot ${i + 1}] ${start} "${clock}". ${shots[i]}`;
	}),
	"overall_soundscape:",
	"Quiet bedroom tone recorded on a phone. Fabric rustles, claws scrape, a sob, a yowl and a plastic clunk align with the actions. Speak all five English lines exactly once, in order, with no overlap. S1 is always the same talking cat, lips synced to its four lines. S2 is a distinct sleepy voice behind the camera, heard only in shot 4. No narration.",
	"non_diegetic_music: N/A",
].join("\n");

// Browsers submit the public preset title. Expand before fingerprinting, review and pricing.
export function resolveVideoPreset(request: VideoV1Input): VideoV1Input {
	if (!("hungryCat" in request) || request.hungryCat === undefined) return request;
	if (
		!matchesHungryCatSelection(request) ||
		!request.inputAssetId ||
		request.prompt !== HUNGRY_CAT_TITLE
	)
		throw new Error("VIDEO_MODEL_SELECTION_UNSUPPORTED");
	return { ...request, prompt: HUNGRY_CAT_PROMPT };
}
