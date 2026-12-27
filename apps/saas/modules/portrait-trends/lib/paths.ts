export const ANIMAL_PATH = "/what-animal-do-i-look-like-ai";
export const FRONT_ROW_PATH = "/fashion-show-front-row-ai";
export const ANIMALS = ["fox", "deer", "cat", "leopard"] as const;
export type Animal = (typeof ANIMALS)[number];
export type AnimalChoice = Animal | "surprise";

export function isAnimalChoice(value: unknown): value is AnimalChoice {
	return value === "surprise" || ANIMALS.some((animal) => animal === value);
}

export function animalChoice(value: unknown): AnimalChoice {
	return isAnimalChoice(value) ? value : "surprise";
}
