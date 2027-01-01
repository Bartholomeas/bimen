import { type Fields, fieldsOf, listOf, numberIn, textIn } from "./api-json.ts";
import { type BlockingIssue, blockedByOf } from "./blocked-by.ts";
import { sameName } from "./names.ts";
import type { ListedIssue, Observation } from "./poll.ts";
import { INCOMPLETE_ISSUE_GRAPH, observeIssueGraph } from "./spec-graph.ts";

type WhatChanges = { readonly updatedAt: string; readonly comments: number; readonly labels: readonly string[] };

const WHAT = "the poll of the open issues and pull requests";

const changeMarkOf = ({ updatedAt, comments, labels }: WhatChanges) =>
	JSON.stringify([updatedAt, comments, [...labels].sort()]);

const fieldsAt = (fields: Fields, name: string) => fieldsOf(fields[name], `the field "${name}" of ${WHAT}`);
const UNREADABLE_LINKS: readonly BlockingIssue[] = [{ name: "unconfirmed prerequisites", state: "unreadable" }];

function parentLabelsOf(issue: Fields): readonly string[] | undefined {
	if (!issue.parent) {
		return undefined;
	}
	const labels = fieldsAt(issue, "parent").labels;
	if (!labels) {
		return undefined;
	}
	const nodes = listOf(fieldsOf(labels, WHAT).nodes ?? [], WHAT);
	return nodes.map((row) => textIn(fieldsOf(row, WHAT), "name", WHAT));
}

function observedLinks(issue: Fields, repository: string) {
	try {
		return blockedByOf(issue, repository);
	} catch {
		return UNREADABLE_LINKS;
	}
}

function listedIssueOf(value: unknown, repository: string, unknownScope: boolean, partial: boolean): ListedIssue {
	const node = fieldsOf(value, `an issue of ${WHAT}`);
	const number = numberIn(node, "number", WHAT);
	const { labels, graph } = observeIssueGraph(node, repository, number);
	const updatedAt = textIn(node, "updatedAt", WHAT);
	const comments = numberIn(fieldsAt(node, "comments"), "totalCount", WHAT);
	const change = changeMarkOf({ updatedAt, comments, labels });
	const parentLabels = parentLabelsOf(node);
	return {
		number,
		labels,
		change,
		updatedAt,
		comments,
		...(node.parent ? { hasParent: true } : {}),
		...(parentLabels ? { parentLabels } : {}),
		graph: unknownScope || partial ? { ...graph, incomplete: true } : graph,
		blockedBy: unknownScope ? UNREADABLE_LINKS : observedLinks(node, repository),
	};
}

export function recordIssues(page: Observation, repository: string, issues: Map<number, ListedIssue>) {
	if (!page.issues) {
		return;
	}
	const observedRepository = page.repository.nameWithOwner;
	const unknownScope =
		page.partial ||
		incomplete(page.issues) === true ||
		typeof observedRepository !== "string" ||
		!sameName(observedRepository, repository);
	for (const [i, row] of listOf(page.issues.nodes ?? [], WHAT).entries()) {
		const partial = page.issueGraphErrors?.has(i) === true;
		if (row === null && partial) {
			continue;
		}
		const issue = listedIssueOf(row, repository, unknownScope, partial);
		issues.set(
			issue.number,
			issues.has(issue.number) ? { ...issue, graph: INCOMPLETE_ISSUE_GRAPH, blockedBy: UNREADABLE_LINKS } : issue,
		);
	}
}

export function incomplete(connection: Fields | undefined) {
	return (
		connection &&
		(!Array.isArray(connection.nodes) || typeof fieldsAt(connection, "pageInfo").hasNextPage !== "boolean")
	);
}

const GRAPH_FIELDS = {
	parent: true,
	subIssuesSummary: true,
	subIssues: true,
	blockedBy: true,
	issueDependenciesSummary: true,
	labels: true,
};

export function graphErrorRows(errors: readonly unknown[], repository: Fields) {
	const issues = repository.issues;
	const nodes = issues && typeof issues === "object" && "nodes" in issues ? issues.nodes : undefined;
	if (!Array.isArray(nodes)) {
		return undefined;
	}
	const rows = new Set<number>();
	for (const error of errors) {
		const path = error && typeof error === "object" && "path" in error ? error.path : undefined;
		if (!Array.isArray(path)) {
			return undefined;
		}
		const [root, issues, connection, index, field] = path;
		if (
			root !== "repository" ||
			issues !== "issues" ||
			connection !== "nodes" ||
			typeof index !== "number" ||
			!Number.isSafeInteger(index) ||
			index < 0 ||
			index >= nodes.length ||
			typeof field !== "string" ||
			!Object.hasOwn(GRAPH_FIELDS, field)
		) {
			return undefined;
		}
		rows.add(index);
	}
	return rows;
}
