import { type Exec, succeeded } from "../host/exec.ts";
import { type Fields, fieldsOf, listOf, numberIn, parseJson, textIn } from "./api-json.ts";
import { STATE_OF_AN_ISSUE } from "./blocked-by.ts";
import { sameName } from "./names.ts";

export type IssueGraph = {
	readonly parent?: number;
	readonly total: number;
	readonly closed: number;
	readonly blockers: readonly number[];
	readonly externalBlocker: boolean;
	readonly incomplete: boolean;
};

export const INCOMPLETE_ISSUE_GRAPH: IssueGraph = {
	total: 0,
	closed: 0,
	blockers: [],
	externalBlocker: false,
	incomplete: true,
};

export const ISSUE_LABELS_IN_THE_POLL = 100;
const MOST_BLOCKERS = 100;
export const ISSUE_GRAPH_FIELDS = `
  parent { id number repository { nameWithOwner } }
  subIssuesSummary { total completed }
  subIssues(first: 1) { totalCount }
  issueDependenciesSummary { blockedBy totalBlockedBy }
  blockedBy(first: ${MOST_BLOCKERS}) {
    totalCount pageInfo { hasNextPage } nodes { ${STATE_OF_AN_ISSUE} }
  }
  labels(first: ${ISSUE_LABELS_IN_THE_POLL}) { totalCount pageInfo { hasNextPage } nodes { name } }`;

const ISSUE_GRAPH_QUERY = `query IssueGraph($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issue(number: $number) { number state ${ISSUE_GRAPH_FIELDS} }
  }
}`;
const WHAT = "the issue graph";
const fieldsAt = (fields: Fields, key: string) => fieldsOf(fields[key], WHAT);

function checkedInteger(fields: Fields, name: string, least: number): number {
	const value = numberIn(fields, name, WHAT);
	if (!Number.isSafeInteger(value) || value < least) {
		throw new Error(`Invalid ${name} in ${WHAT}`);
	}
	return value;
}

const countIn = (fields: Fields, key: string) => checkedInteger(fields, key, 0);
const numberOf = (fields: Fields) => checkedInteger(fields, "number", 1);

function repositoryOf(fields: Fields) {
	const name = textIn(fieldsAt(fields, "repository"), "nameWithOwner", WHAT);
	if (!/^[\w.-]+\/[\w.-]+$/.test(name)) {
		throw new Error(`Invalid repository in ${WHAT}`);
	}
	return name;
}

function complete(connection: Fields, nodes: readonly unknown[], limit: number) {
	return (
		nodes.length <= limit &&
		countIn(connection, "totalCount") === nodes.length &&
		fieldsAt(connection, "pageInfo").hasNextPage === false
	);
}

function labelsOf(issue: Fields): { readonly names: readonly string[]; readonly complete: boolean } {
	try {
		const connection = fieldsAt(issue, "labels");
		const nodes = listOf(connection.nodes, WHAT);
		const names = nodes.map((node) => textIn(fieldsOf(node, WHAT), "name", WHAT));
		const distinct = new Set(names.map((name) => name.toLowerCase()));
		return {
			names,
			complete:
				!distinct.has("") && distinct.size === names.length && complete(connection, nodes, ISSUE_LABELS_IN_THE_POLL),
		};
	} catch {
		return { names: [], complete: false };
	}
}

function parentOf(issue: Fields, repository: string, number: number) {
	if (issue.parent === null) {
		return {};
	}
	const fields = fieldsAt(issue, "parent");
	const parent = numberOf(fields);
	if (!sameName(repositoryOf(fields), repository)) {
		return {};
	}
	if (parent === number) {
		throw new Error(`Issue #${number} is its own parent`);
	}
	return { parent };
}

function subIssuesOf(issue: Fields) {
	const summary = fieldsAt(issue, "subIssuesSummary");
	const total = countIn(summary, "total");
	const closed = countIn(summary, "completed");
	if (closed > total || total !== countIn(fieldsAt(issue, "subIssues"), "totalCount")) {
		throw new Error(`Unconfirmed sub-issue counts in ${WHAT}`);
	}
	return { total, closed };
}

function blockersOf(issue: Fields, repository: string, number: number) {
	const summary = fieldsAt(issue, "issueDependenciesSummary");
	const connection = fieldsAt(issue, "blockedBy");
	const nodes = listOf(connection.nodes, WHAT);
	if (!complete(connection, nodes, MOST_BLOCKERS) || nodes.length !== countIn(summary, "totalBlockedBy")) {
		throw new Error(`Incomplete blockers in ${WHAT}`);
	}
	const seen = new Set<string>();
	const blockers: number[] = [];
	let externalBlocker = false;
	let open = 0;
	for (const node of nodes) {
		const fields = fieldsOf(node, WHAT);
		const blocker = numberOf(fields);
		const blockerRepository = repositoryOf(fields);
		const local = sameName(blockerRepository, repository);
		const key = `${blockerRepository.toLowerCase()}#${blocker}`;
		if ((local && blocker === number) || seen.has(key) || (fields.state !== "OPEN" && fields.state !== "CLOSED")) {
			throw new Error(`Unconfirmed blocker in ${WHAT}`);
		}
		seen.add(key);
		if (fields.state === "CLOSED" && fields.stateReason !== "COMPLETED") {
			throw new Error("Prerequisite not completed");
		}
		if (fields.state === "OPEN") {
			open += 1;
			if (local) {
				blockers.push(blocker);
			} else {
				externalBlocker = true;
			}
		}
	}
	if (open !== countIn(summary, "blockedBy")) {
		throw new Error(`Unconfirmed open blocker count in ${WHAT}`);
	}
	return { blockers, externalBlocker };
}

function issueGraphOf(issue: Fields, repository: string, number: number, labelsComplete: boolean): IssueGraph {
	let structure: Pick<IssueGraph, "parent" | "total" | "closed">;
	try {
		structure = { ...parentOf(issue, repository, number), ...subIssuesOf(issue) };
	} catch {
		return INCOMPLETE_ISSUE_GRAPH;
	}
	try {
		return { ...structure, ...blockersOf(issue, repository, number), incomplete: !labelsComplete };
	} catch {
		return { ...INCOMPLETE_ISSUE_GRAPH, ...structure };
	}
}

export function observeIssueGraph(issue: Fields, repository: string, number: number) {
	const labels = labelsOf(issue);
	return { labels: labels.names, graph: issueGraphOf(issue, repository, number, labels.complete) };
}

export function readIssueGraph(gh: Exec, repository: string, number: number): IssueGraph {
	const [owner = "", name = ""] = repository.split("/");
	const argv = [
		"api",
		"graphql",
		"-f",
		`query=${ISSUE_GRAPH_QUERY}`,
		"-f",
		`owner=${owner}`,
		"-f",
		`name=${name}`,
		"-F",
		`number=${number}`,
	];
	try {
		const response = fieldsOf(parseJson(succeeded(gh({ argv }), WHAT), WHAT), WHAT);
		if (response.errors !== undefined && !(Array.isArray(response.errors) && response.errors.length === 0)) {
			return INCOMPLETE_ISSUE_GRAPH;
		}
		const scope = fieldsAt(fieldsAt(response, "data"), "repository");
		const issue = fieldsAt(scope, "issue");
		if (
			!sameName(textIn(scope, "nameWithOwner", WHAT), repository) ||
			numberOf(issue) !== number ||
			issue.state !== "OPEN"
		) {
			return INCOMPLETE_ISSUE_GRAPH;
		}
		return observeIssueGraph(issue, repository, number).graph;
	} catch {
		return INCOMPLETE_ISSUE_GRAPH;
	}
}
