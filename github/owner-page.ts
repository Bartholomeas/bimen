import { isDeepStrictEqual } from "node:util";
import { type Exec, succeeded } from "../host/exec.ts";
import { type Fields, fieldsOf, listOf, parseJson, textIn } from "./api-json.ts";
import { branchName, sameName } from "./names.ts";
import { hasExpectedBase } from "./pull-requests.ts";

export const ACTOR = "__typename login ... on User { databaseId }";
const TEXT = `fullDatabaseId body lastEditedAt editor { __typename } author { ${ACTOR} }`;
const TASK = `title body state createdAt lastEditedAt editor { ${ACTOR} } author { ${ACTOR} }
      userContentEdits(first: 100) {
        totalCount pageInfo { hasNextPage }
        nodes { id editedAt deletedAt editor { ${ACTOR} } }
      }
      labels(first: 100) { totalCount nodes { name } pageInfo { hasNextPage } }
      timelineItems(first: 100, itemTypes: [LABELED_EVENT UNLABELED_EVENT REOPENED_EVENT RENAMED_TITLE_EVENT
        TRANSFERRED_EVENT CONVERTED_NOTE_TO_ISSUE_EVENT CONVERTED_FROM_DRAFT_EVENT]) {
        totalCount pageInfo { hasNextPage }
        nodes {
          __typename
          ... on LabeledEvent { actor { ${ACTOR} } label { name } }
          ... on UnlabeledEvent { actor { ${ACTOR} } label { name } }
          ... on ReopenedEvent { actor { ${ACTOR} } }
          ... on RenamedTitleEvent { actor { ${ACTOR} } previousTitle currentTitle }
        }
      }`;
const LINK = `parent { id number repository { databaseId nameWithOwner } }
      links: timelineItems(last: 1, itemTypes: [PARENT_ISSUE_ADDED_EVENT PARENT_ISSUE_REMOVED_EVENT]) {
        pageInfo { hasNextPage }
        nodes {
          __typename
          ... on ParentIssueAddedEvent { actor { ${ACTOR} } parent { id } }
        }
      }`;
const PULL = `author { ${ACTOR} } headRefName headRepository { nameWithOwner databaseId } baseRefName`;
const WHAT = "the pinned task";
export const refused = () =>
	new Error("Cannot verify the task, its edits and assignment by its pinned owner; triage reports by hand");
export const part = (row: Fields, key: string) => fieldsOf(row[key], WHAT);
export const text = (row: Fields, key: string) => textIn(row, key, WHAT);
export const nodes = (page: Fields) => listOf(page.nodes, WHAT).map((value) => fieldsOf(value, WHAT));
export const original = (row: Fields) => row.lastEditedAt === null && row.editor === null;
export const owner = (actor: Fields, id: number) => actor.__typename === "User" && actor.databaseId === id;

export function app(actor: Fields, login: string | undefined) {
	return (
		actor.__typename === "Bot" &&
		login !== undefined &&
		sameName(`${text(actor, "login").replace(/\[bot\]$/, "")}[bot]`, login)
	);
}

export function time(row: Fields, key: string) {
	const at = Date.parse(text(row, key));
	if (!Number.isSafeInteger(at)) {
		throw refused();
	}
	return at;
}

function databaseId(row: Fields) {
	const value = row.fullDatabaseId;
	const id = Number(value);
	if (!Number.isSafeInteger(id) || id <= 0 || (value !== id && value !== String(id))) {
		throw refused();
	}
	return id;
}

export type Source = {
	readonly gh: Exec;
	readonly repository: string;
	readonly markAuthor: string;
	readonly targetBranch?: string | undefined;
};
type Target =
	| {
			readonly number: number;
			readonly field: "comments";
			readonly task?: { readonly pin: number; readonly parent: number | undefined };
	  }
	| { readonly number: number; readonly issue: number; readonly field: "comments" | "reviews" };

function queryOf(subject: string, target: Target) {
	const { field } = target;
	let details = "";
	if ("issue" in target) {
		details = PULL;
	} else if (target.task) {
		details = target.task.parent === undefined ? TASK : `${TASK} ${LINK}`;
	}
	const fields = field === "comments" ? "createdAt" : "state submittedAt commit { oid }";
	return `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    nameWithOwner databaseId defaultBranchRef { name }
    ${subject}(number: $number) {
      number ${details}
      ${field}(first: 100, after: $after) {
        totalCount pageInfo { hasNextPage endCursor }
        nodes { ${TEXT} ${fields} }
      }
    }
  }
}`;
}

function readPage(source: Source, target: Target, cursor?: string) {
	const { gh, repository, markAuthor } = source;
	const { number, field } = target;
	const [login, name] = repository.split("/");
	const subject = "issue" in target ? "pullRequest" : "issue";
	const argv = [
		"api",
		"graphql",
		"-f",
		`query=${queryOf(subject, target)}`,
		"-f",
		`owner=${login}`,
		"-f",
		`name=${name}`,
		"-F",
		`number=${number}`,
		...(cursor ? ["-f", `after=${cursor}`] : []),
	];
	const answer = fieldsOf(parseJson(succeeded(gh({ argv }), WHAT), WHAT), WHAT);
	const repo = part(part(answer, "data"), "repository");
	const { [field]: connection, ...item } = part(repo, subject);
	if (answer.errors !== undefined || !sameName(text(repo, "nameWithOwner"), repository) || item.number !== number) {
		throw refused();
	}
	if (typeof repo.databaseId !== "number" || !Number.isSafeInteger(repo.databaseId) || repo.databaseId <= 0) {
		throw refused();
	}
	if ("issue" in target) {
		const { issue } = target;
		const head = part(item, "headRepository");
		if (
			!app(part(item, "author"), markAuthor) ||
			item.headRefName !== branchName(issue) ||
			!sameName(text(head, "nameWithOwner"), repository) ||
			head.databaseId !== repo.databaseId ||
			!hasExpectedBase(text(item, "baseRefName"), text(part(repo, "defaultBranchRef"), "name"), source.targetBranch)
		) {
			throw new Error(`Cannot verify the builder pull request #${number} for #${issue}`);
		}
	} else if (target.task) {
		const { parent, pin } = target.task;
		if (parent !== undefined) {
			verifyLink(item, repo, parent, pin);
		}
		if (!owner(part(item, "author"), pin) || (item.state !== "OPEN" && item.state !== "CLOSED")) {
			throw refused();
		}
	}
	return { item, connection: fieldsOf(connection, WHAT), repositoryId: repo.databaseId };
}

export function completeRead(source: Source, target: Target) {
	const first = readPage(source, target);
	const total = first.connection.totalCount;
	const rows = new Map<number, Fields>();
	let page = first;
	for (;;) {
		const { connection } = page;
		if (
			page.repositoryId !== first.repositoryId ||
			!isDeepStrictEqual(page.item, first.item) ||
			connection.totalCount !== total
		) {
			throw refused();
		}
		const records = nodes(connection);
		for (const row of records) {
			const id = databaseId(row);
			if (rows.has(id)) {
				throw refused();
			}
			rows.set(id, row);
		}
		const info = part(connection, "pageInfo");
		if (info.hasNextPage === false && total === rows.size) {
			return { item: first.item, rows };
		}
		if (
			info.hasNextPage !== true ||
			!records.length ||
			typeof total !== "number" ||
			rows.size >= total ||
			!info.endCursor
		) {
			throw refused();
		}
		page = readPage(source, target, text(info, "endCursor"));
	}
}

export function verifyOwnerLink(links: Fields, parent: Fields, pin: number) {
	const events = nodes(links);
	const latest = events[0];
	const id = text(parent, "id");
	if (
		part(links, "pageInfo").hasNextPage !== false ||
		events.length !== 1 ||
		latest?.__typename !== "ParentIssueAddedEvent" ||
		!owner(part(latest, "actor"), pin) ||
		!id ||
		text(part(latest, "parent"), "id") !== id
	) {
		throw refused();
	}
}

function verifyLink(item: Fields, repo: Fields, expected: number, pin: number) {
	const parent = part(item, "parent");
	const repository = part(parent, "repository");
	if (
		parent.number !== expected ||
		parent.number === item.number ||
		repository.databaseId !== repo.databaseId ||
		!sameName(text(repository, "nameWithOwner"), text(repo, "nameWithOwner"))
	) {
		throw refused();
	}
	verifyOwnerLink(part(item, "links"), parent, pin);
}
