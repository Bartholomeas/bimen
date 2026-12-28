import assert from "node:assert/strict";
import { readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { openRunRecord } from "../extension/record.ts";
import { saveVisualPair, writeVisualReport } from "../extension/visual-report.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const heads = ["a".repeat(40), "b".repeat(40), "c".repeat(40), "d".repeat(40)];
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const JPEG = Buffer.from([255, 216, 255, 224]);
const UNTRUSTED = '<img src="https://example.invalid/leak" onerror="alert(1)"> & <script>alert(2)</script>';

test("the private report travels with all four revisions and their original target images", () => {
	const dir = tempFolderOfATest("visual-report-");
	const record = openRunRecord(join(dir, "record"));
	const expected: Buffer[] = [];
	for (const [index, head] of heads.entries()) {
		for (const target of [1, 2]) {
			const reference = Buffer.concat([JPEG, Buffer.from([target, index])]);
			const actual = Buffer.concat([PNG, Buffer.from([target, index])]);
			saveVisualPair(record, head, target, reference, actual, `Review ${index + 1}, target ${target}\n${UNTRUSTED}`);
			expected.push(reference, actual);
		}
	}
	const moved = join(dir, "archived record");
	renameSync(record.dir, moved);
	writeVisualReport(openRunRecord(moved), heads, 2);
	const report = readFileSync(join(moved, "visual-report.html"), "utf8");
	for (const [index, head] of heads.entries()) {
		assert.ok(report.includes(`Review ${index + 1}, target 1`));
		assert.ok(report.includes(`Review ${index + 1}, target 2`));
		assert.ok(report.includes(head));
	}
	assert.ok(report.includes(`Accept visual ${heads.at(-1)}`));
	assert.ok(report.includes("Iterate visual"));
	assert.ok(report.includes('&lt;img src="https://example.invalid/leak" onerror="alert(1)"&gt; &amp;'));
	assert.ok(!report.includes(UNTRUSTED));

	const evidence = [...report.matchAll(/<a href="([^"]+)"/g)].map(([, name]) => {
		assert.ok(name);
		assert.equal(name, basename(name));
		return readFileSync(join(moved, name));
	});
	assert.deepEqual(evidence, expected);
	for (const name of readdirSync(moved)) {
		assert.equal(statSync(join(moved, name)).mode & 0o077, 0, name);
	}
});

test("invalid evidence names cannot escape the run record", () => {
	const record = openRunRecord(tempFolderOfATest("visual-report-paths-"));
	for (const [head, target] of [
		["../../report", 1],
		["a".repeat(40), 0],
		["a".repeat(40), 1.5],
	] as const) {
		assert.throws(() => saveVisualPair(record, head, target, PNG, PNG, "findings"));
	}
	assert.deepEqual(readdirSync(record.dir), []);
});

test("writing the report does not write through an existing link", () => {
	const dir = tempFolderOfATest("visual-report-link-");
	const record = openRunRecord(join(dir, "record"));
	const unrelated = join(dir, "unrelated");
	writeFileSync(unrelated, "keep this");
	for (const head of heads) {
		saveVisualPair(record, head, 1, PNG, PNG, "findings");
	}
	symlinkSync(unrelated, record.path("visual-report.html"));
	writeVisualReport(record, heads, 1);
	assert.equal(readFileSync(unrelated, "utf8"), "keep this");
	assert.match(readFileSync(record.path("visual-report.html"), "utf8"), /Visual review history/);
});
