import assert from "node:assert/strict";
import { test } from "node:test";
import type { Exec } from "../host/exec.ts";
import { localRunsHere } from "../host/machine.ts";
import { endedAndItsParentDidNotCollectIt, processAlive } from "../host/process.ts";
import { apiPathOf, branchHead, type FakeGitHub, type FakeIssue, failed, fieldOf, OWNER, ok } from "./fake-gh.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const SPECIFICATION = 7;
const TICKET = 8;
const PIN = 71;
const OWNER_ACTOR = { __typename: "User", login: OWNER.login, databaseId: PIN };
const page = (nodes: readonly unknown[]) => ({ nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false } });

function issueOnGraphQL(github: FakeGitHub, issue: FakeIssue) {
	const repository = { nameWithOwner: ALPHA, databaseId: github.databaseId };
	const labels = issue.labels.map((name) => ({ name }));
	const parent = issue.parent === undefined ? null : { number: issue.parent, id: `issue-${issue.parent}`, repository };
	return ok({
		data: {
			repository: {
				...repository,
				issue: {
					number: issue.number,
					state: issue.state.toUpperCase(),
					title: issue.title,
					body: issue.body,
					createdAt: issue.created_at,
					author: OWNER_ACTOR,
					editor: null,
					lastEditedAt: null,
					userContentEdits: page([]),
					labels: page(labels),
					timelineItems: page(labels.map((label) => ({ __typename: "LabeledEvent", actor: OWNER_ACTOR, label }))),
					parent,
					links: page(parent ? [{ __typename: "ParentIssueAddedEvent", actor: OWNER_ACTOR, parent }] : []),
					comments: page(
						github.comments
							.filter((comment) => comment.issue === issue.number)
							.map((comment) => ({
								fullDatabaseId: comment.id,
								author: { __typename: comment.user.type, login: comment.user.login },
								body: comment.body,
								createdAt: comment.created_at,
								lastEditedAt: null,
								editor: null,
							})),
					),
				},
			},
		},
	});
}

function pinnedSpecification() {
	const world = watchWorld([ALPHA]);
	const github = world.githubOf(ALPHA);
	const bare = world.repositories[0]?.bare ?? "";
	world.writeConfig({
		repositories: [ALPHA],
		places: ["mac"],
		engine: FAKE_MODEL,
		limits: TIMES_LONGER_THAN_A_TEST,
		taskOwnerIds: { [ALPHA]: PIN },
	});
	const specification = github.addIssue({ number: SPECIFICATION, labels: ["run:mac"] });
	const ticket = github.addIssue({ number: TICKET, parent: SPECIFICATION, body: "Fake engine: wait-for-the-test" });
	github.addIssue({ number: 9, parent: SPECIFICATION }).blockers = [10];
	github.addIssue({ number: 10 });
	return { world, github, bare, specification, ticket };
}

type PollState = "outage" | "partial" | "complete";

function publicGitHub(original: Exec, github: FakeGitHub, pollState: () => PollState): Exec {
	return (call) => {
		const query = fieldOf(call.argv, "query", call.stdin);
		if (apiPathOf(call.argv) !== "graphql" || query?.includes("query IssueGraph(")) {
			return original(call);
		}
		const number = Number(fieldOf(call.argv, "number", call.stdin));
		if (number) {
			const issue = github.issues.get(number);
			assert.ok(issue);
			return issueOnGraphQL(github, issue);
		}
		const state = pollState();
		if (state === "outage") {
			return failed("connection lost during repository poll");
		}
		const poll = JSON.parse(original(call).stdout);
		poll.data.repository.visibility = "PUBLIC";
		if (state === "partial") {
			const row = poll.data.repository.issues.nodes.find((issue: { number: number }) => issue.number === TICKET);
			delete row.blockedBy;
		}
		return ok(poll);
	};
}

function liveTicketPid(runsRoot: string, lines: readonly string[]) {
	const [local] = localRunsHere(runsRoot);
	assert.ok(local?.facts.specification === SPECIFICATION, lines.join("\n"));
	return local.facts.pid;
}

test(
	"a pinned inherited job survives missing evidence, stops after detachment and uses a new attempt on reattachment",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, bare, ticket } = pinnedSpecification();
		let state: PollState = "complete";
		let pid = 0;
		const gh = publicGitHub(world.parts.gh, github, () => state);
		Object.assign(world.parts, { gh });
		world.afterEachTick.push(({ number }) => {
			if (number === 1) {
				pid = liveTicketPid(world.runsRoot, world.lines);
				assert.ok(lockIn(bare, TICKET));
				state = "outage";
				ticket.parent = undefined;
			} else if (number === 2 || number === 3) {
				assert.ok(processAlive(pid));
				assert.ok(lockIn(bare, TICKET));
				state = number === 2 ? "partial" : "complete";
			} else if (number === 4) {
				assert.ok(!processAlive(pid) || endedAndItsParentDidNotCollectIt(pid), world.lines.join("\n"));
				assert.equal(lockIn(bare, TICKET), undefined);
				assert.deepEqual(localRunsHere(world.runsRoot), []);
				assert.equal(branchHead(bare, `run/${TICKET}`), undefined);
				ticket.parent = SPECIFICATION;
			} else if (number === 5) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		assert.deepEqual(
			localRunsHere(world.runsRoot).map((local) => local.facts.run),
			["alpha-8-builder-2"],
			world.lines.join("\n"),
		);
		assert.deepEqual(github.pullRequests, []);
	},
);

for (const why of ["the parent closed", "the parent lost its run label", "the ticket closed"] as const) {
	test(`a pinned inherited job stops when ${why}`, TEST_THAT_STARTS_PROCESSES, async () => {
		const { world, github, bare, specification, ticket } = pinnedSpecification();
		let pid = 0;
		let outage = false;
		const gh = publicGitHub(world.parts.gh, github, () => "complete");
		const absent = why === "the ticket closed" ? TICKET : SPECIFICATION;
		const withOutage: Exec = (call) =>
			outage && apiPathOf(call.argv) === `repos/${ALPHA}/issues/${absent}` ? failed("connection lost") : gh(call);
		Object.assign(world.parts, { gh: withOutage });
		world.afterEachTick.push(({ number }) => {
			if (number === 1) {
				pid = liveTicketPid(world.runsRoot, world.lines);
				if (why === "the parent closed") {
					specification.state = "closed";
				} else if (why === "the parent lost its run label") {
					specification.labels = [];
				} else {
					ticket.state = "closed";
				}
				outage = why !== "the parent lost its run label";
			} else if (number === 2 && outage) {
				assert.ok(processAlive(pid));
				assert.ok(lockIn(bare, TICKET));
				outage = false;
			} else {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		assert.equal(processAlive(pid), false, world.lines.join("\n"));
		assert.equal(lockIn(bare, TICKET), undefined);
		assert.deepEqual(localRunsHere(world.runsRoot), []);
		assert.equal(branchHead(bare, `run/${TICKET}`), undefined);
		assert.deepEqual(github.pullRequests, []);
	});
}
