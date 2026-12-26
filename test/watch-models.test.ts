import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, FAKE_MODEL, minutesAgo, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const config = {
	repositories: [ALPHA],
	places: ["mac"],
	engine: FAKE_MODEL,
	models: { Astra: { provider: "other", model: "astra-v1", thinking: "medium" } },
	limits: TIMES_LONGER_THAN_A_TEST,
};

const api = await fakeGitHubOfThisFile();

test(
	"a builder profile and effort reach Pi and the run record but not the reviewer",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = reviewWorld(api, "Fake reviewer: approve", {
			labels: ["run:mac", "review", "Model:ASTRA", "effort:HIGH"],
		});
		const { world, github } = review;
		world.writeConfig(config);
		review.stopWhen(review.endedOrAsked);
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.deepEqual(review.marks(), ["alpha-7-builder-1 ready", "alpha-7-reviewer-2 approve"]);
		for (const label of ["model:astra", "effort:low", "effort:medium", "effort:high"]) {
			assert.ok(github.labels.has(label), label);
		}
		assert.equal(github.labels.has("effort:xhigh"), false);
		for (const [run, provider, model, effort] of [
			["alpha-7-builder-1", "other", "astra-v1", "high"],
			["alpha-7-reviewer-2", "fake", "fake-model", "off"],
		] as const) {
			const { argv } = JSON.parse(readFileSync(join(world.folderOf(run).record, "engine-call.json"), "utf8"));
			assert.deepEqual(
				["--provider", "--model", "--thinking"].map((flag) => argv[argv.indexOf(flag) + 1]),
				[provider, model, effort],
			);
			assert.equal(world.localRun(run).model, `${provider}/${model} ${effort}`);
		}
	},
);

test(
	"unserved or conflicting builders take no slots and simultaneous builders keep distinct choices",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA]);
		world.writeConfig({ ...config, limits: { ...config.limits, mostRunsAtOneTime: 2 } });
		const github = world.githubOf(ALPHA);
		const requests = [
			["model:elsewhere"],
			["model:astra", "model:other"],
			["effort:max"],
			["model:astra"],
			["effort:low"],
		];
		for (const [i, labels] of requests.entries()) {
			github.addIssue({ number: i + 1, labels: ["run:mac", ...labels], created_at: minutesAgo(10 - i) });
		}
		world.afterEachTick.push(() => world.controller.abort());
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.equal(world.localRun("alpha-4-builder-1").model, "other/astra-v1 medium");
		assert.equal(world.localRun("alpha-5-builder-1").model, "fake/fake-model low");
		for (const reason of ["unserved-model", "conflicting-models", "unsupported-effort"]) {
			assert.ok(
				world.lines.some((line) => line.includes(reason)),
				world.lines.join("\n"),
			);
		}
	},
);

test(
	"sub-issues inherit each missing field from their direct parent without copying its workflow labels",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA]);
		const models = { ...config.models, sol: { provider: "other", model: "sol", thinking: "medium" } };
		world.writeConfig({ ...config, models, limits: { ...config.limits, mostRunsAtOneTime: 5 } });
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 10, labels: ["Model:ASTRA", "Effort:HIGH", "needs-owner", "review"] });
		github.addIssue({ number: 11, labels: [], parent: 10 });
		github.addIssue({ number: 12, labels: ["model:unknown"] });
		github.addIssue({ number: 13, labels: ["model:sol", "model:astra", "effort:high"] });
		github.addIssue({ number: 14, labels: ["model:astra", "effort:low"], state: "closed" });
		for (const parent of [12, 13]) {
			github.addIssue({ number: parent + 10, parent, labels: ["run:mac"], created_at: minutesAgo(20) });
		}
		const cases = [
			[10, [], "other/astra-v1 high"],
			[10, ["effort:low"], "other/astra-v1 low"],
			[13, ["model:sol"], "other/sol high"],
			[11, [], "fake/fake-model off"],
			[14, [], "other/astra-v1 low"],
		] as const;
		for (const [index, [parent, labels]] of cases.entries()) {
			github.addIssue({ number: index + 1, parent, labels: ["run:mac", ...labels] });
		}
		world.afterEachTick.push(() => world.controller.abort());
		assert.equal(await world.watch(), 0, world.lines.join("\\n"));
		for (const [index, [, , expected]] of cases.entries()) {
			assert.equal(world.localRun(`alpha-${index + 1}-builder-1`).model, expected);
		}
		assert.match(world.lines.join("\\n"), /unserved-model/);
		assert.match(world.lines.join("\\n"), /conflicting-models/);
	},
);

test("a parent effort change during claim releases the lock and the next tick uses the new value", async () => {
	const world = watchWorld([ALPHA]);
	world.writeConfig(config);
	const github = world.githubOf(ALPHA);
	github.addIssue({ number: 6, labels: ["model:astra", "effort:low"] });
	github.addIssue({ number: 7, parent: 6, labels: ["run:mac"] });
	github.failWhen = (argv) => {
		if (argv.includes(`repos/${ALPHA}/labels`) && github.labels.has("model:astra")) {
			github.issues.get(6)?.labels.splice(1, 1, "effort:high");
		}
		return undefined;
	};
	let ticks = 0;
	world.afterEachTick.push(() => {
		if (++ticks === 1) {
			assert.equal(lockIn(world.repositories[0]?.bare ?? "", 7), undefined);
		} else {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	assert.match(world.lines.join("\\n"), /claim of attempt 1 of #7 is stale/);
	assert.equal(world.localRun("alpha-7-builder-1").model, "other/astra-v1 high");
});

test("a changed effort during claim releases the lock without starting stale work", async () => {
	const world = watchWorld([ALPHA]);
	world.writeConfig(config);
	const github = world.githubOf(ALPHA);
	const bare = world.repositories[0]?.bare ?? "";
	github.addIssue({ number: 7, labels: ["run:mac", "model:astra"] });
	github.failWhen = (argv) => {
		if (argv.includes(`repos/${ALPHA}/labels`) && github.labels.has("model:astra")) {
			github.issues.get(7)?.labels.push("effort:high");
		}
		return undefined;
	};
	world.afterEachTick.push(() => world.controller.abort());
	assert.equal(await world.watch(), 0);
	assert.match(world.lines.join("\n"), /claim of attempt 1 of #7 is stale/);
	assert.equal(lockIn(bare, 7), undefined);
});
