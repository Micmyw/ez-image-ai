import type { MarketingMessages } from "@repo/i18n";
import { XIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { MAX_OBJECTS } from "../lib/motion-regions";
import { prepareScene, type PreparedScene, traceObject } from "../lib/motion-scenes";
import { MotionStack } from "./MotionStack";

export function MotionLayerEditor({
	image,
	initial,
	current,
	labels,
	cancel,
	apply,
}: {
	image: ImageBitmap;
	initial: PreparedScene;
	current: PreparedScene;
	labels: MarketingMessages["home"]["motionPhoto"];
	cancel: () => void;
	apply: (art: PreparedScene) => void;
}) {
	const copy = labels.editor;
	const [stack, setStack] = useState(current.masks.length > 0);
	const [invalid, setInvalid] = useState(false);
	const [art, setArt] = useState(current);
	const { width, height, masks } = art;
	const canvas = useRef<HTMLCanvasElement>(null);
	const path = useRef<Path2D | null>(null);
	const full = masks.length >= MAX_OBJECTS;
	const paint = useCallback(() => {
		if (!canvas.current || stack) return;
		const ctx = canvas.current.getContext("2d")!;
		ctx.fillStyle = "#17141c";
		ctx.fillRect(0, 0, width, height);
		ctx.drawImage(image, 0, 0, width, height);
		ctx.fillStyle = "#100e2188";
		ctx.fillRect(0, 0, width, height);
		for (const part of art.parts.slice(1)) ctx.drawImage(part, 0, 0);
	}, [art, height, image, width, stack]);
	useEffect(paint, [paint]);

	return (
		<div className="motion-edit">
			<div className="motion-formats">
				<button
					type="button"
					disabled={!masks.length}
					aria-pressed={stack}
					onClick={() => setStack(true)}
				>
					{labels.layers}
				</button>
				<button type="button" aria-pressed={!stack} onClick={() => setStack(false)}>
					{copy.draw}
				</button>
			</div>
			<div className="motion-stage">
				{stack ? (
					<MotionStack art={art} copy={labels} />
				) : (
					<div className="motion-image">
						<canvas
							ref={canvas}
							width={width}
							height={height}
							aria-label={copy.draw}
							onPointerDown={(event) => {
								if (full || !event.isPrimary || event.button !== 0) return;
								setInvalid(false);
								const node = event.currentTarget;
								node.setPointerCapture(event.pointerId);
								path.current = new Path2D();
								path.current.moveTo(
									(event.nativeEvent.offsetX * width) / node.clientWidth,
									(event.nativeEvent.offsetY * height) / node.clientHeight,
								);
							}}
							onPointerMove={(event) => {
								const node = event.currentTarget;
								if (!path.current || !node.hasPointerCapture(event.pointerId)) return;
								path.current.lineTo(
									(event.nativeEvent.offsetX * width) / node.clientWidth,
									(event.nativeEvent.offsetY * height) / node.clientHeight,
								);
								paint();
								const ctx = node.getContext("2d")!;
								ctx.strokeStyle = "#ffda9c";
								ctx.lineWidth = (2 * width) / node.clientWidth;
								ctx.stroke(path.current);
							}}
							onLostPointerCapture={() => {
								path.current = null;
								paint();
							}}
							onPointerUp={(event) => {
								if (!path.current || !event.currentTarget.hasPointerCapture(event.pointerId))
									return;
								const mask = traceObject(path.current, art);
								path.current = null;
								if (!mask) return setInvalid(true);
								setArt(prepareScene(image, [...masks, mask]));
							}}
						/>
					</div>
				)}
			</div>
			{!stack && (
				<p role={invalid ? "alert" : undefined}>
					{invalid ? copy.retry : full ? copy.limit : copy.trace}
				</p>
			)}
			<div className="motion-parts">
				{art.parts.slice(1).map((part, i) => (
					<button
						key={i}
						type="button"
						aria-label={copy.remove + " " + (i + 1)}
						onClick={() => {
							const next = masks.filter((_, index) => index !== i);
							setInvalid(false);
							if (!next.length) setStack(false);
							setArt(prepareScene(image, next));
						}}
					>
						<canvas
							width={80}
							height={64}
							aria-hidden="true"
							ref={(node) => {
								if (!node) return;
								const ctx = node.getContext("2d")!;
								ctx.clearRect(0, 0, 80, 64);
								const scale = Math.min(80 / width, 64 / height);
								ctx.drawImage(
									part,
									(80 - width * scale) / 2,
									(64 - height * scale) / 2,
									width * scale,
									height * scale,
								);
							}}
						/>
						<XIcon size={14} />
					</button>
				))}
				<button
					type="button"
					className="motion-link"
					onClick={() => {
						setInvalid(false);
						setStack(initial.masks.length > 0);
						setArt(initial);
					}}
				>
					{copy.reset}
				</button>
			</div>
			<div className="motion-footer">
				<button type="button" className="motion-link" onClick={cancel}>
					{copy.cancel}
				</button>
				<button
					type="button"
					className="motion-primary"
					disabled={!masks.length}
					onClick={() => apply(art)}
				>
					{copy.apply}
				</button>
			</div>
		</div>
	);
}
