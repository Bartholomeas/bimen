import { lstatSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { EXIT_WHEN_THE_USAGE_IS_WRONG, endCommand, exitCodeOf, isCommandEnd } from "../cli/end.ts";
import { capture, isLoopback, type RenderSource } from "../visual/capture.ts";
import { compareRasters, decodeRaster, encodeRaster, type Raster } from "../visual/compare.ts";
import { readRegular } from "../visual/files.ts";

const HELP = `Usage: node <Bimen release>/bin/visual-compare.ts --reference <file> --actual <file or loopback URL> --out <new dir>

Compare local raster screenshots or .html/.htm prototypes. Only --actual can be a URL.
Use HTTP(S) at localhost, 127.0.0.1, or [::1], without URL credentials.
Rendering uses a fresh sandboxed Chromium context. Prototypes can load assets
in their own directory tree; loopback pages can use their own origin only.
Captures use the screenshot's dimensions, or 1280×720 if both inputs render.
Screenshots are not resized. Differences alone do not affect the exit code.
Writes reference.png, actual.png, pair.png (reference on the left), overlay.png,
and diff.png to a new private directory whose parent already exists.

Optional setup (Node 24; run once per dependency update):
  deps="\${XDG_DATA_HOME:-$HOME/.local/share}/limen/visual-deps"
  mkdir -p -m 700 "$deps"
  chmod 700 "$deps"
  cp "<installed Bimen release>/visual/package.json" "<installed Bimen release>/visual/package-lock.json" "$deps/"
  (cd "$deps" && npm ci --ignore-scripts --no-audit --no-fund)

Use an absolute XDG_DATA_HOME if set. Install only from the trusted Bimen manifests.
For HTML or URL input, use an already installed Chromium. Set
BIMEN_CHROMIUM_EXECUTABLE to its absolute executable path if Playwright's matching
Chromium is not cached. This command never downloads a browser.`;

type Source = { raster: Raster } | RenderSource;

async function fileSource(path: string, label: string): Promise<Source> {
	const body = await readRegular(path, label);
	const extension = extname(path).toLowerCase();
	return extension === ".html" || extension === ".htm"
		? { path, html: body }
		: { raster: await decodeRaster(body, label) };
}

async function visualCompareCommand(args: string[]): Promise<void> {
	const { values, tokens } = parseArgs({
		args,
		tokens: true,
		options: {
			help: { type: "boolean", short: "h" },
			reference: { type: "string" },
			actual: { type: "string" },
			out: { type: "string" },
		},
	});
	if (values.help) {
		console.log(HELP);
		return;
	}
	const { reference, actual, out } = values;
	const options = tokens.flatMap((token) => (token.kind === "option" ? [token.name] : []));
	if (!reference || !actual || !out || options.length !== new Set(options).size) {
		throw endCommand("Provide one --reference, --actual and --out. See --help.", EXIT_WHEN_THE_USAGE_IS_WRONG);
	}
	const actualUrl = URL.parse(actual);
	if (actualUrl && !isLoopback(actualUrl)) {
		throw endCommand(
			"--actual must be a file or an HTTP(S) loopback URL without credentials.",
			EXIT_WHEN_THE_USAGE_IS_WRONG,
		);
	}
	if (URL.parse(reference)) {
		throw endCommand("--reference must be a local file.", EXIT_WHEN_THE_USAGE_IS_WRONG);
	}
	const output = resolve(out);
	try {
		if (lstatSync(output, { throwIfNoEntry: false })) {
			throw Error("--out must name a new directory.");
		}
		const ref = await fileSource(resolve(reference), "reference");
		const seen = actualUrl ? { url: actualUrl } : await fileSource(resolve(actual), "actual");
		const { width, height } = [ref, seen].find((source) => "raster" in source)?.raster ?? { width: 1280, height: 720 };
		const viewport = { width, height };
		const renderedRef = "raster" in ref ? ref.raster : await decodeRaster(await capture(ref, viewport), "reference");
		const renderedActual = "raster" in seen ? seen.raster : await decodeRaster(await capture(seen, viewport), "actual");
		const { pair, overlay, diff } = await compareRasters(renderedRef, renderedActual);
		const artifacts = {
			"reference.png": await encodeRaster(renderedRef),
			"actual.png": await encodeRaster(renderedActual),
			"pair.png": pair,
			"overlay.png": overlay,
			"diff.png": diff,
		};
		await mkdir(output, { mode: 0o700 });
		for (const [name, data] of Object.entries(artifacts)) {
			await writeFile(join(output, name), data, { mode: 0o600, flag: "wx" });
		}
	} catch (error) {
		throw endCommand(error instanceof Error ? error.message : String(error), 1);
	}
	console.log(`Wrote visual comparison to ${output}`);
}

try {
	await visualCompareCommand(process.argv.slice(2));
} catch (error) {
	process.exitCode = isCommandEnd(error) ? exitCodeOf(error) : EXIT_WHEN_THE_USAGE_IS_WRONG;
	const [message] = (error instanceof Error ? error.message : String(error)).split("\n");
	console.error(`visual-compare: ${message}`);
}
