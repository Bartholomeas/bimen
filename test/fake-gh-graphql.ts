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
import { blockedByOnGitHub, blockersOf, withTheErrorsOfHiddenLinks } from "./fake-gh-links.ts";
import { headOf } from "./fake-gh-pulls.ts";
import { rollupAnswer } from "./fake-gh-rollup.ts";

const SUFFIX_THAT_GRAPHQL_LEAVES_OUT = /\[bot\]$/;
const ISSUE_THAT_THE_QUERY_NAMES = /(issue\d+): issue\(number: (\d+)\)/g;

const stateOf = (issue: FakeIssue) => issue.state.toUpperCase();

function issueNodeOf(github: FakeGitHub, issue: FakeIssue, children: readonly FakeIssue[]) {
	const repository = { nameWithOwner: github.repository };
	const { open, connection } = blockedByOnGitHub(github, issue, blockersOf(github, issue), 100);
	return {
		number: issue.number,
		id: `issue-${issue.number}`,
		state: stateOf(issue),
		parent:
			issue.parent === undefined
				? null
				: {
						id: `issue-${issue.parent}`,
						number: issue.parent,
						repository,
						labels: { nodes: (github.issues.get(issue.parent)?.labels ?? []).map((name) => ({ name })) },
					},
		subIssuesSummary: {
			total: children.length,
			completed: children.filter((child) => child.state === "closed").length,
		},
		subIssues: { totalCount: children.length },
		issueDependenciesSummary: { blockedBy: open, totalBlockedBy: connection.totalCount },
		blockedBy: connection,
		title: issue.title,
		lastEditedAt: null,
		timelineItems: { totalCount: 0 },
		author: { __typename: issue.user.type, id: issue.user.login, login: issue.user.login },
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
		isDraft: pull.draft === true,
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

const tipOf = (bare: string, reference: string) => ({
	target: { oid: branchHead(bare, reference.replace("refs/heads/", "")) },
});

function pageOf<T>(all: readonly T[], after: string | undefined, size: number) {
	const start = after === undefined ? 0 : Number(after);
	const end = start + size;
	const pageInfo = { hasNextPage: end < all.length, endCursor: end < all.length ? String(end) : null };
	return { pageInfo, nodes: all.slice(start, end) };
}

function parentModelOf(github: FakeGitHub, number: number) {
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

function issueTitleOf(issue: FakeIssue | undefined, repository: object) {
	if (!issue) {
		return null;
	}
	const { number, title, user } = issue;
	return {
		number,
		title,
		author: { __typename: user.type, login: user.login },
		repository,
		timelineItems: { nodes: [] },
	};
}

const scopeOf = (github: FakeGitHub, owner: string | undefined) => ({
	databaseId: github.databaseId,
	nameWithOwner: github.repository,
	owner: github.organizationId
		? { __typename: "Organization", id: github.organizationId }
		: { __typename: "User", id: owner },
	visibility: "PRIVATE",
});

function refsOf(github: FakeGitHub, bare: string, target: string | undefined) {
	const name = github.defaultBranch ?? "main";
	return {
		defaultBranchRef: { name, ...(github.pollNamesTheBases ? tipOf(bare, `refs/heads/${name}`) : {}) },
		...(target === undefined ? {} : { targetRef: tipOf(bare, target) }),
	};
}

function landingFamilyNode(github: FakeGitHub, number: number, query: string, depth = 0): object | undefined {
	const issue = github.issues.get(number);
	if (!issue) {
		return undefined;
	}
	const identity = (n: number) => ({ number: n, id: `issue-${n}`, repository: { databaseId: github.databaseId } });
	if (!query.includes("subIssues(")) {
		const fields = query.split(`issue${number}: issue(number: ${number})`)[1]?.split("\n")[0];
		const body = fields?.includes(" body") ? issue.body : undefined;
		const author = { __typename: issue.user.type, login: issue.user.login };
		return {
			...identity(number),
			title: issue.title,
			state: issue.state.toUpperCase(),
			body,
			author,
			timelineItems: { nodes: [] },
			lastEditedAt: null,
			editor: null,
		};
	}
	if (depth === 5) {
		return { id: identity(number).id };
	}
	const parent = issue.parent === undefined ? null : landingFamilyNode(github, issue.parent, query, depth + 1);
	const children = [...github.issues.values()].filter((child) => child.parent === number);
	const limit = Number(/subIssues\(first: (\d+)\)/.exec(query)?.[1]);
	const nodes = children.slice(0, limit).map((child) => identity(child.number));
	return { ...identity(number), parent, subIssues: { totalCount: children.length, nodes } };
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
	const rollup = rollupAnswer(query ?? "", (commit) => ({
		runs: github.checks.get(commit) ?? [],
		statuses: github.combinedStatuses.get(commit)?.statuses ?? [],
	}));
	if (rollup) {
		return rollup;
	}
	if (query?.includes("query ParentModel(")) {
		return parentModelOf(github, Number(field("number")));
	}
	const childrenByParent = Map.groupBy(github.issues.values(), (issue) => issue.parent);
	if (query?.includes("query IssueGraph(")) {
		const issue = github.issues.get(Number(field("number")));
		const node = issue ? issueNodeOf(github, issue, childrenByParent.get(issue.number) ?? []) : null;
		return ok({ data: { repository: { nameWithOwner: github.repository, issue: node } } });
	}
	const scope = scopeOf(github, field("owner"));
	const issuesInTheQuery = [...(query ?? "").matchAll(ISSUE_THAT_THE_QUERY_NAMES)];
	if (issuesInTheQuery.length > 0) {
		const landing = query?.startsWith("query LandingFamily(");
		const nodes = Object.fromEntries(
			issuesInTheQuery.map(([, alias, number]) => [
				alias,
				landing && query
					? landingFamilyNode(github, Number(number), query)
					: issueTitleOf(github.issues.get(Number(number)), scope),
			]),
		);
		return ok({ data: { repository: { ...scope, ...nodes } } });
	}
	const issues =
		field("issues") === "true"
			? [...github.issues.values()].filter((issue) => issue.state === "open").sort((a, b) => a.number - b.number)
			: undefined;
	const pullRequests =
		field("pullRequests") === "true"
			? github.pullRequests.filter((pull) => pull.state === "open").sort((a, b) => a.number - b.number)
			: undefined;
	const issuePage = issues && pageOf(issues, field("issuesAfter"), Number(field("issueSize")));
	const pullPage = pullRequests && pageOf(pullRequests, field("pullRequestsAfter"), Number(field("pullSize")));
	const repository = {
		...scope,
		...refsOf(github, bare, field("hasTarget") === "true" ? (field("target") ?? "") : undefined),
		...(issuePage && {
			issues: {
				...issuePage,
				nodes: issuePage.nodes.map((issue) => issueNodeOf(github, issue, childrenByParent.get(issue.number) ?? [])),
			},
		}),
		...(pullPage && {
			pullRequests: { ...pullPage, nodes: pullPage.nodes.map((pull) => pullNodeOf(github, pull, bare)) },
		}),
	};
	return withTheErrorsOfHiddenLinks({ rateLimit: { cost: 1 }, repository });
}
