import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { localRunsHere } from "../host/machine.ts";
import { operatorPauseFileIn } from "../host/operator-pause.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, BETA, FAKE_MODEL, minutesAgo, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const CONFIG = {
	repositories: [ALPHA, BETA],
	places: ["mac"],
	limits: { mostRunsAtOneTime: 1, ...TIMES_LONGER_THAN_A_TEST },
	engine: FAKE_MODEL,
};

test(
	"the published queue preserves Watch's two-repository start order and includes candidates beyond available slots",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA, BETA]);
		Object.assign(world.parts, { readDisk: () => ({ available: 100n, size: 100n }) });
		world.writeConfig(CONFIG);
		for (const [repository, numbers] of [
			[ALPHA, [1, 2]],
			[BETA, [3, 4]],
		] as const) {
			const github = world.githubOf(repository);
			for (const number of numbers) {
				github.addIssue({ number, labels: ["run:mac"], created_at: minutesAgo(number) });
			}
		}
		let queue: { next: { repository: string; number: number }[] } | undefined;
		world.afterEachTick.push(() => {
			queue = JSON.parse(readFileSync(join(world.runsRoot, ".watch-queue.json"), "utf8"));
			world.controller.abort();
		});
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.deepEqual(
			queue?.next.map(({ repository, number }) => `${repository}#${number}`),
			[`${ALPHA}#1`, `${BETA}#4`, `${ALPHA}#2`],
		);
		assert.deepEqual(
			localRunsHere(world.runsRoot)
				.filter((run) => run.processAlive)
				.map((run) => `${run.facts.repository}#${run.facts.issue}`),
			[`${BETA}#3`],
		);
		assert.ok(localRunsHere(world.runsRoot).some((run) => run.facts.repository === BETA && run.facts.issue === 3));
	},
);

test(
	"operator pause publishes held and still records eligible candidates without starting one",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA]);
		Object.assign(world.parts, { readDisk: () => ({ available: 100n, size: 100n }) });
		world.writeConfig({ ...CONFIG, repositories: [ALPHA] });
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 7, labels: ["run:mac"], created_at: minutesAgo(1) });
		mkdirSync(world.runsRoot, { recursive: true });
		writeFileSync(operatorPauseFileIn(world.runsRoot), "");
		let queue: { held?: string; next: { repository: string; number: number }[] } | undefined;
		world.afterEachTick.push(() => {
			queue = JSON.parse(readFileSync(join(world.runsRoot, ".watch-queue.json"), "utf8"));
			world.controller.abort();
		});
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.equal(queue?.held, "paused");
		assert.deepEqual(queue?.next, [{ repository: ALPHA, number: 7, kind: "build" }]);
		assert.equal(localRunsHere(world.runsRoot).filter((run) => run.processAlive).length, 0);
	},
);
