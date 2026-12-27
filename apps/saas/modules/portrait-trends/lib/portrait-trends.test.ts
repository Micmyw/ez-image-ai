import { videoModelInputSchema, videoModelReceiptInputSchema } from "@repo/config/video-models";
import { describe, expect, it } from "vitest";

import { safeAuthDraftReturnPath } from "../../auth/lib/auth-draft-storage";
import { studioTool as happyWanTool } from "../../happywan/studio";
import { imageToolReturnHref, sanitizeToolReturnPath } from "../../media/lib/tool-return-path";
import { parseVideoDraft, serializeVideoDraft } from "../../video-v1/draft-storage";
import {
	changeVideoDraft,
	createVideoSubmissionConfirmation,
	parseVideoConfirmation,
	restoreVideoDraft,
	validateVideoDraft,
	videoRequestFor,
} from "../../video-v1/model";
import { animalPrompt, drawAnimal } from "./animal";
import { frontRowSettings, frontRowTool } from "./front-row-draft";
import { ANIMALS, ANIMAL_PATH, animalChoice } from "./paths";

describe("Animal twin portraits", () => {
	it.each(ANIMALS)(
		"keeps the %s portrait directive and the chosen return URL together",
		(animal) => {
			const prompt = animalPrompt(animal);
			expect(prompt).toContain("9:16");
			expect(prompt).toContain("identity");
			expect(prompt).toContain("side by side");
			expect(prompt).toContain(animal);
			expect(animalChoice(animal)).toBe(animal);
			const href = imageToolReturnHref({ returnPath: ANIMAL_PATH, returnLook: animal });
			expect(href).toBe(ANIMAL_PATH + "?look=" + animal);
			expect(sanitizeToolReturnPath(href + "&resume=workspace")).toBe(href + "&resume=workspace");
			expect(safeAuthDraftReturnPath(href + "&asset=discard")).toBe(href);
			expect(sanitizeToolReturnPath("/photo-to-figurine?look=" + animal)).toBeNull();
			expect(ANIMALS).toContain(drawAnimal());
			expect(drawAnimal(animal)).not.toBe(animal);
		},
	);
	it("keeps a surprise out of the URL and rejects another tool's preset, duplicate fields and unsafe returns", () => {
		expect(animalChoice("guitar")).toBe("surprise");
		expect(imageToolReturnHref({ returnPath: ANIMAL_PATH, returnLook: "surprise" })).toBe(
			ANIMAL_PATH,
		);
		for (const query of [
			"look=guitar",
			"look=fox&look=cat",
			"lang=fr",
			"look=fox&returnTo=anywhere",
			"look=fox#other",
		]) {
			expect(sanitizeToolReturnPath(ANIMAL_PATH + "?" + query)).toBeNull();
		}
		expect(safeAuthDraftReturnPath(ANIMAL_PATH + "?look=guitar")).toBe(ANIMAL_PATH);
	});
});

describe("Front row guest, account draft and submission", () => {
	it("never allows text-only generation and defaults to a silent, styled guest", () => {
		const draft = frontRowTool.initialDraft;
		expect(draft).toMatchObject({
			frontRow: "couture-v1",
			sound: false,
			mode: "image-to-video",
			duration: 8,
			aspectRatio: "9:16",
			resolution: "720p",
		});
		expect(validateVideoDraft(draft)).toBeTruthy();
		expect(happyWanTool.accepts(draft)).toBe(false);
		expect(frontRowTool.accepts(happyWanTool.initialDraft)).toBe(false);
	});
	it.each(["couture-v1", "original-v1"] as const)(
		"keeps immutable %s directions across sign-in and uncertain retries",
		(frontRow) => {
			for (const sound of [true, false]) {
				const draft = changeVideoDraft(frontRowTool.initialDraft, {
					...frontRowSettings(frontRow, sound),
					inputAssetId: "private-portrait",
				});
				expect(validateVideoDraft(draft)).toBeNull();
				expect(draft.prompt).toContain(
					frontRow === "original-v1" ? "Keep the outfit" : "sculptural folds",
				);
				expect(draft.prompt).toContain(sound ? "Original location ambience" : "Silent shot");
				for (const marker of [
					"Image1",
					"0-2 seconds",
					"2-5 seconds",
					"5-8 seconds",
					"stays seated",
				])
					expect(draft.prompt).toContain(marker);
				for (const owner of ["guest", "owner-a"]) {
					const saved = serializeVideoDraft(draft, owner);
					const restored = parseVideoDraft(saved, owner)!;
					expect(restored).toMatchObject({
						frontRow,
						sound,
						inputAssetId: null,
						mode: "image-to-video",
					});
					expect(frontRowTool.accepts(restored)).toBe(true);
					expect(parseVideoDraft(saved, "owner-b")).toBeNull();
				}
				const request = videoRequestFor(draft);
				expect(videoModelInputSchema.parse(request)).toEqual(request);
				expect(videoModelReceiptInputSchema.parse(request)).toEqual(request);
				const pending = createVideoSubmissionConfirmation(
					"owner-a",
					request,
					"123",
					null,
					() => "same-key",
				);
				const raw = JSON.stringify(pending);
				const restored = parseVideoConfirmation(raw, "owner-a")!;
				expect(restored).toEqual(pending);
				expect(frontRowTool.accepts(restoreVideoDraft(restored.input.request))).toBe(true);
				expect(parseVideoConfirmation(raw, "owner-b")).toBeNull();
				for (const patch of [
					{ duration: 5 },
					{ resolution: "1080p" },
					{ aspectRatio: "16:9" },
					{ sound: !sound },
					{ mode: "text-to-video" },
					{ inputAssetId: undefined },
					{ prompt: "walk on the runway" },
					{ frontRow: "other" },
					{ productKey: "video-happywan-prime" },
				]) {
					expect(videoModelInputSchema.safeParse({ ...request, ...patch }).success).toBe(false);
				}
			}
		},
	);
});
