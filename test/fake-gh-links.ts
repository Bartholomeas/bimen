import { spawnSync } from "node:child_process";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { sameName } from "../github/names.ts";
import type { Answer, Call } from "../host/exec.ts";
import {
	type Api,
	type FakeGitHub,
	type FakeIssue,
	type FakeLink,
	type FakePullRequest,
	failed,
	fieldOf,
	ok,
} from "./fake-gh.ts";

const LINE_THAT_NAMES_AN_ISSUE_TO_CLOSE = /^Closes #(\d+)(?![\d])/m;

const reasonOnGitHub = (issue: FakeIssue) => issue.state_reason?.toUpperCase() ?? null;
const stateOnGitHub = (repository: string, issue: FakeIssue) => ({
	number: issue.number,
	state: issue.state.toUpperCase(),
	stateReason: reasonOnGitHub(issue),
	closedAt: issue.closed_at,
	repository: { nameWithOwner: repository },
});

export function blockersOf(github: FakeGitHub, issue: FakeIssue) {
	const links = new Map<string, FakeLink>();
	const repository = github.repository.toLowerCase();
	for (const number of issue.blockers ?? []) {
		links.set(`${repository}#${number}`, { issue: number });
	}
	for (const link of issue.blockedBy) {
		links.set(`${link.repository?.toLowerCase() ?? repository}#${link.issue}`, link);
	}
	return [...links.values()];
}

export function blockedByOnGitHub(github: FakeGitHub, issue: FakeIssue, links: readonly FakeLink[], limit: number) {
	const nodes: (ReturnType<typeof stateOnGitHub> | null)[] = [];
	let open = 0;
	for (const { issue: number, repository } of links) {
		if (repository && !sameName(repository, github.repository)) {
			nodes.push({
				number,
				state: "OPEN",
				stateReason: null,
				closedAt: null,
				repository: { nameWithOwner: repository },
			});
			open++;
		} else {
			const blocker = github.issues.get(number);
			if (blocker) {
				nodes.push(stateOnGitHub(github.repository, blocker));
				open += Number(blocker.state === "open");
			}
		}
	}
	const hasNextPage = nodes.length + issue.hiddenLinks > limit;
	if (nodes.length > limit) {
		nodes.length = limit;
	}
	for (let hidden = 0; hidden < issue.hiddenLinks && nodes.length < limit; hidden++) {
		nodes.push(null);
	}
	return {
		open,
		connection: { totalCount: links.length + issue.hiddenLinks, pageInfo: { hasNextPage }, nodes },
	};
}

type WithLinks = { readonly blockedBy: { readonly nodes: readonly unknown[] } };

type WithLinkErrors = {
	readonly rateLimit?: { readonly cost: number };
	readonly repository: { readonly issues?: { readonly nodes: readonly WithLinks[] }; readonly issue?: WithLinks };
};

export function withTheErrorsOfHiddenLinks(data: WithLinkErrors): Answer {
	const message = "Resource not accessible by integration";
	const errors = [];
	const at = (row: WithLinks, path: readonly (string | number)[]) =>
		row.blockedBy.nodes.flatMap((node, slot) =>
			node === null ? [{ type: "FORBIDDEN", path: ["repository", ...path, "blockedBy", "nodes", slot], message }] : [],
		);
	const { issue, issues } = data.repository;
	if (issue) {
		errors.push(...at(issue, ["issue"]));
	}
	for (const [row, value] of (issues?.nodes ?? []).entries()) {
		errors.push(...at(value, ["issues", "nodes", row]));
	}
	return errors.length > 0 ? { ...failed(`gh: ${message}`), stdout: JSON.stringify({ data, errors }) } : ok({ data });
}

function linksOnGitHub(github: FakeGitHub, issue: FakeIssue) {
	const links = blockersOf(github, issue);
	const nodes = links.map((link) => ({
		createdAt: link.at ?? issue.created_at,
		blockingIssue: { number: link.issue, repository: { nameWithOwner: link.repository ?? github.repository } },
	}));
	return { blockedBy: blockedByOnGitHub(github, issue, links, 50).connection, timelineItems: { nodes } };
}

const stateOfThePull = (pull: FakePullRequest) => (pull.mergedHead ? "MERGED" : pull.state.toUpperCase());
const pullOnGitHub = (github: FakeGitHub) => (pull: FakePullRequest) => ({
	number: pull.number,
	state: stateOfThePull(pull),
	isCrossRepository: false,
	repository: { nameWithOwner: github.repository },
	mergeCommit: pull.mergedHead ? { oid: pull.mergeCommit ?? pull.mergedHead } : null,
});

function changeOnGitHub(github: FakeGitHub, issue: FakeIssue) {
	const { closingCommit } = issue;
	const repository = { nameWithOwner: github.repository };
	const closer = closingCommit ? { __typename: "Commit", oid: closingCommit, repository } : null;
	const linked = github.pullRequests.filter(
		({ body }) => LINE_THAT_NAMES_AN_ISSUE_TO_CLOSE.exec(body)?.[1] === String(issue.number),
	);
	return {
		...stateOnGitHub(github.repository, issue),
		timelineItems: { nodes: issue.state === "closed" ? [{ closer }] : [] },
		closedByPullRequestsReferences: { nodes: linked.map(pullOnGitHub(github)) },
	};
}

function comparison({ path, method, github }: Api, bare: string): Answer | undefined {
	const compared = new RegExp(`^repos/${github.repository}/compare/(.+)\\.\\.\\.([0-9a-f]{40})\\?per_page=1$`);
	const [, base, head] = compared.exec(path) ?? [];
	if (method !== "GET" || !base || !head) {
		return undefined;
	}
	const result = spawnSync("git", ["rev-list", "--left-right", "--count", `${decodeURIComponent(base)}...${head}`], {
		cwd: bare,
		env: withoutLocalGitVariables(),
		encoding: "utf8",
	});
	if (result.status !== 0) {
		return ok({ status: "diverged", behind_by: 1 });
	}
	const [behind = 0, ahead = 0] = result.stdout.trim().split(/\s+/).map(Number);
	let status = behind === 0 ? "identical" : "behind";
	if (ahead > 0) {
		status = behind === 0 ? "ahead" : "diverged";
	}
	return ok({ status, behind_by: behind, ahead_by: ahead });
}

export function linkReadOf(call: Pick<Call, "argv" | "stdin">): "links" | "change" | undefined {
	const query = fieldOf(call.argv, "query", call.stdin) ?? "";
	if (query.includes("[BLOCKED_BY_ADDED_EVENT]")) {
		return "links";
	}
	return query.includes("[CLOSED_EVENT]") ? "change" : undefined;
}

export function linksApi(api: Api, bare: string): Answer | undefined {
	const { call, github } = api;
	const reads = linkReadOf(call);
	if (!reads) {
		return comparison(api, bare);
	}
	const number = Number(fieldOf(call.argv, "number", call.stdin));
	const issue = github.issues.get(number);
	const defaultBranchRef = { name: "main" };
	if (!issue) {
		const message = `Could not resolve to an Issue with the number of ${number}.`;
		const errors = [{ type: "NOT_FOUND", path: ["repository", "issue"], message }];
		const answer = JSON.stringify({ data: { repository: { defaultBranchRef, issue: null } }, errors });
		return { ...failed(`gh: ${message}`), stdout: answer };
	}
	if (reads === "links") {
		return withTheErrorsOfHiddenLinks({ repository: { issue: linksOnGitHub(github, issue) } });
	}
	const pulls = github.pullRequests.filter((pull) => pull.head === `run/${number}`).map(pullOnGitHub(github));
	return ok({
		data: { repository: { defaultBranchRef, issue: changeOnGitHub(github, issue), pullRequests: { nodes: pulls } } },
	});
}
