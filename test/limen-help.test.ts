import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { COMMANDS, wordsOf } from "../bin/commands.ts";
import { dispatch } from "../bin/dispatch.ts";
import { packageFacts } from "../bin/parts.ts";
import { limenWorld } from "./limen-world.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("bimen with no argument, bimen help, --help and -h print the same help, which lists each command of the table once", async () => {
	const shown: string[] = [];
	for (const argv of [[], ["help"], ["--help"], ["-h"]]) {
		const { script, parts } = limenWorld();
		assert.equal(await dispatch(argv, parts), 0, argv.join(" "));
		shown.push(script.shown());
	}
	assert.equal(new Set(shown).size, 1);
	const help = shown[0] ?? "";
	assert.match(
		help,
		/^Bimen starts short agent runs from labelled GitHub issues\.\n\nUsage: bimen <command> \[flags\]$/m,
	);
	for (const command of [
		"watch",
		"apps create",
		"doctor",
		"repo add",
		"update",
		"tui install",
		"tui update",
		"version",
		"help",
	]) {
		assert.match(help, new RegExp(`^  ${command}\\b`, "m"));
	}
	assert.match(help, /^ {2}tui \[flags\] +Open the terminal\s+dashboard\.$/m);
	const words = COMMANDS.map(wordsOf);
	assert.equal(new Set(words).size, words.length, "no two rows of the table have the same words");
});

test("bimen version and --version print the version of package.json, and the short commit only in the checkout of Limen", async () => {
	const folder = mkdtempSync(join(tmpdir(), "limen-checkout-"));
	const checkout = limenWorld(
		{ git: { status: 0, stdout: `${folder}\nabc1234\n`, stderr: "" } },
		{ package: { version: "1.0.0-alpha.0", engines: ">=24", folder } },
	);
	assert.equal(await dispatch(["version"], checkout.parts), 0);
	assert.equal(checkout.script.shown(), "bimen 1.0.0-alpha.0 (commit abc1234)\n");
	assert.deepEqual(
		checkout.calls.map(({ binary, call }) => `${binary} ${call.argv.join(" ")} in ${call.cwd}`),
		[`git rev-parse --show-toplevel --short HEAD in ${folder}`],
	);
	const inAnotherRepository = limenWorld({ git: { status: 0, stdout: `${root}\nabc1234\n`, stderr: "" } });
	assert.equal(await dispatch(["--version"], inAnotherRepository.parts), 0);
	assert.equal(inAnotherRepository.script.shown(), "bimen 1.0.0-alpha.0\n");
	const noGit = limenWorld();
	assert.equal(await dispatch(["version"], noGit.parts), 0);
	assert.equal(noGit.script.shown(), "bimen 1.0.0-alpha.0\n");
	const extra = limenWorld();
	assert.equal(await dispatch(["version", "--short"], extra.parts), 2);
	assert.equal(extra.script.shown(), "bimen: Unknown option '--short'\n");
});

test("the facts of the package are the version and the engines range of package.json", () => {
	assert.deepEqual(packageFacts(root), { version: "1.0.0-alpha.0", engines: ">=24", folder: root });
});
