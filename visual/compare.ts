import { visualDependency } from "./dependencies.ts";

export type Viewport = { width: number; height: number };
export type Raster = Viewport & { data: Buffer };
type Pipeline = {
	metadata(): Promise<{ format?: string; pages?: number }>;
	autoOrient(): Pipeline;
	toColourspace(space: "srgb"): Pipeline;
	ensureAlpha(): Pipeline;
	raw(): Pipeline;
	png(): Pipeline;
	toBuffer(): Promise<Buffer>;
	toBuffer(options: { resolveWithObject: true }): Promise<{ data: Buffer; info: Viewport }>;
};
type Sharp = (input: Buffer, options: { limitInputPixels: number } | { raw: Viewport & { channels: 4 } }) => Pipeline;
type Pixelmatch = (
	reference: Buffer,
	actual: Buffer,
	diff: Buffer,
	width: number,
	height: number,
	options: { threshold: number; includeAA: boolean },
) => number;

const MAX_PIXELS = 16_777_216;
const FORMATS = ["gif", "heif", "jpeg", "png", "tiff", "webp"];

export async function decodeRaster(input: Buffer, label: string): Promise<Raster> {
	const sharp = await visualDependency<Sharp>("sharp");
	try {
		const image = sharp(input, { limitInputPixels: MAX_PIXELS });
		const { format = "", pages = 1 } = await image.metadata();
		if (!FORMATS.includes(format) || pages !== 1) {
			throw Error("Unsupported format");
		}
		const { data, info } = await image.autoOrient().toColourspace("srgb").ensureAlpha().raw().toBuffer({
			resolveWithObject: true,
		});
		return { data, width: info.width, height: info.height };
	} catch {
		throw Error(`Cannot read ${label} as a single raster image (${MAX_PIXELS} pixel limit).`);
	}
}

function png(sharp: Sharp, { data, width, height }: Raster): Promise<Buffer> {
	return sharp(data, { raw: { width, height, channels: 4 } })
		.png()
		.toBuffer();
}

export async function encodeRaster(raster: Raster): Promise<Buffer> {
	return png(await visualDependency<Sharp>("sharp"), raster);
}

function sideBySide(reference: Raster, actual: Raster): Raster {
	const { width, height } = reference;
	const data = Buffer.allocUnsafe(reference.data.length * 2);
	const stride = width * 4;
	for (let start = 0; start < reference.data.length; start += stride) {
		reference.data.copy(data, start * 2, start, start + stride);
		actual.data.copy(data, start * 2 + stride, start, start + stride);
	}
	return { data, width: width * 2, height };
}

function overlayPixels(reference: Buffer, actual: Buffer): Buffer {
	const blended = Buffer.allocUnsafe(reference.length);
	for (let i = 0; i < reference.length; i += 4) {
		const a = reference.readUInt8(i + 3);
		const b = actual.readUInt8(i + 3);
		const sum = a + b;
		for (let channel = i; channel < i + 3; channel++) {
			blended[channel] = sum ? Math.round((reference.readUInt8(channel) * a + actual.readUInt8(channel) * b) / sum) : 0;
		}
		blended[i + 3] = Math.round(sum / 2);
	}
	return blended;
}

export async function compareRasters(reference: Raster, actual: Raster) {
	const { width, height } = reference;
	if (actual.width !== width || actual.height !== height) {
		throw Error(`Dimension mismatch: reference is ${width}×${height}, actual is ${actual.width}×${actual.height}.`);
	}
	const [sharp, pixelmatch] = await Promise.all([
		visualDependency<Sharp>("sharp"),
		visualDependency<Pixelmatch>("pixelmatch"),
	]);
	const data = Buffer.allocUnsafe(reference.data.length);
	pixelmatch(reference.data, actual.data, data, width, height, { threshold: 0, includeAA: true });
	return {
		pair: await png(sharp, sideBySide(reference, actual)),
		overlay: await png(sharp, { data: overlayPixels(reference.data, actual.data), width, height }),
		diff: await png(sharp, { data, width, height }),
	};
}

export async function compareImages(
	reference: Buffer,
	actual: Buffer,
): Promise<{ pair: Buffer; overlay: Buffer; diff: Buffer }> {
	return compareRasters(await decodeRaster(reference, "reference"), await decodeRaster(actual, "actual"));
}
