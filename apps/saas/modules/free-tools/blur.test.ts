import { describe, expect, it } from "vitest";

import {
	areaBounds,
	type Edit,
	faceEllipse,
	isReviewArea,
	type Mark,
	resolveMarks,
	sampleMark,
} from "./blur";

describe("PNG review", () => {
	it("moves a single clear window without changing review indexes or losing the previous focus on undo", () => {
		const focus: Mark = { ...sampleMark, background: true };
		const moved: Mark = {
			...focus,
			shape: "rectangle",
			points: [
				{ x: 0.9, y: 0.8 },
				{ x: 0.2, y: 0.1 },
			],
		};
		const edits: Edit[] = [focus, sampleMark, moved, { coverIndex: 0 }, { coverIndex: 1 }];
		expect(resolveMarks(edits, 2)).toEqual([focus, sampleMark]);
		expect(resolveMarks(edits, 3)).toEqual([moved, sampleMark]);
		expect(resolveMarks(edits, 5)).toEqual([moved, { ...sampleMark, effect: "cover" }]);
	});
	it("converts every local edit in one undo step without covering the background or whole photo", () => {
		const focus: Mark = { ...sampleMark, background: true };
		const whole: Mark = { ...sampleMark, shape: "whole", points: [] };
		const brush: Mark = { ...sampleMark, shape: "brush", effect: "pixelate" };
		const rect: Mark = { ...sampleMark, shape: "rectangle", effect: "cover" };
		const marks = [sampleMark, focus, brush, rect, whole];
		const edits: Edit[] = [...marks, { coverIndex: "all" }, sampleMark];
		const covered = resolveMarks(edits, 6);
		expect(covered.filter(isReviewArea).map((mark) => mark.effect)).toEqual([
			"cover",
			"cover",
			"cover",
		]);
		expect(covered[1]).toBe(focus);
		expect(covered[4]).toBe(whole);
		expect(resolveMarks(edits, 5)).toEqual(marks);
		expect(resolveMarks(edits, 7).at(-1)).toBe(sampleMark);
	});
	it.each([
		[1200, 800],
		[800, 1200],
	])("centers a tap on %i by %i and clips it only at the photo edge", (width, height) => {
		const area = (x: number, y: number) =>
			areaBounds(
				{ ...sampleMark, points: faceEllipse({ x, y }, 20, width, height) },
				width,
				height,
			);
		const bounds = area(0.5, 0.5);
		expect(bounds.right - bounds.left).toBeCloseTo(160);
		expect(bounds.bottom - bounds.top).toBeCloseTo(200);
		const corner = area(1, 0);
		expect(corner.left).toBeCloseTo(width - 80);
		expect(corner.right).toBe(width);
		expect(corner.top).toBe(0);
		expect(corner.bottom).toBeCloseTo(100);
	});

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
