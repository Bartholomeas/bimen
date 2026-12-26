import assert from "node:assert/strict";
import { renameSync } from "node:fs";
import { test } from "node:test";
import type { Exec } from "../host/exec.ts";
import { branchHead, failed, runMarksOf } from "./fake-gh.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { gitIn } from "./project-repository.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, FAKE_MODEL, watchWorld } from "./watch-world.ts";

function chain(count: number) {
	const world = watchWorld([ALPHA], { realPauseMs: 20 });
	world.writeConfig({ repositories: [ALPHA], places: ["mac"], engine: FAKE_MODEL });
	const github = world.githubOf(ALPHA);
	github.addIssue({ number: 7, labels: ["run:mac"] });
	const children = Array.from({ length: count }, (_, index) => {
		const number = 8 + index;
		return github.addIssue({ number, parent: 7, blockers: index ? [number - 1] : [] });
	});
	const ready = () => github.comments.some((row) => row.issue === 7 && row.body.includes("<!-- limen-spec "));
	world.afterEachTick.push(({ number }) => {
		if (number > 50) {
			world.controller.abort();
		}
	});
	return { world, github, children, ready, bare: world.repositories[0]?.bare ?? "" };
}

for (const stage of ["create", "update", "handoff", "stopped parent", "stopped ticket", "foreign head"]) {
	test(`lost publishing host after push: ${stage}`, TEST_THAT_STARTS_PROCESSES, async () => {
		const { world, github, ready, bare } = chain(2);
		const exec = world.parts.gh;
		let lost = false;
		const gh: Exec = (call) => {
			const target =
				stage === "handoff"
					? call.argv.slice(0, 3).join(" ") === "issue comment 9" && call.stdin?.includes("<!-- limen-run ")
					: call.argv.includes(stage === "create" ? "POST" : "PATCH") && call.argv[3]?.includes("/pulls");
			if (!lost && target) {
				lost = true;
				return failed("lost host before writing the draft");
			}
			return exec(call);
		};
		Object.assign(world.parts, { gh });
		let lostAt = 0;
		const held = stage.startsWith("stopped") ? github.issues.get(stage === "stopped parent" ? 7 : 9) : undefined;
		let expiresAt = 0;
		let resumed = false;
		world.afterEachTick.push(({ number }) => {
			if (lost && !lostAt) {
				lostAt = number;
				const folder = world.folderOf(`alpha-${stage === "create" ? 8 : 9}-builder-1`);
				renameSync(folder.root, `${world.runsRoot}.lost`);
				held?.labels.push("stop");
				expiresAt = lockIn(bare, 9)?.expiresAt ?? 0;
				if (stage === "foreign head") {
					gitIn(bare, "update-ref", "refs/heads/run/7", "main");
				}
			}
			if (held && lostAt && !resumed && (lockIn(bare, 9)?.expiresAt ?? 0) > expiresAt) {
				assert.deepEqual(runMarksOf(github, 9), []);
				assert.doesNotMatch(github.pullRequests[0]?.body ?? "", /Closes #9/);
				held.labels = held.labels.filter((label) => label !== "stop");
				resumed = true;
			}
			if (ready() || (lostAt && !held && number > lostAt + 28)) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		assert.ok(lostAt, world.lines.join("\n"));
		assert.equal(github.pullRequests.length, 1);
		const body = github.pullRequests[0]?.body ?? "";
		if (stage === "foreign head") {
			assert.equal(ready(), false);
			assert.doesNotMatch(body, /Closes #9/);
			assert.equal(branchHead(bare, "run/7"), branchHead(bare, "main"));
			return;
		}
		if (held) {
			assert.ok(resumed, world.lines.join("\n"));
		}
		assert.ok(ready(), world.lines.join("\n"));
		assert.deepEqual(body.match(/^Closes #\d+$/gm), ["Closes #8", "Closes #9"]);
		for (const number of [8, 9]) {
			assert.deepEqual(
				runMarksOf(github, number).map((mark) => mark.outcome),
				["ready"],
			);
		}
		assert.equal(
			gitIn(bare, "show", "run/7:hello.txt"),
			"hello.txt from the fake engine.\nhello.txt from the fake engine.",
		);
	});
}

test(
	"removing the last ticket clears closing lines without starting a standalone builder",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, children, bare } = chain(1);
		const child = children[0];
		assert.ok(child);
		let detachedAt = 0;
		world.afterEachTick.push(({ number }) => {
			if (!detachedAt && readyToDetach()) {
				child.parent = undefined;
				const parent = github.issues.get(7);
				assert.ok(parent);
				parent.labels.push("stop");
				detachedAt = number;
			} else if (detachedAt && number === detachedAt + 1) {
				assert.doesNotMatch(github.pullRequests[0]?.body ?? "", /^Closes #/m);
				github.issues.get(7)?.labels.pop();
			} else if (detachedAt && number >= detachedAt + 3) {
				world.controller.abort();
			}
		});
		function readyToDetach() {
			return github.pullRequests[0]?.body.includes("Closes #8");
		}
		assert.equal(await world.watch(), 0);
		assert.ok(detachedAt, world.lines.join("\n"));
		const body = github.pullRequests[0]?.body ?? "";
		assert.match(body, /0\/0 integrated/);
		assert.doesNotMatch(body, /^Closes #/m);
		assert.deepEqual(runMarksOf(github, 7), []);
		assert.equal(branchHead(bare, "run/7"), branchHead(bare, "run/8"));
		assert.ok(!world.lines.some((line) => line.includes("started alpha-7-builder")));
	},
);

test(
	"the draft tracks three of six tickets, then drops detached closing lines without a push",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, children, bare } = chain(6);
		const fourth = children[3];
		assert.ok(fourth);
		fourth.labels.push("stop");
		let head: string | undefined;
		let detached = false;
		world.afterEachTick.push(() => {
			const pull = github.pullRequests[0];
			if (!pull?.body.includes("Closes #10")) {
				return;
			}
			if (!head) {
				head = branchHead(bare, "run/7");
				assert.match(pull.body, /3\/6/);
				assert.equal(pull.body.match(/^- \[x\]/gm)?.length, 3);
				assert.equal(pull.body.match(/^- \[ \]/gm)?.length, 3);
				assert.ok(children.every((child) => child.state === "open"));
				const first = children[0];
				assert.ok(first);
				first.parent = undefined;
			} else if (!pull.body.includes("Closes #8")) {
				assert.match(pull.body, /2\/5/);
				assert.equal(branchHead(bare, "run/7"), head);
				detached = true;
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		assert.ok(detached, world.lines.join("\n"));
	},
);
