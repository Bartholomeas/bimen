import { compareImages } from "../visual/compare.ts";
import type { Tool, ToolResult } from "./pi-api.ts";
import { imageMime } from "./visual-model.ts";

type Pair = { reference: Buffer; actual: Buffer };
const image = (bytes: Buffer, mimeType = "image/png") => ({
	type: "image" as const,
	data: bytes.toString("base64"),
	mimeType,
});
const text = (value: string): ToolResult => ({ content: [{ type: "text", text: value }], details: {} });

export function visualCompareTool(count: number, read: (number: number) => Promise<Pair>): Tool {
	return {
		name: "visual_compare",
		label: "Compare visual target",
		description: "Inspect current HEAD captures against one assigned design. Diagnostic only; no model verdict.",
		parameters: {
			type: "object",
			properties: { target: { type: "integer", minimum: 1, maximum: count } },
			required: ["target"],
			additionalProperties: false,
		},
		async execute(_id, { target }) {
			if (typeof target !== "number" || !Number.isInteger(target) || target < 1 || target > count) {
				return text(`Choose a target from 1 to ${count}.`);
			}
			let pair: Pair;
			try {
				pair = await read(target);
			} catch {
				return text("Check the assigned reference, actual.png and head.txt for this revision.");
			}
			const { reference, actual } = pair;
			const mime = imageMime(reference);
			if (!mime || imageMime(actual) !== "image/png") {
				return text("Use a PNG, JPEG or WebP reference and a PNG capture.");
			}
			try {
				const views = await compareImages(reference, actual);
				const result = text(
					"Reference on left, capture on right; overlay; diagnostic diff. Ignore minor rendering noise.",
				);
				result.content.push(image(views.pair), image(views.overlay), image(views.diff));
				return result;
			} catch {
				const result = text(
					"Reference then capture. Additional views unavailable. The operator can check optional dependencies with node bin/visual-compare.ts --help in the Bimen installation.",
				);
				result.content.push(image(reference, mime), image(actual));
				return result;
			}
		},
	};
}
