import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	fsyncSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { inPrivateRecord, type RunRecord } from "./record.ts";
import { VISUAL_DECISION } from "./visual-plan.ts";

const REPORT = "visual-report.html";
type Format = "png" | "jpg" | "webp";
type Pair = { reference: Format; actual: Format; findings: string };
export type RejectedTarget = { readonly target: string; readonly findings: string };

function format(bytes: Buffer): Format {
	if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
		return "jpg";
	}
	if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") {
		return "webp";
	}
	return "png";
}

function isFormat(value: unknown): value is Format {
	return value === "png" || value === "jpg" || value === "webp";
}

function pairName(head: string, number: number): string {
	if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(head) || !Number.isSafeInteger(number) || number < 1) {
		throw Error("Invalid visual evidence revision or target number.");
	}
	return `visual-${head}-${number}`;
}

function writePrivate(dir: string, name: string, content: string | Buffer): void {
	const pending = join(dir, `.pending-${randomUUID()}`);
	const file = openSync(pending, "wx", 0o600);
	try {
		try {
			writeFileSync(file, content);
			fsyncSync(file);
		} finally {
			closeSync(file);
		}
		renameSync(pending, join(dir, name));
	} catch (error) {
		unlinkSync(pending);
		throw error;
	}
}

function updateRecord(record: RunRecord, write: (dir: string) => void): void {
	const written = inPrivateRecord(record.dir, (dir) => {
		write(dir);
		const folder = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY);
		try {
			fsyncSync(folder);
		} finally {
			closeSync(folder);
		}
		return true;
	});
	if (!written) {
		throw Error("Cannot securely open the private visual evidence record.");
	}
}

export function saveVisualPair(
	record: RunRecord,
	head: string,
	number: number,
	reference: Buffer,
	actual: Buffer,
	findings: string,
): void {
	const name = pairName(head, number);
	const pair: Pair = { reference: format(reference), actual: format(actual), findings };
	updateRecord(record, (dir) => {
		writePrivate(dir, `${name}-reference.${pair.reference}`, reference);
		writePrivate(dir, `${name}-actual.${pair.actual}`, actual);
		writePrivate(dir, `${name}.json`, JSON.stringify(pair));
	});
}

function readPair(dir: string, name: string): Pair {
	const file = openSync(join(dir, `${name}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (!fstatSync(file).isFile()) {
			throw Error("Invalid visual evidence record.");
		}
		const pair: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (
			!pair ||
			typeof pair !== "object" ||
			!("reference" in pair && isFormat(pair.reference)) ||
			!("actual" in pair && isFormat(pair.actual)) ||
			!("findings" in pair && typeof pair.findings === "string")
		) {
			throw Error("Invalid visual evidence record.");
		}
		return { reference: pair.reference, actual: pair.actual, findings: pair.findings };
	} finally {
		closeSync(file);
	}
}

export function rejectedVisualTargets(recordDir: string, head: string): readonly RejectedTarget[] {
	if (!existsSync(join(recordDir, VISUAL_DECISION))) {
		return [];
	}
	const rejected = inPrivateRecord(recordDir, (dir) => {
		const decision: { head: string; targets: string[] } = JSON.parse(readFileSync(join(dir, VISUAL_DECISION), "utf8"));
		return decision.head === head
			? decision.targets
					.map((target, index) => ({ target, findings: readPair(dir, pairName(head, index + 1)).findings }))
					.filter(({ findings }) => findings)
			: [];
	});
	if (!rejected) {
		throw Error("Cannot securely open the private visual evidence record.");
	}
	return rejected;
}

function evidenceSection(name: string, pair: Pair, active: boolean): string {
	const findings = pair.findings.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
	return `<section id="${name}" aria-label="Selected evidence"${active ? "" : " hidden"}>
		<h2>Review findings</h2>
		<p class="findings">${findings}</p>
		<ul class="originals">
			<li><a href="${name}-reference.${pair.reference}">Full-resolution reference</a></li>
			<li><a href="${name}-actual.${pair.actual}">Full-resolution implementation</a></li>
		</ul>
	</section>`;
}

export function writeVisualReport(record: RunRecord, heads: readonly string[], targetCount: number): void {
	const latest = heads.at(-1);
	if (!latest || !Number.isSafeInteger(targetCount) || targetCount < 1) {
		throw Error("A visual report needs revisions and targets.");
	}
	updateRecord(record, (dir) => {
		const targets = Array.from({ length: targetCount }, (_, index) => index + 1);
		const sections = heads.flatMap((head) =>
			targets.map((number) => {
				const name = pairName(head, number);
				return evidenceSection(name, readPair(dir, name), head === latest && number === 1);
			}),
		);
		writePrivate(
			dir,
			REPORT,
			`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src file:; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Visual review history</title>
<style>
:root { color-scheme: light dark; }
body { margin: 0; font: 1rem/1.5 system-ui, sans-serif; background: Canvas; color: CanvasText; }
main { max-width: 76rem; margin: auto; padding: 1.25rem; }
h1, h2 { line-height: 1.2; }
h1 { margin-top: 0; }
code { overflow-wrap: anywhere; }
:focus-visible { outline: 2px solid LinkText; outline-offset: 3px; }
[hidden] { display: none !important; }
.context { border-inline-start: .25rem solid LinkText; padding-inline-start: 1rem; }
.controls, .originals { display: flex; flex-wrap: wrap; align-items: end; gap: .75rem 1.5rem; }
.controls select { display: block; max-width: min(100%, 20rem); }
.controls label { max-width: 100%; }
fieldset { margin: 0; min-width: 0; }
fieldset label, #zoom-control { display: inline-block; margin-inline-end: .75rem; }
.findings { white-space: pre-wrap; overflow-wrap: anywhere; }
#status:empty { margin: 0; }
.originals { padding-inline-start: 1.25rem; }
#pair { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 20rem), 1fr)); gap: 1rem; }
figure { margin: 0; min-width: 0; }
figcaption { font-weight: 600; margin-bottom: .35rem; }
.viewport { overflow: auto; border: 1px solid GrayText; background: color-mix(in srgb, CanvasText 7%, Canvas); }
.viewport img, .viewport canvas { display: block; max-width: 100%; height: auto; }
main:has(#full:checked) .viewport :is(img, canvas) { max-width: none; }
</style>
</head>
<body>
<main>
	<h1>Visual review history</h1>
	<div class="context">
		<p>Owner decision needed for the latest reviewed revision <code>${latest}</code>.</p>
		<p>Reply on the issue with <code>Accept visual ${latest}</code> to accept that revision, or <code>Iterate visual</code> to request another revision. Add optional feedback on the next line.</p>
		<p>This private report works offline and takes no action.</p>
	</div>
	<div class="controls" id="controls" hidden>
		<label>Revision <select id="revision">${heads.map((head, index) => `<option value="${head}"${head === latest ? " selected" : ""}>Review ${index + 1}${head === latest ? " (latest)" : ""} · ${head.slice(0, 12)}</option>`).join("")}</select></label>
		<label>Target <select id="target">${targets.map((number) => `<option value="${number}">Target ${number}</option>`).join("")}</select></label>
		<fieldset><legend>Comparison</legend>
			<label><input name="comparison" type="radio" value="pair" checked> Side by side</label>
			<label><input name="comparison" type="radio" value="overlay"> Overlay</label>
			<label><input name="comparison" type="radio" value="diff"> Pixel difference</label>
		</fieldset>
		<label id="zoom-control"><input id="full" type="checkbox"> Show at 100%</label>
	</div>
	<p id="selection" aria-live="polite"></p>
	${sections.join("\n")}
	<noscript><p>JavaScript is required to switch revisions or compare images here. The original images for the latest revision and first target are linked above.</p></noscript>
	<p id="overlay-controls" hidden><label>Implementation opacity <input id="opacity" type="range" min="0" max="100" value="50"></label></p>
	<p id="status" role="status"></p>
	<div id="pair" hidden>
		<figure><figcaption>Reference</figcaption><div class="viewport" role="region" aria-label="Reference image viewport" tabindex="0"><img id="reference" alt="Reference image"></div></figure>
		<figure><figcaption>Implementation</figcaption><div class="viewport" role="region" aria-label="Implementation screenshot viewport" tabindex="0"><img id="actual" alt="Implementation screenshot"></div></figure>
	</div>
	<figure id="composite" hidden>
		<figcaption id="composite-caption"></figcaption>
		<div class="viewport" role="region" aria-label="Comparison viewport" tabindex="0">
			<canvas id="canvas" role="img" aria-labelledby="composite-caption">Open the original images above to compare them.</canvas>
		</div>
	</figure>
</main>
<script>${COMPARISON_SCRIPT}</script>
</body>
</html>`,
		);
	});
}

const COMPARISON_SCRIPT = `
const byId = (id) => document.getElementById(id);
const revision = byId('revision');
const target = byId('target');
const opacity = byId('opacity');
const reference = byId('reference');
const actual = byId('actual');
const pair = byId('pair');
const composite = byId('composite');
const canvas = byId('canvas');
const status = byId('status');
let selected = document.querySelector('section:not([hidden])');
let rendering;
let images;
let flattened;

function updateSelection() {
	flattened = undefined;
	selected.hidden = true;
	selected = byId('visual-' + revision.value + '-' + target.value);
	selected.hidden = false;
	byId('selection').textContent = 'Target ' + target.value + ' at revision ' + revision.value;
	const [referenceLink, actualLink] = selected.querySelectorAll('a');
	reference.src = referenceLink.href;
	actual.src = actualLink.href;
	images = Promise.all([reference.decode(), actual.decode()]);
	display();
}

async function display() {
	const request = rendering = Symbol();
	const mode = document.querySelector('[name="comparison"]:checked').value;
	const overlay = mode === 'overlay';
	byId('overlay-controls').hidden = !overlay;
	pair.hidden = true;
	composite.hidden = true;
	status.textContent = '';
	try {
		await images;
		if (request !== rendering) return;
		if (mode === 'pair') {
			canvas.width = canvas.height = 0;
			pair.hidden = false;
			return;
		}
		drawComparison(overlay);
		byId('composite-caption').textContent = overlay
			? 'Overlay. Adjust the implementation opacity to compare with the reference.'
			: 'Pixel difference. Black pixels match. Brighter pixels differ more.';
		composite.hidden = false;
	} catch {
		if (request !== rendering) return;
		status.textContent = 'Cannot display this comparison. Try opening the original images above.';
	}
}

function drawComparison(overlay) {
	const width = Math.max(reference.naturalWidth, actual.naturalWidth);
	const height = Math.max(reference.naturalHeight, actual.naturalHeight);
	if (canvas.width !== width || canvas.height !== height) {
		canvas.width = width;
		canvas.height = height;
	}
	const context = canvas.getContext('2d');
	context.fillStyle = 'white';
	context.fillRect(0, 0, width, height);
	context.drawImage(reference, 0, 0);
	if (!flattened) {
		flattened = document.createElement('canvas');
		flattened.width = width;
		flattened.height = height;
		const layer = flattened.getContext('2d');
		layer.fillStyle = 'white';
		layer.fillRect(0, 0, width, height);
		layer.drawImage(actual, 0, 0);
	}
	context.save();
	if (overlay) context.globalAlpha = Number(opacity.value) / 100;
	else context.globalCompositeOperation = 'difference';
	context.drawImage(flattened, 0, 0);
	context.restore();
}

revision.addEventListener('change', updateSelection);
target.addEventListener('change', updateSelection);
for (const mode of document.querySelectorAll('[name="comparison"]')) mode.addEventListener('change', display);
opacity.addEventListener('input', display);
byId('controls').hidden = false;
updateSelection();
`;
