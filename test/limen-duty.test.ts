import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { budgetQuestionLine, LINE_OF_A_QUESTION_TO_THE_OWNER, questionLimitLine } from "../github/answers.ts";
import { hiddenLine } from "../github/hidden-line.ts";
import { originLine } from "../github/origin.ts";
import { endedMarkLine } from "../github/run-mark.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { runFolderName, runFolderOf } from "../host/run-folder.ts";
import { answerOf, dutyWorld, OWNER_ID } from "./duty-world.ts";

const COMMIT = "a".repeat(40);
const markLine = `${endedMarkLine({
	run: "ink-7-builder-1",
	role: "builder",
	machine: "studio",
	state: "ended",
	outcome: "blocked",
	sawUpTo: 0,
	lastSeen: 1,
	endedAt: 2,
	commit: COMMIT,
})}\n`;
const visualBody = "## Visual targets\n\n- docs/home.png\n- docs/menu.png\n";

function runLine(attempt: number, outcome: "died" | "blocked" | "stopped", sawUpTo: number) {
	return endedMarkLine({
		run: `ink-7-builder-${attempt}`,
		role: "builder",
		machine: "studio",
		state: "ended",
		outcome,
		sawUpTo,
		lastSeen: sawUpTo + 1,
		endedAt: sawUpTo + 2,
	});
}

for (const question of ["published run limit", "blocked final run"] as const) {
	test(`the duty agent leaves an exhausted budget to the owner: ${question}`, async () => {
		const explicit = question === "published run limit";
		const world = dutyWorld(undefined, { limits: { mostRunsForOneIssue: explicit ? 3 : 2 } });
		world.say("person", "@limen Build the page.");
		const requestAt = Date.parse("2026-12-14T12:00:00Z");
		world.minute();
		world.say("builder[bot]", runLine(1, "died", requestAt));
		world.minute();
		const finalRun = runLine(2, explicit ? "died" : "blocked", requestAt);
		let id: number;
		if (explicit) {
			world.say("builder[bot]", finalRun);
			world.minute();
			id = world.say(
				"builder[bot]",
				[
					"Continue?",
					LINE_OF_A_QUESTION_TO_THE_OWNER,
					budgetQuestionLine("ink-7-builder-2"),
					questionLimitLine({ kind: "total-runs", count: 2, limit: 2 }),
					originLine({ run: "loop", machine: "studio", sandbox: "test", role: "builder", model: "fake" }),
				].join("\n"),
			);
		} else {
			id = world.ask("Can I use a different approach?", `${finalRun}\n`);
		}
		world.decides(() => answerOf("Go on."));
		assert.equal((await world.tick()).code, 0);
		assert.deepEqual(world.posts, []);
		const [decision] = (await world.status()).decisions;
		assert.equal(decision.state, "for-owner");
		assert.match(decision.reason, /run limit/);
		assert.equal((await world.tick()).code, 0);
		assert.deepEqual((await world.status()).decisions, [decision]);
		assert.deepEqual(world.posts, []);
		assert.equal(world.asked.length, 0);
		assert.equal((await world.bimen("duty-answer", String(id), "Try once more.")).code, 0);
		await world.tick();
		assert.deepEqual(world.posts, ["Try once more."]);
		assert.equal((await world.status()).decisions[0].by, "owner");
	});
}

for (const kind of ["change-requests", "reviewer-verdicts"] as const) {
	test(`the duty agent leaves an exhausted review limit to the owner: ${kind}`, async () => {
		const world = dutyWorld();
		world.say("person", "@limen Build the page.");
		const sawUpTo = Date.parse("2026-12-14T12:00:00Z");
		for (const attempt of [1, 2, 3]) {
			world.minute();
			world.say(
				"builder[bot]",
				endedMarkLine({
					run: `ink-7-reviewer-${attempt}`,
					role: "reviewer",
					machine: "studio",
					state: "ended",
					outcome: "request-changes",
					sawUpTo,
					lastSeen: sawUpTo + attempt,
					endedAt: sawUpTo + attempt,
				}),
			);
		}
		world.minute();
		const id = world.say(
			"builder[bot]",
			[
				"Continue?",
				LINE_OF_A_QUESTION_TO_THE_OWNER,
				questionLimitLine({ kind, count: 3, limit: kind === "change-requests" ? 2 : 3 }),
				originLine({ run: "loop", machine: "studio", sandbox: "test", role: "builder", model: "fake" }),
			].join("\n"),
		);
		world.decides(() => answerOf("Go on."));
		assert.equal((await world.tick()).code, 0);
		const [decision] = (await world.status()).decisions;
		assert.equal(decision.state, "for-owner");
		assert.match(decision.reason, /review limit/);
		assert.deepEqual(world.posts, []);
		assert.equal(world.asked.length, 0);
		assert.equal((await world.bimen("duty-answer", String(id), "Try once more.")).code, 0);
		await world.tick();
		assert.deepEqual(world.posts, ["Try once more."]);
	});
}

for (const freshRequest of [false, true]) {
	const input = freshRequest ? "a new request" : "a prior reply";
	test(`duty checks the watch's budget at a later hold with ${input}`, async () => {
		const world = dutyWorld(undefined, { limits: { mostRunsForOneIssue: 2 } });
		const requestAt = Date.parse("2026-12-14T12:00:00Z");
		world.say("builder[bot]", runLine(1, "died", requestAt));
		world.minute();
		world.ask("Can I change the approach?", `${runLine(2, "blocked", requestAt)}\n`);
		world.minute();
		world.say("person", freshRequest ? "@limen Use the API." : "Use the API.");
		world.minute();
		world.say("builder[bot]", runLine(3, "stopped", requestAt + 120_000));
		world.minute();
		world.ask("Which endpoint?", `${runLine(4, "blocked", requestAt + 120_000)}\n`);
		world.decides(() => answerOf("Use the existing endpoint."));
		assert.equal((await world.tick()).code, 0);
		if (freshRequest) {
			assert.deepEqual(world.posts, ["Use the existing endpoint.\n\nDecided by the duty agent on the owner's behalf."]);
		} else {
			assert.deepEqual(world.posts, []);
			assert.equal((await world.status()).decisions[0].state, "for-owner");
		}
	});
}

test("the duty agent answers a question once and keeps the reason", async () => {
	const world = dutyWorld();
	const id = world.ask();
	world.decides((folder) => {
		assert.match(readFileSync(join(folder, "thread.md"), "utf8"), /Which color\?/);
		return answerOf("Use blue.");
	});
	assert.equal((await world.tick()).code, 0);
	assert.equal((await world.tick()).code, 0);
	assert.deepEqual(world.posts, ["Use blue.\n\nDecided by the duty agent on the owner's behalf."]);
	const { decisions, lastProblem } = await world.status();
	assert.equal(lastProblem, null);
	assert.equal(decisions.length, 1);
	assert.deepEqual(decisions[0], {
		id,
		repository: "team/ink",
		issue: 7,
		title: "A page",
		link: `https://github.com/team/ink/issues/7#issuecomment-${id}`,
		state: "answered",
		at: "2026-12-14T12:01:00.000Z",
		question: "Which color?",
		questionAt: "2026-12-14T12:00:00.000Z",
		answer: world.posts[0],
		reason: "The request leaves this open.",
		touches: [],
		by: "duty",
		answerLink: `https://github.com/team/ink/issues/7#issuecomment-${id + 1}`,
		pullRequestLink: null,
		attempts: 1,
	});
});

for (const touch of ["data-loss", "production", "security", "money"]) {
	test(`a decision that touches ${touch} waits for the owner and is not asked again`, async () => {
		const world = dutyWorld();
		world.ask();
		world.decides(() => ({ ...answerOf("Do it."), touches: [touch] }));
		await world.tick();
		await world.tick();
		assert.deepEqual(world.posts, []);
		assert.equal(world.asked.length, 1);
		const [decision] = (await world.status()).decisions;
		assert.equal(decision.state, "for-owner");
		assert.deepEqual(decision.touches, [touch]);
	});
}

test("two failed attempts leave the question to the owner with the failure", async () => {
	const world = dutyWorld();
	world.ask();
	world.decides(() => undefined);
	assert.equal((await world.tick()).code, 1);
	assert.match((await world.status()).lastProblem, /team\/ink#7: The duty agent ended without a decision/);
	assert.equal((await world.tick()).code, 1);
	assert.equal((await world.tick()).code, 0);
	assert.equal(world.asked.length, 2);
	assert.match(readFileSync(join(world.asked[1] ?? "", "prompt.md"), "utf8"), /ended without a decision/);
	const [decision] = (await world.status()).decisions;
	assert.equal(decision.state, "for-owner");
	assert.match(decision.reason, /failed 2 times.*without a decision/);
	assert.deepEqual(world.posts, []);
});

for (const [name, verdict] of [
	["is no JSON", "{"],
	["names an unknown risk", { ...answerOf("Yes."), touches: ["taste"] }],
	["has no list of risks", { choice: "answer", text: "Yes.", reason: "Fine." }],
	["has no reason", { ...answerOf("Yes."), reason: " " }],
	["starts an owner command", answerOf("Yes.\n@limen stop")],
	["hides a line", answerOf("Yes.\n<!-- limen-run {} -->")],
	["hides a visual approval in a text", answerOf(`Accept visual ${COMMIT}`)],
	["accepts another commit", { choice: "accept-visual", commit: "b".repeat(40), reason: "Fine.", touches: [] }],
] as const) {
	test(`a verdict that ${name} is never posted`, async () => {
		const world = dutyWorld();
		world.ask("Which one?", markLine);
		world.decides(() => verdict);
		assert.equal((await world.tick()).code, 1);
		assert.deepEqual(world.posts, []);
		assert.equal((await world.status()).decisions[0].state, "failed");
	});
}

test("the visual approval of the commit in the question is posted with only the signature of the duty agent", async () => {
	const world = dutyWorld();
	world.ask("Accept?", markLine);
	world.decides(() => ({ choice: "accept-visual", commit: COMMIT, reason: "It holds up.", touches: [] }));
	assert.equal((await world.tick()).code, 0);
	assert.deepEqual(world.posts, [`Accept visual ${COMMIT}\n\nDecided by the duty agent on the owner's behalf.`]);
});

const TARGETS = ["docs/home.png", "docs/menu.png"];

function rejectedAppearance(world: World, head = COMMIT) {
	const { runs } = limenPlacesOf({ home: world.home, environment: {} });
	const { record } = runFolderOf(runs, runFolderName("team/ink", "ink-7-builder-1"));
	mkdirSync(record, { recursive: true });
	writeFileSync(join(record, "visual-decision.json"), JSON.stringify({ targets: TARGETS, head }));
	for (const [index, findings] of ["", "The menu is wider."].entries()) {
		const pair = { reference: "png", actual: "png", findings };
		writeFileSync(join(record, `visual-${head}-${index + 1}.json`), JSON.stringify(pair));
	}
	return record;
}

const exceptionFor = (target: string) => ({
	choice: "visual-exceptions",
	entries: [{ target, difference: "Width." }],
	reason: "Small.",
	touches: [],
});

test("a plain answer to a rejected appearance is refused and goes to the owner after the second attempt", async () => {
	const world = dutyWorld(visualBody);
	rejectedAppearance(world);
	world.ask("Is this blocked?", markLine);
	world.decides((folder) => {
		const { rejected } = JSON.parse(readFileSync(join(folder, "question.json"), "utf8"));
		assert.deepEqual(rejected, [{ target: "docs/menu.png", findings: "The menu is wider." }]);
		return answerOf("The width is fine.");
	});
	assert.match((await world.tick()).shown, /does not read the text of an answer/);
	await world.tick();
	assert.match(
		readFileSync(join(world.asked[1] ?? "", "prompt.md"), "utf8"),
		/last attempt failed\n\nThe visual review rejected this commit/,
	);
	await world.tick();
	assert.equal(world.asked.length, 2);
	assert.deepEqual(world.posts, []);
	assert.equal((await world.status()).decisions[0].state, "for-owner");
});

for (const [name, verdict, post] of [
	["an exception for the rejected target", exceptionFor("docs/menu.png"), "Visual exceptions\n- docs/menu.png: Width."],
	[
		"an approval of the commit",
		{ choice: "accept-visual", commit: COMMIT, reason: "Fine.", touches: [] },
		`Accept visual ${COMMIT}`,
	],
] as const) {
	test(`${name} answers a rejected appearance`, async () => {
		const world = dutyWorld(visualBody);
		rejectedAppearance(world);
		world.ask("Is this blocked?", markLine);
		world.decides(() => verdict);
		const { code, shown } = await world.tick();
		assert.equal(code, 0, shown);
		assert.deepEqual(world.posts, [`${post}\n\nDecided by the duty agent on the owner's behalf.`]);
	});
}

test("a visual exception that leaves out a rejected target is refused, also when the target has an older one", async () => {
	const world = dutyWorld(visualBody);
	rejectedAppearance(world);
	world.say("person", "Visual exceptions\n- docs/menu.png: Color.");
	world.minute();
	world.ask("Is this blocked?", markLine);
	world.decides(() => exceptionFor("docs/home.png"));
	assert.match((await world.tick()).shown, /also rejected docs\/menu\.png/);
	assert.deepEqual(world.posts, []);
});

test("a rejection of an earlier commit leaves a plain answer possible", async () => {
	const world = dutyWorld(visualBody);
	rejectedAppearance(world, "b".repeat(40));
	world.ask("Which color?", markLine);
	world.decides(() => answerOf("Use blue."));
	const { code, shown } = await world.tick();
	assert.equal(code, 0, shown);
	assert.equal(world.posts.length, 1);
});

test("a damaged record of a visual rejection posts nothing", async () => {
	const world = dutyWorld(visualBody);
	writeFileSync(join(rejectedAppearance(world), "visual-decision.json"), "{");
	world.ask("Is this blocked?", markLine);
	world.decides(() => answerOf("Go on."));
	assert.equal((await world.tick()).code, 1);
	assert.deepEqual(world.posts, []);
});

test("new visual exceptions keep the ones that the owner accepted, also during the decision", async () => {
	const world = dutyWorld(visualBody);
	world.ask();
	world.decides(() => ({
		choice: "visual-exceptions",
		entries: [{ target: "docs/menu.png", difference: "Wider\nmenu." }],
		reason: "Small.",
		touches: [],
	}));
	world.comments.unshift({
		id: 90,
		created_at: "2026-12-14T11:58:00Z",
		user: { login: "person", type: "User" },
		body: "Visual exceptions\n- docs/home.png: Other photo.",
	});
	const { code, shown } = await world.tick();
	assert.equal(code, 0, shown);
	assert.deepEqual(world.posts, [
		"Visual exceptions\n- docs/home.png: Other photo.\n- docs/menu.png: Wider menu.\n\nDecided by the duty agent on the owner's behalf.",
	]);
});

test("with a pinned owner an edited comment is no owner input, as for the watch", async () => {
	const world = dutyWorld(visualBody, { taskOwnerIds: { "team/ink": OWNER_ID } });
	const old = { created_at: "2026-12-14T11:58:00Z", user: { login: "person", type: "User" } };
	world.comments.push(
		{ ...old, id: 90, body: "Visual exceptions\n- docs/home.png: Kept photo." },
		{ ...old, id: 91, body: "Visual exceptions\n- docs/home.png: Edited photo.", edited: true },
	);
	world.ask();
	world.decides((folder) => {
		const thread = readFileSync(join(folder, "thread.md"), "utf8");
		assert.match(thread, /Kept photo/);
		assert.doesNotMatch(thread, /Edited photo/);
		return {
			choice: "visual-exceptions",
			entries: [{ target: "docs/menu.png", difference: "Wider menu." }],
			reason: "Small.",
			touches: [],
		};
	});
	const { code, shown } = await world.tick();
	assert.equal(code, 0, shown);
	assert.deepEqual(world.posts, [
		"Visual exceptions\n- docs/home.png: Kept photo.\n- docs/menu.png: Wider menu.\n\nDecided by the duty agent on the owner's behalf.",
	]);
	assert.equal((await world.tick()).code, 0);
	assert.equal((await world.status()).decisions[0].state, "answered");
});

for (const edited of [true, false]) {
	test(`with a pinned owner ${edited ? "an edited" : "an original"} reply ${edited ? "leaves the question open" : "answers the question"}`, async () => {
		const world = dutyWorld(undefined, { taskOwnerIds: { "team/ink": OWNER_ID } });
		world.ask();
		world.minute();
		world.say("person", "Use blue.");
		Object.assign(world.comments.at(-1) ?? {}, { edited });
		world.decides(() => answerOf("Use green."));
		const { code, shown } = await world.tick();
		assert.equal(code, 0, shown);
		assert.equal(world.posts.length, edited ? 1 : 0);
	});
}

test("a visual exception for a target that the issue does not assign is refused", async () => {
	const world = dutyWorld(visualBody);
	world.ask();
	world.decides(() => ({
		choice: "visual-exceptions",
		entries: [{ target: "docs/other.png", difference: "Any." }],
		reason: "Small.",
		touches: [],
	}));
	assert.match((await world.tick()).shown, /docs\/other\.png is not an assigned visual target/);
	assert.deepEqual(world.posts, []);
});

for (const [name, change] of [
	["the owner answers", (world: World) => world.say("person", "Use red.")],
	["the issue closes", (world: World) => Object.assign(world.issue, { state: "closed" })],
	["the label goes away", (world: World) => Object.assign(world.issue, { labels: [] })],
] as const) {
	test(`nothing is posted when ${name} during the decision`, async () => {
		const world = dutyWorld();
		world.ask();
		world.decides(() => {
			world.minute();
			change(world);
			return answerOf("Use blue.");
		});
		await world.tick();
		assert.deepEqual(world.posts, []);
		assert.equal((await world.status()).decisions[0].state, "closed");
	});
}
type World = ReturnType<typeof dutyWorld>;

test("an answer that reached GitHub before a crash is found and not posted again", async () => {
	const world = dutyWorld();
	const id = world.ask();
	world.decides(() => answerOf("Use blue."));
	world.failing.add("answer to the post");
	assert.equal((await world.tick()).code, 1);
	world.failing.clear();
	assert.equal((await world.tick()).code, 0);
	assert.equal(world.posts.length, 1);
	const [decision] = (await world.status()).decisions;
	assert.equal(decision.state, "answered");
	assert.equal(decision.by, "duty");
	assert.match(decision.answerLink, new RegExp(`issuecomment-${id + 1}$`));
});

test("an answer that did not reach GitHub is decided again", async () => {
	const world = dutyWorld();
	world.ask();
	world.decides(() => answerOf("Use blue."));
	world.failing.add("post");
	assert.equal((await world.tick()).code, 1);
	world.failing.clear();
	assert.equal((await world.tick()).code, 0);
	assert.equal(world.posts.length, 1);
	assert.equal((await world.status()).decisions[0].attempts, 2);
});

test("a fifth question on one issue within a day waits for the owner", async () => {
	const world = dutyWorld();
	world.decides(() => answerOf("Go on."));
	for (let question = 1; question <= 5; question++) {
		world.minute();
		world.ask(`Question ${question}?`);
		const { code, shown } = await world.tick();
		assert.equal(code, 0, shown);
	}
	assert.equal(world.posts.length, 4);
	const [decision] = (await world.status()).decisions;
	assert.equal(decision.state, "for-owner");
	assert.match(decision.reason, /already answered 4 questions/);
});

test("a failed read of GitHub is a problem and closes no decision", async () => {
	const world = dutyWorld();
	world.ask();
	world.decides(() => ({ ...answerOf("Do it."), touches: ["money"] }));
	await world.tick();
	world.failing.add("repos/team/ink/issues?labels=needs-owner&state=open&per_page=100");
	assert.equal((await world.tick()).code, 1);
	const { decisions, lastProblem, failures } = await world.status();
	assert.equal(decisions[0].state, "for-owner");
	assert.match(lastProblem, /team\/ink: /);
	assert.deepEqual(
		failures.map(({ target }: { target: string }) => target),
		["team/ink"],
	);
});

test("poll failure onset is tracked independently and resets after recovery", async () => {
	const world = dutyWorld(undefined, { repositories: ["team/ink", "team/other"] });
	const failed = (repo: string) => `repos/team/${repo}/issues?labels=needs-owner&state=open&per_page=100`;
	world.failing.add(failed("ink"));
	assert.equal((await world.tick()).code, 1);
	world.failing.add(failed("other"));
	assert.equal((await world.tick()).code, 1);
	const second = await world.status();
	assert.equal(second.lastCheckAt, "2026-12-14T12:02:00.000Z");
	assert.deepEqual(
		second.failures.map(({ target, since }: { target: string; since: string }) => [target, since]),
		[
			["team/ink", "2026-12-14T12:01:00.000Z"],
			["team/other", "2026-12-14T12:02:00.000Z"],
		],
	);
	world.failing.delete(failed("ink"));
	assert.equal((await world.tick()).code, 1);
	assert.deepEqual((await world.status()).failures, second.failures.slice(1));
	world.failing.delete(failed("other"));
	world.failing.add(failed("ink"));
	assert.equal((await world.tick()).code, 1);
	const { failures } = await world.status();
	assert.equal(failures[0].target, "team/ink");
	assert.equal(failures[0].since, "2026-12-14T12:04:00.000Z");
	world.failing.clear();
	assert.equal((await world.tick()).code, 0);
	assert.deepEqual((await world.status()).failures, []);
});

test("a merge-by-hand decision exposes only its validated pull request link", async () => {
	const world = dutyWorld();
	world.ask(`Please merge this manually.\n${hiddenLine("merge-by-hand", { pullRequest: 8, paths: [] })}`);
	world.decides(() => answerOf("Only the owner merges by hand."));
	await world.tick();
	const {
		decisions: [decision],
	} = await world.status();
	assert.equal(decision.pullRequestLink, "https://github.com/team/ink/pull/8");
	assert.equal(decision.questionAt, "2026-12-14T12:00:00.000Z");
	assert.equal(decision.at, "2026-12-14T12:01:00.000Z");
});

test("an invalid merge-by-hand marker does not expose a pull request link", async () => {
	const world = dutyWorld();
	world.ask(`Question?\n${hiddenLine("merge-by-hand", { pullRequest: "not-a-number", paths: [] })}`);
	world.decides(() => answerOf("No link."));
	await world.tick();
	assert.equal((await world.status()).decisions[0].pullRequestLink, null);
});

test("a question on a stopped issue is decided only after the stop ends", async () => {
	const world = dutyWorld();
	world.ask();
	world.issue.labels.push("stop");
	await world.tick();
	assert.deepEqual((await world.status()).decisions, []);
	world.issue.labels.pop();
	world.decides(() => answerOf("Use blue."));
	await world.tick();
	assert.equal(world.posts.length, 1);
});

test("the owner answers a waiting question and later changes it, and the duty agent leaves it alone", async () => {
	const world = dutyWorld();
	const id = world.ask();
	world.decides(() => ({ ...answerOf("Pay."), touches: ["money"] }));
	await world.tick();
	assert.equal((await world.bimen("duty-answer", String(id), "Do not pay.")).code, 0);
	assert.equal((await world.bimen("duty-answer", String(id), "--", "- Pay half.")).code, 0);
	await world.tick();
	assert.deepEqual(world.posts, ["Do not pay.", "- Pay half."]);
	const [decision] = (await world.status()).decisions;
	assert.equal(decision.state, "answered");
	assert.equal(decision.by, "owner");
	assert.equal(decision.answer, "- Pay half.");
	assert.equal((await world.bimen("duty-answer", "1", "Hello.")).code, 1);
	assert.equal((await world.bimen("duty-answer", String(id))).code, 2);
});

test("an answer of the owner during the decision wins", async () => {
	const world = dutyWorld();
	const id = world.ask();
	world.decides(() => {
		const [line = ""] = readFileSync(world.places.journal, "utf8").trim().split("\n").slice(-1);
		const byTheOwner = { state: "answered", by: "owner", answer: "Use red." };
		appendFileSync(world.places.journal, `${JSON.stringify({ ...JSON.parse(line), ...byTheOwner })}\n`);
		return answerOf("Use blue.");
	});
	await world.tick();
	assert.deepEqual(world.posts, []);
	const decision = (await world.status()).decisions.find((one: { id: number }) => one.id === id);
	assert.equal(decision.answer, "Use red.");
});

for (const linked of ["tmp", "work"]) {
	test(`a run cannot point the duty agent outside its own work with a linked ${linked} folder`, async () => {
		const world = dutyWorld();
		const { runs } = limenPlacesOf({ home: world.home, environment: {} });
		const { root, work } = runFolderOf(runs, runFolderName("team/ink", "ink-7-builder-1"));
		const code = join(work, "code");
		mkdirSync(code, { recursive: true });
		if (linked === "tmp") {
			symlinkSync(world.home, join(work, "tmp"));
		} else {
			renameSync(work, join(root, "moved"));
			symlinkSync(join(root, "moved"), work);
		}
		world.decides((folder) => {
			const { evidence } = JSON.parse(readFileSync(join(folder, "question.json"), "utf8"));
			assert.deepEqual(evidence, linked === "tmp" ? [code] : []);
			return answerOf("Use blue.");
		});
		world.ask("Which color?", markLine);
		const { code: exit, shown } = await world.tick();
		assert.equal(exit, 0, shown);
		assert.equal(world.asked.length, 1);
	});
}

test("a damaged journal is reported and nothing is decided", async () => {
	const world = dutyWorld();
	world.ask();
	mkdirSync(world.places.folder, { recursive: true });
	writeFileSync(world.places.journal, "{\n");
	const { code, shown } = await world.bimen("duty-status", "--json");
	assert.equal(code, 1);
	assert.match(shown, /journal\.jsonl: line 1 is not a decision/);
	assert.equal((await world.tick()).code, 1);
	assert.deepEqual(world.asked, []);
});

const plistOf = (home: string) => join(home, "Library", "LaunchAgents", "bimen.duty.plist");

function withExecutables(world: World) {
	for (const file of [join(world.home, ".local", "bin", "bimen"), world.places.agent]) {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, "");
	}
}

test("the duty agent does not turn on without its executable", async () => {
	const world = dutyWorld();
	assert.equal((await world.bimen("duty-on")).code, 1);
	assert.equal(world.services.on, false);
	assert.equal(existsSync(plistOf(world.home)), false);
	const status = await world.status();
	assert.equal(status.on, false);
	assert.match(status.problem, /does not exist/);
});

test("the duty agent turns on, restarts when it is on, and turns off for the next login too", async () => {
	const world = dutyWorld();
	withExecutables(world);
	assert.equal((await world.bimen("duty-on")).code, 0);
	const plist = readFileSync(plistOf(world.home), "utf8");
	assert.match(plist, /<string>duty-tick<\/string>/);
	assert.doesNotMatch(plist, /@[A-Z]+@/);
	assert.deepEqual([(await world.status()).on, (await world.status()).problem], [true, null]);
	assert.equal((await world.bimen("duty-on")).code, 0);
	const changes = world.services.calls.filter((call) => !call.startsWith("print"));
	assert.deepEqual(
		changes.map((call) => call.split(" ")[0]),
		["bootstrap", "bootout", "bootstrap"],
	);
	assert.equal((await world.bimen("duty-off")).code, 0);
	assert.equal((await world.status()).on, false);
	assert.equal(existsSync(plistOf(world.home)), false);
	assert.equal((await world.bimen("duty-off")).code, 0);
});
