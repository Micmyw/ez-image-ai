import { PORTRAIT_TOOL_PATHS } from "@repo/config/homepage-ideas";

export const ANIMAL_PATH = PORTRAIT_TOOL_PATHS["animal-twin"];
export const FRONT_ROW_PATH = PORTRAIT_TOOL_PATHS["front-row"];
export const HUNGRY_CAT_PATH = PORTRAIT_TOOL_PATHS["hungry-cat"];
export const ANIMALS = ["fox", "deer", "cat", "leopard"] as const;
export type Animal = (typeof ANIMALS)[number];
export type AnimalChoice = Animal | "surprise";

export function isAnimalChoice(value: unknown): value is AnimalChoice {
	return value === "surprise" || ANIMALS.some((animal) => animal === value);
}

export function animalChoice(value: unknown): AnimalChoice {
	return isAnimalChoice(value) ? value : "surprise";
}
