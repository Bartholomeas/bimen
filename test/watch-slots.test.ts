import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { localRunsHere } from "../host/machine.ts";
import { operatorPauseFileIn } from "../host/operator-pause.ts";
import { readOperatorSlots, writeOperatorSlots } from "../host/operator-slots.ts";
import { runMarksOf } from "./fake-gh.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, FAKE_MODEL, minutesAgo, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const CONFIG = {
	repositories: [ALPHA],
	places: ["mac"],
	limits: { mostRunsAtOneTime: 3, ...TIMES_LONGER_THAN_A_TEST },
	engine: FAKE_MODEL,
};

test(
	"live worker target reductions never stop runs, zero blocks starts, and a raised target admits queued issues",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA], { realPauseMs: 20 });
		world.writeConfig(CONFIG);
		const github = world.githubOf(ALPHA);
		for (let number = 1; number <= 7; number++) {
			github.addIssue({ number, labels: ["run:mac"], body: "Fake engine: wait-for-the-test" });
		}
		const finish = (issue: number) =>
			writeFileSync(join(world.folderOf(`alpha-${issue}-builder-1`).record, "go-on"), "");
		const target = (n: number) => writeOperatorSlots(world.runsRoot, n);
		const steps = [
			{ live: [1, 2, 3], act: () => target(5) },
			{ live: [1, 2, 3, 4, 5], act: () => target(3) },
			{ live: [1, 2, 3, 4, 5], act: () => finish(2) },
			{ live: [1, 3, 4, 5], act: () => finish(4) },
			{ live: [1, 3, 5], act: () => finish(1) },
			{ live: [3, 5, 6], act: () => target(0) },
			{ live: [3, 5, 6], act: () => finish(5) },
			{ live: [3, 6], act: () => target(3) },
			{ live: [3, 6, 7], act: () => world.controller.abort() },
		];
		world.afterEachTick.push(({ number }) => {
			const live = localRunsHere(world.runsRoot)
				.filter((r) => r.processAlive)
				.map((r) => r.facts.issue)
				.sort();
			const step = steps[0];
			assert.ok(step);
			assert.ok(number < 150, `Expected ${step.live}, saw ${live}`);
			if (live.join() === step.live.join()) {
				steps.shift();
				step.act();
			}
		});
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.equal(steps.length, 0);
		assert.equal(readOperatorSlots(world.runsRoot), 3);
	},
);

test(
	"operator target does not bypass pause and clearing it allows later starts",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA]);
		world.writeConfig(CONFIG);
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 1, labels: ["run:mac"], created_at: minutesAgo(1) });
		writeOperatorSlots(world.runsRoot, 1);
		const pause = operatorPauseFileIn(world.runsRoot);
		writeFileSync(pause, "");
		world.afterEachTick.push((tick) => {
			if (tick.number === 1) {
				assert.equal(runMarksOf(github, 1).length, 0, world.lines.join("\n"));
				rmSync(pause);
			}
			if (github.pullRequests.length === 1 && localRunsHere(world.runsRoot).length === 0) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.equal(github.pullRequests.length, 1, world.lines.join("\n"));
	},
);
