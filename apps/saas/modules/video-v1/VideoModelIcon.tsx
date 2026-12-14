import { ModelBrandIcon } from "@media/components/ImageModelIcon";
import type { VideoModelDefinition } from "@repo/config/video-models";
import { Aperture, Clapperboard } from "lucide-react";

const brands = {
	MiniMax: "minimax",
	Seedance: "bytedance",
	Gemini: "gemini",
	Kling: "kling",
	Veo: "google",
} as const;

export function VideoModelIcon({
	family,
	size = 20,
}: {
	family: VideoModelDefinition["family"];
	size?: number;
}) {
	if (family === "MAGI") return <Clapperboard size={size} aria-hidden="true" />;
	if (family === "HappyWan") return <Aperture size={size} aria-hidden="true" />;
	return <ModelBrandIcon brand={brands[family]} size={size} />;
}
