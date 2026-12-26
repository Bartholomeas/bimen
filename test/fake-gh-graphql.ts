import { ISSUES_ON_ONE_PAGE, PULL_REQUESTS_ON_ONE_PAGE } from "../github/poll.ts";
import type { Answer } from "../host/exec.ts";
import {
	type Api,
	branchHead,
	type FakeGitHub,
	type FakeIssue,
	type FakePullRequest,
	failed,
	fieldOf,
	ok,
} from "./fake-gh.ts";
import { headOf } from "./fake-gh-pulls.ts";

const SUFFIX_THAT_GRAPHQL_LEAVES_OUT = /\[bot\]$/;

const stateOf = (issue: FakeIssue) => issue.state.toUpperCase();

function issueNodeOf(github: FakeGitHub, issue: FakeIssue, children: readonly FakeIssue[]) {
	const repository = { nameWithOwner: github.repository };
	const blockers = issue.blockers ?? [];
	const blockersFound = blockers.flatMap((number) => {
		const blocker = github.issues.get(number);
		return blocker
			? [{ number, repository, state: stateOf(blocker), stateReason: blocker.state_reason?.toUpperCase() ?? null }]
			: [];
	});
	return {
		number: issue.number,
		id: `issue-${issue.number}`,
		state: stateOf(issue),
		parent: issue.parent === undefined ? null : { id: `issue-${issue.parent}`, number: issue.parent, repository },
		subIssuesSummary: {
			total: children.length,
			completed: children.filter((child) => child.state === "closed").length,
		},
		subIssues: { totalCount: children.length },
		issueDependenciesSummary: {
			blockedBy: blockersFound.filter((blocker) => blocker.state === "OPEN").length,
			totalBlockedBy: blockers.length,
		},
		blockedBy: { ...pageOf(blockersFound, undefined, 100), totalCount: blockersFound.length },
		title: issue.title,
		lastEditedAt: null,
		timelineItems: { totalCount: 0 },
		author: { __typename: issue.user.type, id: issue.user.login },
		updatedAt: issue.updated_at,
		comments: { totalCount: github.comments.filter((comment) => comment.issue === issue.number).length },
		labels: {
			...pageOf(
				issue.labels.map((name) => ({ name })),
				undefined,
				100,
			),
			totalCount: issue.labels.length,
		},
	};
}

function pullNodeOf(github: FakeGitHub, pull: FakePullRequest, bare: string) {
	const tip = pull.polledTip ?? branchHead(bare, pull.head);
	const ofAnApp = SUFFIX_THAT_GRAPHQL_LEAVES_OUT.test(pull.author);
	return {
		number: pull.number,
		headRefOid: pull.polledHead ?? headOf(pull, bare),
		headRef: tip ? { target: { oid: tip } } : null,
		headRefName: pull.head,
		baseRefName: pull.base,
		updatedAt: pull.updated_at,
		headRepository: { nameWithOwner: github.repository, databaseId: github.databaseId },
		author: { __typename: ofAnApp ? "Bot" : "User", login: pull.author.replace(SUFFIX_THAT_GRAPHQL_LEAVES_OUT, "") },
		labels: { nodes: pull.labels.map((name) => ({ name })) },
		reviews: { totalCount: pull.reviews.length },
	};
}

function pageOf<T>(all: readonly T[], after: string | undefined, size: number) {
	const start = after === undefined ? 0 : Number(after);
	const end = start + size;
	const pageInfo = { hasNextPage: end < all.length, endCursor: end < all.length ? String(end) : null };
	return { pageInfo, nodes: all.slice(start, end) };
}

export function graphqlApi({ path, call, github }: Api, bare: string): Answer | undefined {
	if (path !== "graphql") {
		return undefined;
	}
	const field = (name: string) => fieldOf(call.argv, name, call.stdin);
	const named = `${field("owner")}/${field("name")}`;
	if (named !== github.repository) {
		return failed(`GraphQL: Could not resolve to a Repository with the name '${named}'.`);
	}
	const query = field("query");
	if (query?.includes("query ParentModel(")) {
		const number = Number(field("number"));
		const parentNumber = github.issues.get(number)?.parent;
		const issue = parentNumber === undefined ? undefined : github.issues.get(parentNumber);
		const repository = { nameWithOwner: github.repository };
		const labels = issue?.labels.map((name) => ({ name })) ?? [];
		const parent = issue
			? {
					id: `issue-${issue.number}`,
					repository,
					labels: { ...pageOf(labels, undefined, 100), totalCount: labels.length },
				}
			: null;
		return ok({ data: { repository: { ...repository, issue: { number, parent } } } });
	}
	const childrenByParent = Map.groupBy(github.issues.values(), (issue) => issue.parent);
	if (query?.includes("query IssueGraph(")) {
		const issue = github.issues.get(Number(field("number")));
		const node = issue ? issueNodeOf(github, issue, childrenByParent.get(issue.number) ?? []) : null;
		return ok({ data: { repository: { nameWithOwner: github.repository, issue: node } } });
	}
	const issues = [...github.issues.values()]
		.filter((issue) => issue.state === "open")
		.sort((a, b) => a.number - b.number)
		.map((issue) => issueNodeOf(github, issue, childrenByParent.get(issue.number) ?? []));
	const pullRequests = github.pullRequests
		.filter((pull) => pull.state === "open")
		.sort((a, b) => a.number - b.number)
		.map((pull) => pullNodeOf(github, pull, bare));
	const scope = {
		databaseId: github.databaseId,
		nameWithOwner: github.repository,
		owner: github.organizationId
			? { __typename: "Organization", id: github.organizationId }
			: { __typename: "User", id: field("owner") },
		visibility: "PRIVATE",
	};
	if (query?.includes("collaborators(")) {
		const edges = [...github.permissions].map(([id, permission]) => ({
			node: { __typename: "User", id },
			permission: permission.toUpperCase(),
		}));
		const repository = {
			...scope,
			issues: { ...pageOf(issues, undefined, 100), totalCount: issues.length },
			collaborators: {
				totalCount: edges.length,
				edges: edges.slice(0, 50),
				pageInfo: { hasNextPage: edges.length > 50 },
			},
		};
		return ok({ data: { rateLimit: { cost: 1 }, repository } });
	}
	const repository = {
		...scope,
		defaultBranchRef: { name: "main" },
		...(field("issues") === "true" ? { issues: pageOf(issues, field("issuesAfter"), ISSUES_ON_ONE_PAGE) } : {}),
		...(field("pullRequests") === "true"
			? { pullRequests: pageOf(pullRequests, field("pullRequestsAfter"), PULL_REQUESTS_ON_ONE_PAGE) }
			: {}),
	};
	return ok({ data: { rateLimit: { cost: 1 }, repository } });
}
