import assert from "node:assert/strict";
import { test } from "node:test";
import { pollRepository } from "../github/poll.ts";
import { readIssueGraph } from "../github/spec-graph.ts";
import { checkWatchPage } from "../github/watch-page.ts";
import type { Exec } from "../host/exec.ts";
import { failed, fieldOf, ok, okText } from "./fake-gh.ts";
import { gitHubWith, issue, R } from "./poll-world.ts";

const relation = (number: number, nameWithOwner = R) => ({ number, repository: { nameWithOwner } });
const blocker = (number: number, state: string, repository = R) => ({
	...relation(number, repository),
	state,
	stateReason: state === "CLOSED" ? "COMPLETED" : null,
});
const connection = (...nodes: readonly unknown[]) => ({
	totalCount: nodes.length,
	pageInfo: { hasNextPage: false },
	nodes,
});
const watch = () => checkWatchPage({ repository: R, taskOwnerId: 10 });

const related = {
	...issue(7),
	parent: relation(2, "Octo/Demo"),
	subIssuesSummary: { total: 3, completed: 2 },
	subIssues: { totalCount: 3 },
	issueDependenciesSummary: { blockedBy: 2, totalBlockedBy: 4 },
	blockedBy: connection(
		blocker(3, "OPEN"),
		blocker(4, "CLOSED"),
		blocker(3, "OPEN", "octo/other"),
		blocker(5, "CLOSED", "octo/other"),
	),
};

const graphOfRelated = { parent: 2, total: 3, closed: 2, blockers: [3], externalBlocker: true, incomplete: false };
const ordinary = { total: 0, closed: 0, blockers: [], externalBlocker: false, incomplete: false };

const issueResponse = (row: unknown, nameWithOwner = R) => ({ data: { repository: { nameWithOwner, issue: row } } });

test("the batch poll observes native graph counts and keeps only open same-repository blocker numbers", () => {
	const externalParent = { ...issue(8), parent: relation(2, "octo/other") };
	const closedBlocker = {
		...issue(9),
		issueDependenciesSummary: { blockedBy: 0, totalBlockedBy: 1 },
		blockedBy: connection(blocker(3, "CLOSED", "octo/other")),
	};
	const world = gitHubWith([related, externalParent, closedBlocker], []);
	const observed = pollRepository(world.gh, R, watch());
	assert.deepEqual(
		observed.issues.map((row) => row.graph),
		[graphOfRelated, ordinary, ordinary],
	);
	assert.equal(world.calls.length, 1);
});

test("an incomplete issue graph blocks only its issue, including when native counts include hidden dependencies", () => {
	const defects = {
		"missing parent result": { parent: undefined },
		"unidentified parent repository": { parent: { number: 2, repository: {} } },
		"own parent": { parent: relation(7) },
		"missing summary": { subIssuesSummary: undefined },
		"impossible progress": { subIssuesSummary: { total: 3, completed: 4 } },
		"hidden sub-issue": { subIssues: { totalCount: 2 } },
		"label pagination": { labels: { ...related.labels, pageInfo: { hasNextPage: true } } },
		"omitted label": { labels: { ...related.labels, totalCount: 2 } },
		"unknown label": { labels: connection(null) },
		"missing label count": { labels: { nodes: related.labels.nodes } },
		"missing label page": { labels: null },
		"missing blocker connection": { blockedBy: undefined },
		"blocker pagination": { blockedBy: { ...related.blockedBy, pageInfo: { hasNextPage: true } } },
		"hidden blocker in connection": { blockedBy: { ...related.blockedBy, totalCount: 5 } },
		"hidden blocker in native summary": { issueDependenciesSummary: { blockedBy: 2, totalBlockedBy: 5 } },
		"only open blockers differ": { issueDependenciesSummary: { blockedBy: 3, totalBlockedBy: 4 } },
		"missing dependency summary": { issueDependenciesSummary: undefined },
		"null blocker": { blockedBy: { ...related.blockedBy, nodes: [null, ...related.blockedBy.nodes.slice(1)] } },
		"ambiguous state": {
			blockedBy: { ...related.blockedBy, nodes: [blocker(3, "UNKNOWN"), ...related.blockedBy.nodes.slice(1)] },
		},
		"repeated blocker": {
			blockedBy: connection(
				blocker(3, "OPEN"),
				blocker(4, "CLOSED"),
				blocker(3, "OPEN", "OCTO/DEMO"),
				blocker(5, "CLOSED"),
			),
		},
	};
	for (const [description, defect] of Object.entries(defects)) {
		const invalid = { ...related, ...defect };
		const world = gitHubWith([invalid, issue(8)], []);
		const poll = pollRepository(world.gh, R, watch());
		assert.equal(poll.issues[0]?.graph?.incomplete, true, description);
		assert.deepEqual(poll.issues[1]?.graph, ordinary, description);
		assert.equal(readIssueGraph(() => ok(issueResponse(invalid)), R, 7).incomplete, true, description);
	}
});

function batchWithError(row: unknown, path: readonly (string | number)[], status: number): Exec {
	return () => {
		const repository = {
			nameWithOwner: R,
			visibility: "PUBLIC",
			databaseId: 76543,
			defaultBranchRef: { name: "main" },
			issues: connection(row, issue(8)),
			pullRequests: connection(),
		};
		const errors = [{ message: "data unavailable", path }];
		return { ...ok({ data: { repository, rateLimit: { cost: 1 } }, errors }), status };
	};
}

test("localized GraphQL errors invalidate just the affected graph, even if gh exits 1 or GitHub nulls the row", () => {
	const path = ["repository", "issues", "nodes", 0, "blockedBy"];
	const errored = pollRepository(batchWithError(related, path, 1), R, watch());
	assert.deepEqual(
		errored.issues.map((row) => row.graph?.incomplete),
		[true, false],
	);
	const redacted = pollRepository(batchWithError(null, path, 1), R, watch());
	assert.deepEqual(
		redacted.issues.map((row) => [row.number, row.graph]),
		[[8, ordinary]],
	);
	assert.throws(() => pollRepository(batchWithError(related, ["repository", "issues"], 0), R, watch()));
});

test("claim-time and publish-time reads query the named issue again and reject inconsistent identity or partial data", () => {
	let row = related;
	let calls = 0;
	const gh: Exec = (call) => {
		assert.deepEqual(call.argv.slice(0, 2), ["api", "graphql"]);
		assert.equal(fieldOf(call.argv, "owner", call.stdin), "octo");
		assert.equal(fieldOf(call.argv, "name", call.stdin), "demo");
		assert.equal(fieldOf(call.argv, "number", call.stdin), "7");
		calls += 1;
		return ok(issueResponse(row));
	};
	assert.deepEqual(readIssueGraph(gh, R, 7), graphOfRelated);
	row = {
		...row,
		blockedBy: connection(blocker(3, "CLOSED")),
		issueDependenciesSummary: { blockedBy: 0, totalBlockedBy: 1 },
	};
	assert.deepEqual(readIssueGraph(gh, R, 7), { ...graphOfRelated, blockers: [], externalBlocker: false });
	assert.equal(calls, 2);
	for (const fetch of [
		() => failed("HTTP 503"),
		() => okText("not json"),
		() => ok(issueResponse(null)),
		() => ok(issueResponse({ ...related, state: "CLOSED" })),
		() => ok(issueResponse({ ...related, number: 8 })),
		() => ok(issueResponse(related, "octo/other")),
		() => ok({ ...issueResponse(related), errors: [{ message: "blocked", path: ["repository", "issue", "labels"] }] }),
	]) {
		assert.equal(readIssueGraph(fetch, R, 7).incomplete, true);
	}
});

test("only explicit completion satisfies local and external closed dependencies", () => {
	for (const repo of [R, "octo/other"]) {
		for (const stateReason of ["NOT_PLANNED", "DUPLICATE", null, undefined, "COMPLETED"]) {
			const row = {
				...issue(9),
				issueDependenciesSummary: { blockedBy: 0, totalBlockedBy: 1 },
				blockedBy: connection({ ...blocker(3, "CLOSED", repo), stateReason }),
			};
			const result = pollRepository(gitHubWith([row], []).gh, R, watch());
			assert.equal(result.issues[0]?.graph?.incomplete, stateReason !== "COMPLETED");
			assert.equal(readIssueGraph(() => ok(issueResponse(row)), R, 9).incomplete, stateReason !== "COMPLETED");
		}
	}
});
