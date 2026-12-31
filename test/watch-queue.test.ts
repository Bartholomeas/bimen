import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { takeWatchLock } from "../host/lock-file.ts";
import { drainFileIn, localRunsHere } from "../host/machine.ts";
import { operatorPauseFileIn } from "../host/operator-pause.ts";
import { publishWatchQueue, type WatchQueue } from "../host/watch-queue.ts";
import { anotherMachineLocks, lockOfAnotherMachine } from "./locks-in-a-remote.ts";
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
		world.githubOf(BETA).addIssue({ number: 5, labels: ["run:mac"], blockers: [3] });
		let queue: WatchQueue | undefined;
		world.afterEachTick.push(() => {
			queue = JSON.parse(readFileSync(join(world.runsRoot, ".watch-queue.json"), "utf8"));
			world.controller.abort();
		});
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.deepEqual(
			queue?.next.map(({ repository, number }) => `${repository}#${number}`),
			[`${ALPHA}#1`, `${BETA}#4`, `${ALPHA}#2`],
		);
		assert.deepEqual(queue?.plan, [
			{ repository: BETA, number: 3, state: "running", wave: 0 },
			{ repository: ALPHA, number: 1, state: "queued", wave: 1, position: 1 },
			{ repository: BETA, number: 4, state: "queued", wave: 1, position: 2 },
			{ repository: ALPHA, number: 2, state: "queued", wave: 1, position: 3 },
			{ repository: BETA, number: 5, state: "planned", wave: 1, position: 4 },
		]);
		assert.deepEqual(
			localRunsHere(world.runsRoot)
				.filter((run) => run.processAlive)
				.map((run) => `${run.facts.repository}#${run.facts.issue}`),
			[`${BETA}#3`],
		);
		assert.ok(localRunsHere(world.runsRoot).some((run) => run.facts.repository === BETA && run.facts.issue === 3));
	},
);

for (const [end, body, state] of [
	["ready", "", "landing"],
	["ready-fast", "Fake engine: finish-ready-fast", "landing"],
	["continue", "Fake engine: continue", "planned"],
] as const) {
	test(
		`a run that ended as ${end} and waits for its publication is forecast as ${state}`,
		TEST_THAT_STARTS_PROCESSES,
		async () => {
			const world = watchWorld([ALPHA], { realPauseMs: 20 });
			Object.assign(world.parts, { readDisk: () => ({ available: 100n, size: 100n }) });
			world.writeConfig({ ...CONFIG, repositories: [ALPHA] });
			world.githubOf(ALPHA).addIssue({ number: 7, labels: ["run:mac"], created_at: minutesAgo(1) }).body = body;
			const finished: string[] = [];
			world.afterEachTick.push(({ number }) => {
				const [run] = localRunsHere(world.runsRoot);
				if (run && !run.processAlive && run.hasResult) {
					const queue: WatchQueue = JSON.parse(readFileSync(join(world.runsRoot, ".watch-queue.json"), "utf8"));
					finished.push(...(queue.plan ?? []).map((entry) => entry.state));
				}
				if (finished.length || number > 40) {
					world.controller.abort();
				}
			});
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			assert.deepEqual(finished, [state], world.lines.join("\n"));
		},
	);
}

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

test("draining publishes the whole graph and forecasts dependency waves without current candidates", async () => {
	const world = watchWorld([ALPHA, BETA]);
	Object.assign(world.parts, { readDisk: () => ({ available: 100n, size: 100n }) });
	world.writeConfig(CONFIG);
	const github = world.githubOf(ALPHA);
	const beta = world.githubOf(BETA);
	const labels = ["run:mac"];
	const created_at = minutesAgo(1);
	const queueFile = join(world.runsRoot, ".watch-queue.json");
	let queue: WatchQueue | undefined;
	world.afterEachTick.push((tick) => {
		if (tick.number === 1) {
			writeFileSync(drainFileIn(world.runsRoot), "");
			github.addIssue({ number: 1, labels, created_at });
			github.addIssue({ number: 2, labels, created_at, blockers: [1] });
			github.addIssue({ number: 3, labels, created_at, blockers: [2] });
			github.addIssue({ number: 4, labels, created_at });
			github.addIssue({ number: 5 });
			github.addIssue({ number: 6, labels, blockers: [5] });
			github.addIssue({ number: 7, labels, blockers: [8] });
			github.addIssue({ number: 8, labels, blockers: [7] });
			github.addIssue({ number: 9, labels, blockers: [8] });
			beta.addIssue({ number: 1, labels, created_at, blockers: [3] });
			beta.addIssue({ number: 2, labels, created_at });
			beta.addIssue({ number: 3, labels, created_at });
			return;
		}
		queue = JSON.parse(readFileSync(queueFile, "utf8"));
		world.controller.abort();
	});
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.equal(queue?.held, "draining");
	assert.deepEqual(queue?.next, []);
	assert.deepEqual(queue?.waits, []);
	assert.deepEqual(queue?.plan, [
		{ repository: ALPHA, number: 1, state: "planned", wave: 1, position: 1 },
		{ repository: BETA, number: 2, state: "planned", wave: 1, position: 2 },
		{ repository: ALPHA, number: 4, state: "planned", wave: 1, position: 3 },
		{ repository: BETA, number: 3, state: "planned", wave: 1, position: 4 },
		{ repository: ALPHA, number: 2, state: "planned", wave: 2, position: 5 },
		{ repository: BETA, number: 1, state: "planned", wave: 2, position: 6 },
		{ repository: ALPHA, number: 3, state: "planned", wave: 3, position: 7 },
		{ repository: ALPHA, number: 5, state: "outside", reason: "unmarked" },
		{ repository: ALPHA, number: 6, state: "outside", reason: "blocked" },
		{ repository: ALPHA, number: 7, state: "outside", reason: "loop" },
		{ repository: ALPHA, number: 8, state: "outside", reason: "loop" },
		{ repository: ALPHA, number: 9, state: "outside", reason: "loop" },
	]);
});

test("package tickets inherit assignment, but outside dependents wait for the package merge", async () => {
	const world = watchWorld([ALPHA]);
	Object.assign(world.parts, { readDisk: () => ({ available: 100n, size: 100n }) });
	world.writeConfig({ ...CONFIG, repositories: [ALPHA] });
	const github = world.githubOf(ALPHA);
	const labels = ["run:mac"];
	github.addIssue({ number: 1, labels });
	github.addIssue({ number: 2, parent: 1 });
	github.addIssue({ number: 3, parent: 1, blockers: [2] });
	github.addIssue({ number: 4 });
	github.addIssue({ number: 5, parent: 4 });
	github.addIssue({ number: 6, parent: 4 });
	github.addIssue({ number: 7, labels, blockers: [2] });
	github.addIssue({ number: 8, labels, blockers: [1] });
	mkdirSync(world.runsRoot, { recursive: true });
	writeFileSync(operatorPauseFileIn(world.runsRoot), "");
	let queue: WatchQueue | undefined;
	world.afterEachTick.push(() => {
		queue = JSON.parse(readFileSync(join(world.runsRoot, ".watch-queue.json"), "utf8"));
		world.controller.abort();
	});
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(queue?.plan, [
		{ repository: ALPHA, number: 2, state: "queued", wave: 1, position: 1 },
		{ repository: ALPHA, number: 3, state: "planned", wave: 2, position: 2 },
		{ repository: ALPHA, number: 1, state: "planned", wave: 3, position: 3 },
		{ repository: ALPHA, number: 7, state: "planned", wave: 4, position: 4 },
		{ repository: ALPHA, number: 8, state: "planned", wave: 4, position: 5 },
		{ repository: ALPHA, number: 4, state: "outside", reason: "unmarked" },
		{ repository: ALPHA, number: 5, state: "outside", reason: "unmarked" },
		{ repository: ALPHA, number: 6, state: "outside", reason: "unmarked" },
	]);
});

test("a live remote claim counts even when the issue is assigned to another place", async () => {
	const world = watchWorld([ALPHA]);
	Object.assign(world.parts, { readDisk: () => ({ available: 100n, size: 100n }) });
	world.writeConfig({ ...CONFIG, repositories: [ALPHA] });
	const github = world.githubOf(ALPHA);
	const labels = ["run:mac"];
	github.addIssue({ number: 1, labels: ["run:linux"] });
	github.addIssue({ number: 2, labels, blockers: [1] });
	github.addIssue({ number: 3, labels: ["run:linux"] });
	github.addIssue({ number: 4, labels, blockedBy: [{ issue: 1, repository: BETA }] });
	github.addIssue({ number: 5, labels: [...labels, "needs-owner"] });
	github.addIssue({ number: 6, labels: [...labels, "stop"] });
	github.addIssue({ number: 7, labels: [...labels, "engine:other"] });
	const bare = world.repositories[0]?.bare;
	assert.ok(bare);
	anotherMachineLocks(bare, 1, lockOfAnotherMachine("alpha-1-builder-1", world.parts.now() + 60_000));
	let queue: WatchQueue | undefined;
	world.afterEachTick.push(() => {
		queue = JSON.parse(readFileSync(join(world.runsRoot, ".watch-queue.json"), "utf8"));
		world.controller.abort();
	});
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(queue?.plan, [
		{ repository: ALPHA, number: 1, state: "running", wave: 0 },
		{ repository: ALPHA, number: 2, state: "planned", wave: 1, position: 1 },
		{ repository: ALPHA, number: 3, state: "outside", reason: "elsewhere" },
		{ repository: ALPHA, number: 4, state: "outside", reason: "unknown" },
		{ repository: ALPHA, number: 5, state: "outside", reason: "owner" },
		{ repository: ALPHA, number: 6, state: "outside", reason: "stopped" },
		{ repository: ALPHA, number: 7, state: "outside", reason: "unknown" },
	]);
});

test("the queue file drops the plan tail before any waits or next starts", () => {
	const { runsRoot } = watchWorld([]);
	const lock = takeWatchLock(runsRoot);
	assert.equal(typeof lock, "object");
	if (typeof lock === "string") {
		throw new Error(lock);
	}
	try {
		const next = [{ repository: ALPHA, number: 1, kind: "build" }] as const;
		const waits = [{ repository: ALPHA, number: 2, reason: "Waiting for #1 — bientôt" }];
		const plan: NonNullable<WatchQueue["plan"]> = Array.from({ length: 1_100 }, (_, index) => ({
			repository: ALPHA,
			number: index + 1,
			state: index === 0 ? "queued" : "planned",
			wave: index === 0 ? 1 : 2,
			position: index + 1,
		}));
		publishWatchQueue(runsRoot, lock, { observedAt: Date.now(), repositories: [ALPHA], next, waits, plan }, 10_000);
		const content = readFileSync(join(runsRoot, ".watch-queue.json"), "utf8");
		const published: WatchQueue & { version: number } = JSON.parse(content);
		assert.equal(published.version, 1);
		assert.ok(Buffer.byteLength(content) <= 65_536);
		assert.deepEqual(published.next, next);
		assert.deepEqual(published.waits, waits);
		assert.ok(published.plan && published.plan.length > 0 && published.plan.length < plan.length);
		assert.deepEqual(published.plan, plan.slice(0, published.plan.length));
	} finally {
		lock.release();
	}
});
