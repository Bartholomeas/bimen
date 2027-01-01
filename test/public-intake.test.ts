import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { notesInTheRecord } from "../extension/notes.ts";
import { BOUNDARY_FILE } from "../extension/record.ts";
import { appReviews } from "../github/owner-task.ts";
import { readIssue } from "../github/read.ts";
import { RULE_FILE } from "../github/repository-rule.ts";
import { checkWatchPage } from "../github/watch-page.ts";
import { configOfContent, parseMachineConfig } from "../host/config.ts";
import type { Exec } from "../host/exec.ts";
import { inputComments } from "../host/first-message.ts";
import { localRunsHere } from "../host/machine.ts";
import { repositoriesOfEachTick } from "../host/settings.ts";
import { watchCommand } from "../host/watch.ts";
import { REVIEWER } from "./app-command-world.ts";
import { apiPathOf, type FakeUser, fieldOf, OWNER, ok } from "./fake-gh.ts";
import { linkReadOf } from "./fake-gh-links.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { pushCommit } from "./project-repository.ts";
import { ISSUE, reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, BETA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const api = await fakeGitHubOfThisFile();
const visitor = { login: "visitor", type: "User" } as const;
const pin = 71;
const actor = ({ login, type }: FakeUser) => ({
	__typename: type,
	login: login.replace(/\[bot\]$/, ""),
	databaseId: login === OWNER.login ? pin : 72,
});
const owner = actor(OWNER);
const outsider = actor(visitor);
const writer = { __typename: "Bot", login: "builder" };
const config = { repositories: [ALPHA], engine: FAKE_MODEL, limits: TIMES_LONGER_THAN_A_TEST };
const pinned = { ...config, taskOwnerIds: { [ALPHA]: pin } };
const astra = { provider: "other", model: "astra", thinking: "medium" };
const astraLabel = { name: "engine:astra" };
const original = { lastEditedAt: null, editor: null };
const page = (nodes: readonly unknown[]) => ({ nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } });
const label = { name: "run:mac" };
const createdAt = "2026-12-01T10:00:00Z";
const assigned = { __typename: "LabeledEvent", actor: owner, label, createdAt };
const task = {
	...original,
	userContentEdits: page([]),
	number: ISSUE,
	title: "Add the example",
	body: "Only an example",
	state: "OPEN",
	createdAt,
	author: owner,
	labels: page([label]),
	timelineItems: page([assigned]),
	comments: page([]),
};
const reply = {
	...original,
	author: outsider,
	body: "@limen visitor text",
	createdAt: "2026-12-01T10:00:04Z",
	fullDatabaseId: "4200000001",
};
const repo = { nameWithOwner: ALPHA, databaseId: 12 };
const response = (issue: object) => ({ data: { repository: { ...repo, issue } } });

function scene(visibility: unknown, issue: object, configure = true) {
	const world = watchWorld([ALPHA]);
	const github = world.githubOf(ALPHA);
	github.addIssue({ number: ISSUE, labels: [label.name] });
	github.permissions.set(visitor.login, "write");
	world.writeConfig(configure ? pinned : config);
	const gh: Exec = (call) => {
		if (
			apiPathOf(call.argv) !== "graphql" ||
			linkReadOf(call) ||
			fieldOf(call.argv, "query", call.stdin)?.includes("query IssueGraph(")
		) {
			return world.parts.gh(call);
		}
		if (fieldOf(call.argv, "number", call.stdin)) {
			return ok(response(issue));
		}
		const poll = JSON.parse(world.parts.gh(call).stdout);
		poll.data.repository.visibility = visibility;
		return ok(poll);
	};
	world.afterEachTick.push(() => world.controller.abort());
	return { ...world, github, run: () => watchCommand([], { ...world.parts, gh }, world.controller.signal) };
}

test("only a private team can run without a pin; unknown visibility never qualifies", async () => {
	for (const visibility of ["PUBLIC", "INTERNAL", undefined, "unexpected"]) {
		const world = scene(visibility, task, false);
		assert.equal(await world.run(), 0);
		assert.deepEqual(localRunsHere(world.runsRoot), [], world.lines.join("\n"));
		assert.match(world.lines.join("\n"), /taskOwnerIds|visibility/);
	}
});

test("an unknown visibility stops even pinned tasks and a private pin excludes outside authors", async () => {
	const unknown = scene(undefined, task);
	assert.equal(await unknown.run(), 0);
	assert.match(unknown.lines.join("\n"), /visibility/);
	const team = scene("PRIVATE", { ...task, author: outsider });
	assert.equal(await team.run(), 0);
	assert.match(team.lines.join("\n"), /pinned owner/);
	assert.deepEqual(localRunsHere(team.runsRoot), []);
});

test("pinned sub-issues trust only owner-applied parent labels and an owner-created link", async () => {
	for (const [linkActor, labelActor] of [
		[owner, owner],
		[owner, outsider],
		[outsider, owner],
	] as const) {
		const parent = {
			id: "parent",
			repository: repo,
			labels: page([astraLabel]),
			timelineItems: page([{ ...assigned, actor: labelActor, label: astraLabel }]),
		};
		const link = page([{ __typename: "ParentIssueAddedEvent", actor: linkActor, parent: { id: parent.id } }]);
		const world = scene("PUBLIC", { ...task, parent, link });
		const child = world.github.issues.get(ISSUE);
		assert.ok(child);
		child.parent = 6;
		world.github.addIssue({ number: 6, labels: [astraLabel.name] });
		world.writeConfig({ ...pinned, engines: { astra } });
		assert.equal(await world.run(), 0, world.lines.join("\n"));
		if (linkActor === owner && labelActor === owner) {
			assert.equal(world.localRun("alpha-7-builder-1").model, "other/astra medium");
		} else {
			assert.deepEqual(localRunsHere(world.runsRoot), []);
			assert.match(world.lines.join("\n"), /pinned owner/);
		}
	}
});

test("a foreign parent cannot supply a pinned builder's engine or effort", async () => {
	const parent = {
		id: "foreign",
		repository: { nameWithOwner: BETA },
		labels: page([astraLabel, { name: "effort:high" }]),
	};
	const world = scene("PUBLIC", { ...task, parent });
	const child = world.github.issues.get(ISSUE);
	assert.ok(child);
	child.parent = 6;
	world.github.addIssue({ number: 6, labels: [] });
	world.writeConfig({ ...pinned, engines: { astra } });
	assert.equal(await world.run(), 0, world.lines.join("\n"));
	assert.equal(world.localRun("alpha-7-builder-1").model, "fake/fake-model off");
});

test("pins name listed repositories and positive user IDs without duplicate keys", () => {
	for (const value of [0, -1, 1.1, "71", Number.MAX_SAFE_INTEGER + 1, null]) {
		assert.equal(typeof configOfContent("config", { ...config, taskOwnerIds: { [ALPHA]: value } }), "string");
	}
	assert.equal(typeof configOfContent("config", { ...config, taskOwnerIds: { other: pin } }), "string");
	assert.throws(() => parseMachineConfig('{"taskOwnerIds":{"a/b":1,"a/b":2}}'), /duplicate/);
});

test("a pin change or new pinned repository cannot fall back to team intake before restart", () => {
	const world = watchWorld([ALPHA]);
	const start = configOfContent(world.configFile, pinned);
	assert.ok(typeof start !== "string");
	const observed = repositoriesOfEachTick(start, (line) => world.lines.push(line), world.parts);
	world.writeConfig({ ...pinned, repositories: [ALPHA, BETA], taskOwnerIds: { [ALPHA]: pin, [BETA]: pin } });
	assert.deepEqual(observed(), [ALPHA]);
	world.writeConfig({ ...config, taskOwnerIds: { [ALPHA]: pin + 1 } });
	assert.deepEqual(observed(), []);
	world.writeConfig(config);
	assert.deepEqual(observed(), []);
	world.writeConfig(pinned);
	assert.deepEqual(observed(), [ALPHA]);
});

const editedAt = "2026-12-01T10:01:00Z";
const firstVersion = { id: "original", editedAt: createdAt, editor: owner, deletedAt: null };
const correction = { ...firstVersion, id: "correction", editedAt };
const corrected = {
	editor: owner,
	lastEditedAt: editedAt,
	userContentEdits: page([correction, firstVersion]),
};
const rename = { __typename: "RenamedTitleEvent", actor: owner, previousTitle: "Draft", currentTitle: task.title };

test("a pinned task accepts a title-only rename and repeated owner corrections", () => {
	const read = (change: object) =>
		readIssue(
			(call) =>
				apiPathOf(call.argv) === "graphql" ? ok(response({ ...task, ...change })) : ok({ permission: "write" }),
			ALPHA,
			ISSUE,
			"builder[bot]",
			false,
			pin,
		);
	assert.equal(read({ timelineItems: page([rename, assigned]) }).issue.title, task.title);
	const middle = { ...correction, id: "middle", editedAt: "2026-12-01T10:00:30Z" };
	const edits = [correction, middle, firstVersion];
	const change = { ...corrected, userContentEdits: page(edits), body: "Revised acceptance criteria" };
	assert.equal(read(change).issue.body, change.body);
	for (const invalid of [
		{ editor: outsider },
		{ userContentEdits: page([correction, { ...middle, editor: outsider }, firstVersion]) },
		{ userContentEdits: page([correction, { ...middle, editor: null }, firstVersion]) },
		{ userContentEdits: page([correction, { ...middle, deletedAt: editedAt }, firstVersion]) },
		{ userContentEdits: page([correction, middle]) },
		{ userContentEdits: page([middle, firstVersion]) },
		{ userContentEdits: page([correction, correction, firstVersion]) },
		{ userContentEdits: { ...page(edits), totalCount: 4 } },
		{ userContentEdits: { ...page(edits), pageInfo: { hasNextPage: true } } },
		{ timelineItems: page([assigned, { ...rename, actor: outsider, currentTitle: "Draft" }, rename]) },
		{ timelineItems: page([assigned, { ...rename, currentTitle: "Different" }]) },
	]) {
		assert.throws(() => read({ ...change, ...invalid }));
	}
});

test("no claim for a labelled report, unverified edit, outside assignment or incomplete history", async () => {
	for (const change of [
		{ author: outsider, comments: page([{ ...reply, author: owner }]) },
		{ author: null },
		{ author: { ...owner, databaseId: pin + 1 } },
		{ author: { ...owner, __typename: "Bot" } },
		{ editor: outsider },
		{ lastEditedAt: createdAt },
		{ lastEditedAt: undefined },
		{ timelineItems: page([{ ...assigned, actor: outsider }]) },
		...["Engine:astra", "Effort:high"].map((name) => ({
			timelineItems: page([assigned, { ...assigned, actor: outsider, label: { name } }]),
			labels: page([label, { name }]),
		})),
		{
			timelineItems: page([assigned, { ...assigned, actor: outsider, label: { name: "review" } }]),
			labels: page([label, { name: "review" }]),
		},
		{
			timelineItems: page([
				assigned,
				{ ...assigned, actor: outsider, label: { name: "needs-owner" }, __typename: "UnlabeledEvent" },
			]),
		},
		{ timelineItems: page([]) },
		{ labels: page([]) },
		{ labels: page([]), timelineItems: page([]) },
		{ timelineItems: page([assigned, { ...assigned, __typename: "UnlabeledEvent" }]) },
		{ timelineItems: { ...page([assigned]), pageInfo: { hasNextPage: true } } },
		{ labels: { ...page([label]), totalCount: 2 } },
		{ comments: { ...page([]), pageInfo: { hasNextPage: true } } },
		{ timelineItems: page([assigned, { __typename: "RenamedTitleEvent" }]) },
		{ timelineItems: page([assigned, { __typename: "ReopenedEvent", actor: outsider }]) },
	]) {
		const world = scene("PUBLIC", { ...task, ...change });
		assert.equal(await world.run(), 0);
		assert.deepEqual(localRunsHere(world.runsRoot), [], world.lines.join("\n"));
		assert.equal(world.github.comments.length, 0);
		assert.ok(!world.ticks.some((tick) => tick.gitCalls.some((call) => call.argv.includes("push"))));
		assert.match(world.lines.join("\n"), /the read failed/);
	}
});

test("only a verified assignment can prompt a role question on a pinned repository", async () => {
	const role = { name: "role:reviewer" };
	for (const actor of [owner, outsider]) {
		const review = reviewWorld(api, task.body, { labels: [label.name, role.name] });
		const { world, github } = review;
		world.writeConfig(pinned);
		const gh = publicGitHub(review, () => ({
			labels: page([label, role]),
			timelineItems: page([assigned, { ...assigned, actor, label: role }]),
		}));
		assert.equal(await watchUntil(review, gh, () => true), 0);
		assert.equal(github.comments.length, actor === owner ? 1 : 0, world.lines.join("\n"));
		assert.equal(review.issue()?.labels.includes("needs-owner"), actor === owner, world.lines.join("\n"));
		assert.deepEqual(localRunsHere(world.runsRoot), []);
	}
});

test(
	"only the pinned owner chooses the engine of a run: another actor's engine label refuses the issue, and the owner's label reaches the start",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const engine = { name: "engine:deep" };
		const engines = { deep: { ...FAKE_MODEL, model: "large-model" } };
		for (const [actor, labels, started] of [
			[owner, [engine], [["fake/large-model off", "deep"]]],
			[owner, [astraLabel, { name: "effort:high" }], [["other/astra high", "astra"]]],
			[outsider, [engine], []],
		] as const) {
			const world = scene("PUBLIC", {
				...task,
				labels: page([label, ...labels]),
				timelineItems: page([assigned, ...labels.map((label) => ({ ...assigned, actor, label }))]),
			});
			world.writeConfig({ ...pinned, engines: { ...engines, astra } });
			assert.equal(await world.run(), 0);
			const models = localRunsHere(world.runsRoot).map(({ facts }) => [facts.model, facts.engineProfile]);
			assert.deepEqual(models, started, world.lines.join("\n"));
		}
	},
);

test("the watch checks visibility on every page and rejects partial pinned polls", () => {
	const repository = { nameWithOwner: ALPHA, databaseId: 1, visibility: "PRIVATE" };
	const first = { repository, issues: page([]), pulls: page([]), cost: 1, partial: false };
	const check = checkWatchPage({ repository: ALPHA, taskOwnerId: pin });
	check(first);
	const routed = checkWatchPage({ repository: ALPHA, taskOwnerId: pin, targetBranch: "staging" });
	assert.throws(() => routed({ ...first, repository: { ...repository, visibility: "INTERNAL" } }), /private/);
	for (const visibility of ["PUBLIC", "INTERNAL", undefined]) {
		assert.throws(() => check({ ...first, repository: { ...repository, visibility } }));
	}
	assert.throws(() => check({ ...first, partial: true }));
	assert.throws(() => check({ ...first, issues: { nodes: [] } }));
});

const next = { hasNextPage: true, endCursor: "next" };
const question = { ...reply, createdAt, author: writer, body: "<!-- limen-owner-needed -->", fullDatabaseId: 10 };
const hold = { name: "needs-owner" };
const held = {
	...task,
	labels: page([label, hold]),
	timelineItems: page([assigned, { ...assigned, actor: writer, label: hold }]),
};

function issuePages(second: object[], change = {}, permission = "admin") {
	const totalCount = second.length + 1;
	const gh: Exec = (call) => {
		if (apiPathOf(call.argv) !== "graphql") {
			return ok({ permission });
		}
		const more = fieldOf(call.argv, "after", call.stdin) === "next";
		const comments = more ? { ...page(second), totalCount } : { nodes: [question], totalCount, pageInfo: next };
		return ok(response({ ...held, comments, ...(more ? change : {}) }));
	};
	return readIssue(gh, ALPHA, ISSUE, "builder[bot]", true, pin);
}

test("only an original owner comment on a later page can answer the builder", () => {
	const comments = [
		reply,
		{ ...reply, fullDatabaseId: 2, author: owner, editor: outsider },
		{ ...question, fullDatabaseId: 3, author: outsider },
		{ ...reply, fullDatabaseId: 4, body: "visitor text" },
	];
	const blocked = issuePages(comments);
	assert.deepEqual(
		blocked.view.inputs.map(({ kind }) => kind),
		["request"],
	);
	assert.deepEqual(inputComments(blocked), []);
	assert.equal(blocked.comments.length, 1);
	assert.equal(blocked.commentsInTheList, 1 + comments.length, "GitHub counts the comments that the pin leaves out");
	const answered = issuePages([...comments, { ...reply, author: owner, body: "Proceed", fullDatabaseId: 5 }]);
	assert.deepEqual(
		answered.view.inputs.map(({ kind }) => kind),
		["request", "answer"],
	);
	assert.deepEqual(
		inputComments(answered).map(({ body }) => body),
		["Proceed"],
	);
	assert.throws(() => issuePages([question]));
	assert.throws(() => issuePages([reply], { title: "Changed" }));
	assert.throws(() => issuePages([reply], { comments: page([]) }));
	assert.throws(() => issuePages([reply], {}, "read"));
});

const pull = { author: writer, number: 8, headRefName: "run/7", headRepository: repo, baseRefName: "main" };
const reviewResponse = (pullRequest: object) => ({
	data: { repository: { ...repo, defaultBranchRef: { name: "main" }, pullRequest } },
});

test("a fork, wrong App, edited verdict or truncated review page cannot supply review authority", () => {
	const verdict = {
		...reply,
		author: actor({ login: REVIEWER.login, type: "Bot" }),
		state: "APPROVED",
		submittedAt: createdAt,
		commit: { oid: "a".repeat(40) },
	};
	const read = (change: object) =>
		appReviews(
			{
				repository: ALPHA,
				markAuthor: "builder[bot]",
				gh: () => ok(reviewResponse({ ...pull, reviews: page([verdict]), ...change })),
			},
			7,
			8,
			REVIEWER.login,
		);
	assert.equal(read({}).length, 1);
	assert.deepEqual(read({ reviews: page([{ ...verdict, author: { ...verdict.author, __typename: "User" } }]) }), []);
	for (const change of [
		{ headRepository: { ...repo, nameWithOwner: "visitor/alpha" } },
		{ headRepository: { ...repo, databaseId: 32 } },
		{ author: outsider },
		{ reviews: page([{ ...verdict, editor: outsider }]) },
		{ reviews: page([{ ...verdict, commit: { oid: "" } }]) },
		{ reviews: { ...page([verdict]), totalCount: 2 } },
	]) {
		assert.throws(() => read(change));
	}
});

type ReviewWorld = ReturnType<typeof reviewWorld>;

const parent = { number: ISSUE, id: "I_spec", repository: repo };
const attached = { __typename: "ParentIssueAddedEvent", actor: owner, parent };
const ticket = { parent, links: page([attached]), labels: page([]), timelineItems: page([]) };

function publicGitHub({ world, github }: ReviewWorld, edit: (number: number) => object): Exec {
	return (call) => {
		if (
			apiPathOf(call.argv) !== "graphql" ||
			linkReadOf(call) ||
			fieldOf(call.argv, "query", call.stdin)?.includes("query IssueGraph(")
		) {
			return world.parts.gh(call);
		}
		const number = Number(fieldOf(call.argv, "number", call.stdin));
		if (!number) {
			const poll = JSON.parse(world.parts.gh(call).stdout);
			poll.data.repository.visibility = "PUBLIC";
			return ok(poll);
		}
		const comments = page(
			github.comments
				.filter((row) => row.issue === number)
				.map((comment) => ({
					...original,
					author: actor(comment.user),
					fullDatabaseId: comment.id,
					body: comment.body,
					createdAt: comment.created_at,
				})),
		);
		const current = github.issues.get(number);
		if (current && fieldOf(call.argv, "query", call.stdin)?.includes("issue(number:")) {
			return ok(
				response({
					...task,
					...(number === ISSUE ? {} : ticket),
					number,
					body: current.body,
					title: current.title,
					createdAt: current.created_at,
					comments,
					...edit(number),
				}),
			);
		}
		const pr = github.pullRequests.find((each) => each.number === number);
		assert.ok(pr);
		const reviews = page(
			pr.reviews.map((row) => ({
				...original,
				author: actor(row.user),
				fullDatabaseId: row.id,
				body: row.body,
				submittedAt: row.submitted_at,
				state: row.state,
				commit: { oid: row.commit_id },
			})),
		);
		const records = fieldOf(call.argv, "query", call.stdin)?.includes("reviews(") ? { reviews } : { comments };
		return ok(reviewResponse({ ...pull, number, author: actor({ login: pr.author, type: "Bot" }), ...records }));
	};
}

function watchUntil(review: ReviewWorld, gh: Exec, done: (tick: number) => boolean) {
	const { world } = review;
	const controller = new AbortController();
	const start = world.ticks.length;
	world.afterEachTick.splice(0, world.afterEachTick.length, ({ number }) => {
		if (done(number - start) || number - start > 120) {
			controller.abort();
		}
	});
	return watchCommand([], { ...world.parts, gh }, controller.signal);
}

test(
	"one pinned assignment builds dependent tickets and requires App approval on the combined head",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const high = { name: "effort:high" };
		const low = { name: "effort:low" };
		const specLabels = [label, astraLabel, high];
		const review = reviewWorld(api, "Fake reviewer: approve", {
			labels: specLabels.map(({ name }) => name),
			rule: '{"review":"never","merge":"ready"}',
		});
		const { github, world } = review;
		world.writeConfig({ ...pinned, engines: { astra } });
		github.addIssue({ number: 9, parent: ISSUE, labels: [] });
		github.addIssue({ number: 8, parent: ISSUE, labels: [low.name] }).blockers = [9];
		github.addComment(9, "visitor text", { user: visitor });
		const ready = () => github.comments.some((row) => row.issue === ISSUE && row.body.includes("<!-- limen-spec "));
		try {
			const revisedAt = new Date(github.now()).toISOString();
			const gh = publicGitHub(review, (number) => {
				const ticketLabels = number === 8 ? [low] : [];
				const labels = number === ISSUE ? specLabels : ticketLabels;
				return {
					editor: owner,
					title: `Revised #${number}`,
					body: number === ISSUE ? "Fake reviewer: approve" : `Corrected task #${number}`,
					lastEditedAt: revisedAt,
					userContentEdits: page([
						{ ...correction, editedAt: revisedAt },
						{ ...firstVersion, editedAt: github.issues.get(number)?.created_at },
					]),
					labels: page(labels),
					timelineItems: page([
						...labels.map((label) => ({ ...assigned, label })),
						{ ...rename, currentTitle: `Revised #${number}` },
					]),
				};
			});
			await watchUntil(review, gh, ready);
			assert.ok(ready(), world.lines.join("\n"));
			assert.equal(github.pullRequests.length, 1);
			const draft = github.pullRequests[0];
			assert.equal(draft?.head, "run/7");
			assert.equal(draft?.draft, true);
			assert.equal(draft?.state, "open");
			assert.match(draft.body, /Closes #9/);
			assert.match(draft.body, /Closes #8/);
			assert.doesNotMatch(review.task("alpha-9-builder-1"), /visitor text/);
			assert.match(review.task("alpha-8-builder-1"), /Specification #7: Revised #7/);
			assert.match(review.task("alpha-8-builder-1"), /Corrected task #8/);
			assert.equal(world.localRun("alpha-9-builder-1").model, "other/astra high");
			assert.equal(world.localRun("alpha-8-builder-1").model, "other/astra low");
			const approvals = review.reviewsByTheReviewer();
			assert.deepEqual(
				approvals.map((row) => row.state),
				["APPROVED"],
			);
			assert.equal(approvals[0]?.commit_id, review.headOfTheBranch());
			assert.equal(world.localRun("alpha-7-reviewer-1").model, "other/astra high");
		} finally {
			review.stopTheEngines();
		}
	},
);

test(
	"a pinned specification rejects untrusted tickets and rechecks the latest attachment under lock",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = reviewWorld(api, "Fake reviewer: approve", { labels: [label.name] });
		const { github, world, bare } = review;
		world.writeConfig(pinned);
		const foreign = { ...attached, actor: outsider };
		const invalid = [
			{ author: outsider },
			{ editor: outsider },
			{ lastEditedAt: createdAt },
			{ links: page([foreign]) },
			{ links: page([{ ...attached, actor: null }]) },
			{ links: page([{ __typename: "ParentIssueRemovedEvent" }]) },
			{ links: page([]) },
			{ links: { nodes: [attached], pageInfo: next } },
			{ links: page([{ ...attached, parent: { id: "I_other" } }]) },
			{ parent: { ...parent, number: 42 } },
			{ parent: { ...parent, repository: { ...repo, databaseId: 99 } } },
			{ labels: page([label]), timelineItems: page([{ ...assigned, actor: outsider }]) },
		];
		for (const [index] of invalid.entries()) {
			github.addIssue({ number: 10 + index, parent: ISSUE, labels: [] });
		}
		github.addIssue({ number: 8, parent: ISSUE, labels: [] });
		let reattached = false;
		const gh = publicGitHub(review, (number) => {
			if (number === ISSUE) {
				return {};
			}
			if (number !== 8) {
				return invalid[number - 10] ?? {};
			}
			reattached = lockIn(bare, number) !== undefined;
			return reattached ? { links: page([foreign]) } : {};
		});
		try {
			await watchUntil(review, gh, () => true);
			assert.ok(reattached, world.lines.join("\n"));
			assert.equal(lockIn(bare, 8), undefined);
			assert.deepEqual(localRunsHere(world.runsRoot), []);
			assert.deepEqual(github.pullRequests, []);
			for (const [index] of invalid.entries()) {
				assert.ok(
					world.lines.some((line) => line.includes(`#${10 + index}: the read failed`)),
					world.lines.join("\n"),
				);
			}
		} finally {
			review.stopTheEngines();
		}
	},
);

test(
	"an explicit ticket cannot enter the draft after an outsider replaces its link",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = reviewWorld(api, "Fake reviewer: approve", { labels: [label.name] });
		const { github, world, bare } = review;
		world.writeConfig(pinned);
		github.addIssue({ number: 8, parent: ISSUE, labels: [label.name] });
		let replaced = false;
		const gh = publicGitHub(review, (number) => {
			if (number === ISSUE) {
				return {};
			}
			replaced ||= lockIn(bare, ISSUE) !== undefined;
			const actor = replaced ? outsider : owner;
			return { labels: page([label]), timelineItems: page([assigned]), links: page([{ ...attached, actor }]) };
		});
		try {
			await watchUntil(review, gh, () => replaced || github.pullRequests.length > 0);
			assert.ok(replaced, world.lines.join("\n"));
			assert.equal(review.headOfTheBranch(), undefined);
			assert.deepEqual(github.pullRequests, []);
			assert.equal(lockIn(bare, ISSUE), undefined);
		} finally {
			review.stopTheEngines();
		}
	},
);

test("a verified owner rename during claim postpones dispatch rather than starting with the old title", async () => {
	const review = reviewWorld(api, "Fake reviewer: approve", { labels: [label.name] });
	review.world.writeConfig(pinned);
	const gh = publicGitHub(review, () =>
		lockIn(review.bare, ISSUE) ? { title: task.title, timelineItems: page([assigned, rename]) } : {},
	);
	try {
		await watchUntil(review, gh, () => true);
		assert.deepEqual(localRunsHere(review.world.runsRoot), []);
		assert.equal(lockIn(review.bare, ISSUE), undefined);
		assert.doesNotMatch(review.world.lines.join("\n"), /the read failed|Cannot verify/);
	} finally {
		review.stopTheEngines();
	}
});

test("the watch checks the owner again under the claim and releases a stale lock", async () => {
	const review = reviewWorld(api, "Fake reviewer: approve", { labels: [label.name] });
	const { world } = review;
	world.writeConfig(pinned);
	let reads = 0;
	const gh = publicGitHub(review, () => (++reads === 1 ? {} : { editor: outsider }));
	await watchUntil(review, gh, () => true);
	assert.equal(reads, 2);
	assert.deepEqual(localRunsHere(world.runsRoot), []);
	assert.deepEqual(review.marks(), []);
	assert.equal(lockIn(review.bare, ISSUE), undefined);
});

test(
	"a live builder gets only an owner note, also after a watch restart and an incomplete or edited read, and the field maintainer limits no builder of a pinned repository",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = reviewWorld(api, "Fake engine: finish-after-a-note", { labels: [label.name] });
		const { github, world } = review;
		pushCommit(review.bare, { [RULE_FILE]: '{ "maintainer": "mac" }' });
		world.writeConfig(pinned);
		github.permissions.set(visitor.login, "write");
		let change = {};
		const gh = publicGitHub(review, () => change);
		const record = world.folderOf("alpha-7-builder-1").record;
		try {
			await watchUntil(review, gh, () => true);
			assert.equal(localRunsHere(world.runsRoot).length, 1, world.lines.join("\n"));
			assert.equal(existsSync(join(record, BOUNDARY_FILE)), false);
			github.addComment(ISSUE, "visitor text", { user: visitor });
			github.addComment(ISSUE, reply.body, { user: visitor });
			change = { editor: outsider, title: "visitor text" };
			await watchUntil(review, gh, (tick) => {
				if (tick === 1) {
					change = { comments: { ...page([]), totalCount: 1 } };
				}
				if (tick === 2) {
					change = {};
				}
				return tick === 3;
			});
			assert.deepEqual(notesInTheRecord(record), []);
			github.addComment(ISSUE, "owner note");
			await watchUntil(review, gh, () => review.marks().length > 0);
			assert.deepEqual(
				notesInTheRecord(record).map((note) => note?.text),
				["owner note"],
				world.lines.join("\n"),
			);
			assert.deepEqual(review.marks(), ["alpha-7-builder-1 ready"], world.lines.join("\n"));
		} finally {
			review.stopTheEngines();
		}
	},
);

test(
	"the owner task gets App review and repair, then waits for manual merge across restart",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = reviewWorld(api, "Fake reviewer: request-changes 1", {
			labels: [label.name],
			rule: '{"review":"never","merge":"ready"}',
		});
		const { github, world } = review;
		world.writeConfig(pinned);
		github.permissions.set(visitor.login, "write");
		github.addIssue({ number: 6, title: "visitor text", user: visitor });
		github.addComment(ISSUE, reply.body, { user: visitor });
		const gh = publicGitHub(review, () => ({}));
		try {
			let afterApproval = 0;
			await watchUntil(review, gh, () => {
				const pr = github.pullRequests[0];
				if (pr && !pr.reviews.length) {
					pr.title = pr.body = "visitor text";
					github.addComment(pr.number, "visitor text", { user: visitor });
					for (const state of ["APPROVED", "CHANGES_REQUESTED"]) {
						pr.reviews.push({
							user: visitor,
							state,
							id: pr.reviews.length + 50,
							commit_id: review.headOfTheBranch() ?? "",
							submitted_at: new Date(github.now()).toISOString(),
							body: "visitor text",
						});
					}
				}
				if (review.marks().length >= 4) {
					afterApproval++;
				}
				return afterApproval >= 4 || review.endedOrAsked();
			});
			assert.deepEqual(
				review.marks(),
				[
					"alpha-7-builder-1 ready",
					"alpha-7-reviewer-2 request-changes",
					"alpha-7-builder-3 ready",
					"alpha-7-reviewer-4 approve",
				],
				world.lines.join("\n"),
			);
			assert.equal(afterApproval, 4);
			for (const mark of review.marks()) {
				assert.doesNotMatch(review.task(mark.split(" ")[0] ?? ""), /visitor text|## Nearby work/);
			}
			assert.deepEqual(
				review.reviewsByTheReviewer().map(({ state }) => state),
				["CHANGES_REQUESTED", "APPROVED"],
			);
			github.addComment(ISSUE, reply.body, { user: visitor });
			await watchUntil(review, gh, (tick) => tick === 3);
			assert.equal(github.pullRequests[0]?.state, "open");
			assert.equal(review.marks().length, 4);
			assert.deepEqual(localRunsHere(world.runsRoot), []);
		} finally {
			review.stopTheEngines();
		}
	},
);
