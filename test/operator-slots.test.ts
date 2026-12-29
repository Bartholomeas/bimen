import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { operatorPauseFileIn } from "../host/operator-pause.ts";
import { OPERATOR_SLOTS_FILE, readOperatorSlots, writeOperatorSlots } from "../host/operator-slots.ts";
import { limenWorld } from "./limen-world.ts";
import { ALPHA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST } from "./watch-world.ts";

test("operator slots persist atomically as a nonnegative safe integer and default clears only the override", async () => {
	const world = limenWorld();
	const runsRoot = world.parts.watch.environment.LIMEN_RUNS_DIR;
	assert.ok(runsRoot);
	const config = join(runsRoot, "config.json");
	mkdirSync(dirname(config), { recursive: true });
	writeFileSync(
		config,
		JSON.stringify({ repositories: [ALPHA], places: ["mac"], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL }),
	);
	writeFileSync(operatorPauseFileIn(runsRoot), "");
	assert.equal(readOperatorSlots(runsRoot), undefined);

	assert.equal(await dispatch(["watch", "slots", "0", "--config", config], world.parts), 0);
	assert.equal(readOperatorSlots(runsRoot), 0);
	assert.equal(readFileSync(join(runsRoot, OPERATOR_SLOTS_FILE), "utf8"), "0\n");
	assert.equal(await dispatch(["watch", "slots", "3", "--config", config], world.parts), 0);
	assert.equal(readOperatorSlots(runsRoot), 3);
	assert.equal(await dispatch(["watch", "slots", "default", "--config", config], world.parts), 0);
	assert.equal(readOperatorSlots(runsRoot), undefined);
	assert.equal(readFileSync(operatorPauseFileIn(runsRoot), "utf8"), "");
});

test("operator slots fail closed for invalid, oversized, unreadable and linked markers", (t) => {
	const root = mkdtempSync(join(tmpdir(), "bimen-slots-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	assert.equal(readOperatorSlots(root), undefined);
	const marker = join(root, OPERATOR_SLOTS_FILE);
	for (const value of ["", "-1\n", "1.5\n", "1e2\n", "9007199254740992\n", "1\n2\n", `${"9".repeat(65)}\n`]) {
		writeFileSync(marker, value);
		assert.equal(readOperatorSlots(root), null, JSON.stringify(value));
	}
	rmSync(marker);
	const destination = join(root, "actual");
	writeFileSync(destination, "2\n");
	symlinkSync(destination, marker);
	assert.equal(readOperatorSlots(root), null);
	rmSync(marker);
	mkdirSync(marker);
	assert.equal(readOperatorSlots(root), null);
});

test("operator target command validates integers before changing persistent state", async () => {
	const world = limenWorld();
	const runsRoot = world.parts.watch.environment.LIMEN_RUNS_DIR;
	assert.ok(runsRoot);
	const config = join(runsRoot, "config.json");
	mkdirSync(dirname(config), { recursive: true });
	writeFileSync(
		config,
		JSON.stringify({ repositories: [ALPHA], places: ["mac"], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL }),
	);
	writeOperatorSlots(runsRoot, 4);
	for (const bad of ["-1", "+1", "1.0", "1e2", "9007199254740992", "NaN"]) {
		assert.equal(await dispatch(["watch", "slots", bad, "--config", config], world.parts), 2);
		assert.equal(readOperatorSlots(runsRoot), 4);
	}
});
