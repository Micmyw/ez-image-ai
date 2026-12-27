import { ANIMALS, type Animal } from "./paths";

export const names = {
	fox: "Fox",
	deer: "Deer",
	cat: "Cat",
	leopard: "Snow leopard",
} as const;

const directions: Record<Animal, string> = {
	fox: "a red fox with copper fur and black-tipped ears. Dress the person in a rust mohair coat with black knit cuffs against a cool blue-grey background",
	deer: "a fallow deer with warm brown eyes and white spots. Dress the person in a sand and ivory jacquard wrap with a sculptural collar against a sage backdrop",
	cat: "a black domestic cat with amber eyes. Dress the person in a glossy black silk jacket with a fine gold detail against a golden ochre backdrop",
	leopard:
		"a snow leopard with smoky rosettes. Dress the person in a textured grey wool coat, charcoal flecks and a wide folded collar against a pale silver backdrop",
};

export function animalPrompt(animal: Animal) {
	return [
		"Make one vertical 9:16 high-fashion studio photograph of the person in the reference beside one real animal. Keep the person's identity, age, facial geometry, skin texture and tone, hair, and signature details. Preserve their natural expression without beauty retouching.",
		"Pair them with " + directions[animal] + ".",
		"Frame the pair close together, side by side in the same studio light. Keep both faces, eyes and ears fully in frame with clear margins. Stagger their heights naturally and echo the head angle and gaze. Keep the animal anatomically correct at a realistic scale with natural fur. Use soft directional light, detailed textiles and an uncluttered seamless background.",
		"One continuous portrait. No hybrid features, face swap, costumes, extra people, captions, borders or collage.",
	].join(" ");
}

// Pick once for a draft. A network retry keeps the same prompt and submission identity.
export function drawAnimal(previous?: Animal): Animal {
	const choices = ANIMALS.filter((key) => key !== previous);
	return choices[Math.floor(Math.random() * choices.length)]!;
}
