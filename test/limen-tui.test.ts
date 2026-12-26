import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { limenWorld } from "./limen-world.ts";

test("a missing dashboard points to the install command", async () => {
	const { parts, script } = limenWorld();
	assert.equal(await dispatch(["tui"], parts), 1);
	assert.match(script.shown(), /bimen tui install/);
});

for (const action of ["install", "update"]) {
	test(`tui ${action} rejects extra arguments before fetching anything`, async () => {
		const { parts, calls } = limenWorld();
		assert.equal(await dispatch(["tui", action, "other"], parts), 2);
		assert.deepEqual(calls, []);
	});
}

for (const failed of ["git", "go"]) {
	test(`a failed ${failed} step leaves the dashboard and no temporary checkout`, async () => {
		const { parts, script } = limenWorld({
			git: { status: 0, stdout: "", stderr: "" },
			[failed]: { status: 1, stdout: "", stderr: "step failed" },
		});
		const folder = join(parts.watch.home, ".local", "libexec", "bimen");
		mkdirSync(folder, { recursive: true });
		const binary = join(folder, "tui");
		writeFileSync(binary, "previous dashboard");
		assert.equal(await dispatch(["tui", "update"], parts), 1);
		assert.match(script.shown(), /step failed/);
		assert.deepEqual(readdirSync(folder), ["tui"]);
		assert.equal(readFileSync(binary, "utf8"), "previous dashboard");
	});
}
