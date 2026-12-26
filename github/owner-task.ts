import { isDeepStrictEqual } from "node:util";
import { FULL_COMMIT } from "../host/build.ts";
import { type Exec, succeeded } from "../host/exec.ts";
import { type Fields, fieldsOf, listOf, parseJson, textIn } from "./api-json.ts";
import { type CommentOnGitHub, permissionsLookedUpOnce } from "./comments.ts";
import {
	branchName,
	isKnowledgeMaintenance,
	NEEDS_OWNER_LABEL,
	PLACE_PREFIX,
	REVIEW_LABEL,
	ROLE_PREFIX,
	readLabels,
	STOP_LABEL,
	sameName,
} from "./names.ts";
import { APPROVED, CHANGES_REQUESTED, type Review } from "./reviews.ts";
import { mayWrite } from "./triggers.ts";

const ACTOR = "__typename login ... on User { databaseId }";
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
const refused = () =>
	new Error("Cannot verify the task, its edits and assignment by its pinned owner; triage reports by hand");
const part = (row: Fields, key: string) => fieldsOf(row[key], WHAT);
const text = (row: Fields, key: string) => textIn(row, key, WHAT);
const nodes = (page: Fields) => listOf(page.nodes, WHAT).map((value) => fieldsOf(value, WHAT));
const original = (row: Fields) => row.lastEditedAt === null && row.editor === null;
const owner = (actor: Fields, id: number) => actor.__typename === "User" && actor.databaseId === id;

function app(actor: Fields, login: string | undefined) {
	return (
		actor.__typename === "Bot" &&
		login !== undefined &&
		sameName(`${text(actor, "login").replace(/\[bot\]$/, "")}[bot]`, login)
	);
}

function time(row: Fields, key: string) {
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

type Source = { readonly gh: Exec; readonly repository: string; readonly markAuthor: string };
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
			item.baseRefName !== text(part(repo, "defaultBranchRef"), "name")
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

function completeRead(source: Source, target: Target) {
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

function completePage(page: Fields) {
	const items = nodes(page);
	if (part(page, "pageInfo").hasNextPage !== false || page.totalCount !== items.length || items.length > 100) {
		throw refused();
	}
	return items;
}

function verifyBody(task: Fields, pin: number) {
	const edits = completePage(part(task, "userContentEdits"));
	if (original(task) && !edits.length) {
		return;
	}
	if (edits.length < 2 || !owner(part(task, "editor"), pin)) {
		throw refused();
	}
	const ids = new Set<string>();
	const latest = time(task, "lastEditedAt");
	let previous = latest;
	for (const edit of edits) {
		const id = text(edit, "id");
		const at = time(edit, "editedAt");
		if (!id || ids.has(id) || edit.deletedAt !== null || !owner(part(edit, "editor"), pin)) {
			throw refused();
		}
		if (at > previous || (!ids.size && at !== latest)) {
			throw refused();
		}
		ids.add(id);
		previous = at;
	}
	if (previous !== time(task, "createdAt")) {
		throw refused();
	}
}

function verifyTitle(events: readonly Fields[], title: string, pin: number) {
	let current = title;
	for (let index = events.length - 1; index >= 0; index--) {
		const event = events[index];
		if (event?.__typename === "RenamedTitleEvent") {
			if (!owner(part(event, "actor"), pin) || text(event, "currentTitle") !== current) {
				throw refused();
			}
			current = text(event, "previousTitle");
		}
	}
}

function verifyLink(item: Fields, repo: Fields, expected: number, pin: number) {
	const parent = part(item, "parent");
	const repository = part(parent, "repository");
	const links = part(item, "links");
	const events = nodes(links);
	const latest = events[0];
	if (
		parent.number !== expected ||
		parent.number === item.number ||
		repository.databaseId !== repo.databaseId ||
		!sameName(text(repository, "nameWithOwner"), text(repo, "nameWithOwner")) ||
		part(links, "pageInfo").hasNextPage !== false ||
		events.length !== 1 ||
		latest?.__typename !== "ParentIssueAddedEvent" ||
		!owner(part(latest, "actor"), pin) ||
		!text(parent, "id") ||
		text(part(latest, "parent"), "id") !== parent.id
	) {
		throw refused();
	}
}

const controlled = (name: string) =>
	name.startsWith(PLACE_PREFIX) ||
	name.startsWith(ROLE_PREFIX) ||
	[NEEDS_OWNER_LABEL, REVIEW_LABEL, STOP_LABEL].includes(name) ||
	isKnowledgeMaintenance([name]);

function assignedLabels(task: Fields, id: number, writer: string) {
	const names = completePage(part(task, "labels")).map((row) => text(row, "name"));
	const labels = names.filter((label) => controlled(label.toLowerCase()));
	const applied = new Set<string>();
	const events = completePage(part(task, "timelineItems"));
	verifyTitle(events, text(task, "title"), id);
	for (const event of events) {
		if (event.__typename === "RenamedTitleEvent") {
			continue;
		}
		if (event.__typename === "ReopenedEvent" && owner(part(event, "actor"), id)) {
			continue;
		}
		if (event.__typename !== "LabeledEvent" && event.__typename !== "UnlabeledEvent") {
			throw refused();
		}
		const name = text(part(event, "label"), "name").toLowerCase();
		if (!controlled(name)) {
			continue;
		}
		const actor = part(event, "actor");
		if (!owner(actor, id) && !(name === NEEDS_OWNER_LABEL && app(actor, writer))) {
			throw refused();
		}
		if (event.__typename === "LabeledEvent") {
			applied.add(name);
		} else {
			applied.delete(name);
		}
	}
	if (labels.length !== applied.size || labels.some((label) => !applied.has(label.toLowerCase()))) {
		throw refused();
	}
	return labels;
}

function commentsOf(rows: Map<number, Fields>, writer: string, pin?: number) {
	const comments: CommentOnGitHub[] = [];
	for (const [id, row] of rows) {
		const author = part(row, "author");
		const isBot = app(author, writer);
		if (isBot && !original(row)) {
			throw refused();
		}
		if (isBot || (pin && owner(author, pin) && original(row))) {
			comments.push({
				id,
				login: isBot ? writer : text(author, "login"),
				isBot,
				at: time(row, "createdAt"),
				body: text(row, "body"),
			});
		}
	}
	return comments;
}

export function ownerTask(source: Source, number: number, pin: number, parent?: number) {
	const { item, rows } = completeRead(source, { number, task: { pin, parent }, field: "comments" });
	verifyBody(item, pin);
	const author = text(part(item, "author"), "login");
	const labels = assignedLabels(item, pin, source.markAuthor);
	if (parent === undefined && !readLabels(labels).place) {
		throw refused();
	}
	if (!mayWrite(permissionsLookedUpOnce(source.gh, source.repository)(author))) {
		throw refused();
	}
	return {
		author,
		authorIsABot: false,
		open: item.state === "OPEN",
		issue: { number, labels, title: text(item, "title"), body: text(item, "body"), at: time(item, "createdAt") },
		comments: commentsOf(rows, source.markAuthor, pin),
	};
}

export function taskBuilderComments(source: Source, number: number) {
	const { rows } = completeRead(source, { number, field: "comments" });
	return commentsOf(rows, source.markAuthor);
}

export function builderComments(source: Source, issue: number, number: number) {
	const { rows } = completeRead(source, { number, issue, field: "comments" });
	return commentsOf(rows, source.markAuthor);
}

export function appReviews(source: Source, issue: number, number: number, reviewer: string | undefined) {
	const { rows } = completeRead(source, { number, issue, field: "reviews" });
	const reviews: Review[] = [];
	for (const [id, row] of rows) {
		if (!reviewer || !app(part(row, "author"), reviewer)) {
			continue;
		}
		const state = text(row, "state");
		const commit = text(part(row, "commit"), "oid");
		if (!original(row) || !FULL_COMMIT.test(commit) || (state !== APPROVED && state !== CHANGES_REQUESTED)) {
			throw new Error("Cannot confirm an original reviewer App verdict");
		}
		reviews.push({
			id,
			login: reviewer,
			isBot: true,
			state,
			commit,
			at: time(row, "submittedAt"),
			body: text(row, "body"),
		});
	}
	return reviews;
}
