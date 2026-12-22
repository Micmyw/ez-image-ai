import { describe, expect, it } from "vitest";

import { areaBounds, type Edit, type Mark, resolveMarks, sampleMark } from "./blur";

describe("PNG review", () => {
	it("replaces the selected effect as one undo step and keeps the other marks intact", () => {
		const whole: Mark = { ...sampleMark, shape: "whole", points: [] };
		const brush: Mark = { ...sampleMark, shape: "brush" };
		const face: Mark = { ...sampleMark, effect: "pixelate" };
		const edits: Edit[] = [whole, brush, face, { coverIndex: 2 }];
		const covered = resolveMarks(edits, 4);
		expect(covered).toEqual([whole, brush, { ...face, effect: "cover" }]);
		expect(resolveMarks(edits, 3)).toEqual([whole, brush, face]);
		expect(face.effect).toBe("pixelate");
		expect(resolveMarks(edits, 4)).toEqual(covered);
		expect(resolveMarks([...edits, { coverIndex: 0 }], 5)).toEqual(covered);
	});

	it("keeps area indexes stable across multiple cover operations and new selections", () => {
		const edits: Edit[] = [
			sampleMark,
			{ coverIndex: 0 },
			{ ...sampleMark, shape: "rectangle", effect: "pixelate" },
			{ coverIndex: 1 },
		];
		expect(resolveMarks(edits, 4).map((m) => m.effect)).toEqual(["cover", "cover"]);
		expect(resolveMarks(edits, 3).map((m) => m.effect)).toEqual(["cover", "pixelate"]);
	});

	it("frames reversed selections and clips brush edges to the export grid", () => {
		expect(
			areaBounds(
				{
					...sampleMark,
					points: [
						{ x: 0.75, y: 0.6 },
						{ x: 0.125, y: 0.1 },
					],
				},
				1200,
				800,
			),
		).toEqual({ left: 150, right: 900, top: 80, bottom: 480 });
		expect(
			areaBounds(
				{
					...sampleMark,
					shape: "brush",
					size: 10,
					points: [
						{ x: 0.2, y: 0.03 },
						{ x: 1, y: 0.2 },
						{ x: 0.5, y: 0.4 },
					],
				},
				1200,
				800,
			),
		).toEqual({ left: 200, right: 1200, top: 0, bottom: 360 });
	});
});
