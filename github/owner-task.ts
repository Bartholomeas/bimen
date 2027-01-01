import { FULL_COMMIT } from "../host/build.ts";
import { succeeded } from "../host/exec.ts";
import { type Fields, fieldsOf, parseJson } from "./api-json.ts";
import { type CommentOnGitHub, permissionsLookedUpOnce } from "./comments.ts";
import {
	assignmentOf,
	builderSelection,
	EFFORT_PREFIX,
	ENGINE_PREFIX,
	isKnowledgeMaintenance,
	NEEDS_OWNER_LABEL,
	PLACE_PREFIX,
	REVIEW_LABEL,
	ROLE_PREFIX,
	STOP_LABEL,
	sameName,
} from "./names.ts";
import {
	ACTOR,
	app,
	completeRead,
	nodes,
	original,
	owner,
	part,
	refused,
	type Source,
	text,
	time,
	verifyOwnerLink,
} from "./owner-page.ts";
import { APPROVED, CHANGES_REQUESTED, type Review } from "./reviews.ts";
import { mayWrite } from "./triggers.ts";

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

const controlled = (name: string) =>
	name.startsWith(PLACE_PREFIX) ||
	name.startsWith(ROLE_PREFIX) ||
	name.startsWith(EFFORT_PREFIX) ||
	name.startsWith(ENGINE_PREFIX) ||
	[NEEDS_OWNER_LABEL, REVIEW_LABEL, STOP_LABEL].includes(name) ||
	isKnowledgeMaintenance([name]);

function assignedLabels(task: Fields, events: readonly Fields[], id: number, writer: string, controls = controlled) {
	const names = completePage(part(task, "labels")).map((row) => text(row, "name"));
	const labels = names.filter((label) => controls(label.toLowerCase()));
	const applied = new Set<string>();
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
		if (!controls(name)) {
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

const PARENT_MODEL = `query ParentModel($owner: String!, $name: String!, $number: Int!, $pinned: Boolean!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    issue(number: $number) {
      number
      link: timelineItems(last: 1, itemTypes: [PARENT_ISSUE_ADDED_EVENT PARENT_ISSUE_REMOVED_EVENT]) @include(if: $pinned) {
        pageInfo { hasNextPage }
        nodes { __typename ... on ParentIssueAddedEvent { actor { ${ACTOR} } parent { id } } }
      }
      parent {
        id repository { nameWithOwner }
        labels(first: 100) { totalCount nodes { name } pageInfo { hasNextPage } }
        timelineItems(first: 100, itemTypes: [LABELED_EVENT UNLABELED_EVENT]) @include(if: $pinned) {
          totalCount pageInfo { hasNextPage }
          nodes {
            __typename
            ... on LabeledEvent { actor { ${ACTOR} } label { name } }
            ... on UnlabeledEvent { actor { ${ACTOR} } label { name } }
          }
        }
      }
    }
  }
}`;

type SelectionSource = Source & { readonly taskOwnerId?: number | undefined };
type SelectionIssue = { readonly number: number; readonly labels: readonly string[] };

function parentLabels(source: SelectionSource, number: number, controls: (name: string) => boolean) {
	const { gh, repository, taskOwnerId: pin } = source;
	const [login, name] = repository.split("/");
	const argv = [
		"api",
		"graphql",
		"-f",
		`query=${PARENT_MODEL}`,
		"-f",
		`owner=${login}`,
		"-f",
		`name=${name}`,
		"-F",
		`number=${number}`,
		"-F",
		`pinned=${pin !== undefined}`,
	];
	const what = "the parent issue selection";
	const answer = fieldsOf(parseJson(succeeded(gh({ argv }), what), what), what);
	const repo = part(part(answer, "data"), "repository");
	const issue = part(repo, "issue");
	if (answer.errors !== undefined || !sameName(text(repo, "nameWithOwner"), repository) || issue.number !== number) {
		throw refused();
	}
	if (issue.parent === null) {
		return [];
	}
	const parent = part(issue, "parent");
	if (!sameName(text(part(parent, "repository"), "nameWithOwner"), repository)) {
		return [];
	}
	if (!pin) {
		return completePage(part(parent, "labels"))
			.map((row) => text(row, "name"))
			.filter((label) => controls(label.toLowerCase()));
	}
	const events = completePage(part(parent, "timelineItems"));
	const labels = assignedLabels(parent, events, pin, source.markAuthor, controls);
	if (labels.length) {
		verifyOwnerLink(part(issue, "link"), parent, pin);
	}
	return labels;
}

export function builderRequest(
	source: SelectionSource,
	issue: SelectionIssue,
	parent: boolean | SelectionIssue["labels"],
) {
	const child = builderSelection(issue.labels);
	if (parent === false || typeof child === "string" || (child.engine !== undefined && child.effort !== undefined)) {
		return child;
	}
	const missing = (name: string) =>
		(child.engine === undefined && name.startsWith(ENGINE_PREFIX)) ||
		(child.effort === undefined && name.startsWith(EFFORT_PREFIX));
	const inherited =
		parent === true
			? parentLabels(source, issue.number, missing)
			: parent.filter((name) => missing(name.toLowerCase()));
	return inherited.length ? builderSelection([...issue.labels, ...inherited]) : child;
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
	const title = text(item, "title");
	const events = completePage(part(item, "timelineItems"));
	verifyTitle(events, title, pin);
	const labels = assignedLabels(item, events, pin, source.markAuthor);
	if (
		(parent === undefined && !assignmentOf(labels).place) ||
		!mayWrite(permissionsLookedUpOnce(source.gh, source.repository)(author))
	) {
		throw refused();
	}
	return {
		author,
		authorIsABot: false,
		open: item.state === "OPEN",
		issue: { number, labels, title, body: text(item, "body"), at: time(item, "createdAt") },
		comments: commentsOf(rows, source.markAuthor, pin),
		commentsInTheList: rows.size,
	};
}

export function ownerComments(source: Source, number: number, pin: number) {
	const { rows } = completeRead(source, { number, field: "comments" });
	return commentsOf(rows, source.markAuthor, pin);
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
