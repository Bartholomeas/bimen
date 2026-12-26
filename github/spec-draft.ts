import { createHash } from "node:crypto";
import { messageOf } from "../host/error-facts.ts";
import { type Exec, firstLineOf } from "../host/exec.ts";
import {
	type Fields,
	fieldsOf,
	isAnApp,
	labelNamesOf,
	loginOf,
	numberIn,
	readObject,
	readPages,
	textIn,
} from "./api-json.ts";
import { branchName, sameName } from "./names.ts";
import { checkDefaultBase, readBranchTip } from "./pull-requests.ts";

type Spec = { readonly number: number; readonly title: string };
type Scope = readonly Spec[];
const SCOPE = Symbol("spec draft scope");

export type SpecDraft = {
	readonly number: number;
	readonly head: string;
	readonly recordedHead: string;
	readonly tickets: readonly number[];
	readonly base: string;
	readonly merged: boolean;
	readonly editable: boolean;
	readonly labels: readonly string[];
	readonly [SCOPE]?: Scope;
};
type Integration = {
	readonly recordedHead: string;
	readonly tickets: readonly number[];
	readonly scope: Scope | undefined;
};
type ManagedBody = Integration & { readonly before: string; readonly after: string };
type VerifiedPull = {
	readonly draft: SpecDraft;
	readonly body: ManagedBody;
};

const PULL = "the spec pull request";
const MARKER = "<!-- limen-spec-draft:";
const END_MARKER = "<!-- /limen-spec-draft -->";
const MACHINE_START =
	/^<!-- limen-spec-draft:([1-9]\d*) head:([a-f0-9]{40}) tickets:([1-9]\d*(?:,[1-9]\d*)*)(?: scope:([a-f0-9]{64}))? -->\r?$/m;
const SCOPE_ROW = /^- \[[ x]\] #([1-9]\d*) — <code>(.*)<\/code>$/gm;
const COMMIT = /^(?!0{40}$)[a-f0-9]{40}$/;
const issueNumber = (number: number) => Number.isSafeInteger(number) && number > 0;

function orderedTickets<T>(items: readonly T[], numberOf: (item: T) => number, parent: number) {
	let previous = 0;
	return items.every((item) => {
		const number = numberOf(item);
		if (!issueNumber(number) || number === parent || number <= previous) {
			return false;
		}
		previous = number;
		return true;
	});
}

const singleLine = (title: string) => title.replace(/[\s\p{Cc}\p{Cf}\p{Cs}]+/gu, " ").trim();

const escapeTitle = (title: string) => title.replace(/[\p{P}\p{S}]/gu, (char) => `&#${char.codePointAt(0)};`);

const decodeTitle = (title: string) =>
	title.replace(/&#(\d{1,7});/g, (entity, value: string) => {
		const point = Number(value);
		return point <= 0x10ffff ? String.fromCodePoint(point) : entity;
	});

function normalizeScope(scope: Scope): Scope {
	return scope.map(({ number, title }) => ({ number, title: singleLine(title) })).sort((a, b) => a.number - b.number);
}

const sameScope = (left: Scope | undefined, right: Scope | undefined) =>
	left === right ||
	(left !== undefined &&
		right !== undefined &&
		left.length === right.length &&
		left.every(({ number, title }, index) => number === right[index]?.number && title === right[index]?.title));

export function matchesSpecScope(draft: SpecDraft, scope: Scope): boolean {
	return draft[SCOPE] !== undefined && sameScope(draft[SCOPE], normalizeScope(scope));
}

function machineBlock(parent: number, { recordedHead, tickets, scope }: Integration) {
	const markerScope = scope
		? ` scope:${createHash("sha256").update(JSON.stringify({ recordedHead, tickets, scope })).digest("hex")}`
		: "";
	const lines = [
		`${MARKER}${parent} head:${recordedHead} tickets:${tickets.join(",")}${markerScope} -->`,
		`Owner, merge this pull request only when all tickets in spec #${parent} are complete.`,
		"",
	];
	if (!scope) {
		lines.push(...tickets.map((ticket) => `Closes #${ticket}`));
	} else {
		const historical = new Set(tickets);
		const integrated = scope.filter(({ number }) => historical.has(number));
		lines.push(`Progress: ${integrated.length}/${scope.length} integrated`, "");
		for (const { number, title } of scope) {
			lines.push(`- [${historical.has(number) ? "x" : " "}] #${number} — <code>${escapeTitle(title)}</code>`);
		}
		if (integrated.length > 0) {
			lines.push("", ...integrated.map(({ number }) => `Closes #${number}`));
		}
	}
	lines.push(END_MARKER);
	return lines.join("\n");
}

function readScope(block: string, parent: number): Scope | undefined {
	const items = Array.from(block.matchAll(SCOPE_ROW), ([, rawNumber, rawTitle]) => ({
		number: Number(rawNumber),
		title: singleLine(decodeTitle(rawTitle ?? "")),
	}));
	return orderedTickets(items, (item) => item.number, parent) ? items : undefined;
}

function managedBody(body: string, parent: number): ManagedBody | undefined {
	const match = MACHINE_START.exec(body);
	const [start, number, recordedHead, integrated, digest] = match ?? [];
	if (
		!match ||
		!start ||
		(match.index > 0 && body[match.index - 1] !== "\n") ||
		Number(number) !== parent ||
		!recordedHead ||
		!COMMIT.test(recordedHead) ||
		!integrated
	) {
		return undefined;
	}
	const end = body.indexOf(`\n${END_MARKER}`, match.index + start.length);
	if (end === -1) {
		return undefined;
	}
	const blockEnd = end + END_MARKER.length + 1;
	const before = body.slice(0, match.index);
	const after = body.slice(blockEnd);
	if (after && !after.startsWith("\n") && !after.startsWith("\r\n")) {
		return undefined;
	}
	if (before.includes(MARKER) || after.includes(MARKER) || before.includes(END_MARKER) || after.includes(END_MARKER)) {
		return undefined;
	}
	const tickets = integrated.split(",").map(Number);
	if (!orderedTickets(tickets, (ticket) => ticket, parent)) {
		return undefined;
	}
	const block = body.slice(match.index, blockEnd).replaceAll("\r\n", "\n");
	const scope = digest === undefined ? undefined : readScope(block, parent);
	const integration = { recordedHead, tickets, scope };
	if ((digest !== undefined && !scope) || block !== machineBlock(parent, integration)) {
		return undefined;
	}
	return { ...integration, before, after };
}

function repositoryOf(ref: Fields): Fields | undefined {
	return ref.repo === null ? undefined : fieldsOf(ref.repo, `the repository of ${PULL}`);
}

function isSpecBranch(pull: Fields, repository: string, branch: string) {
	const head = fieldsOf(pull.head, `the head of ${PULL}`);
	const source = repositoryOf(head);
	return source !== undefined && head.ref === branch && sameName(textIn(source, "full_name", PULL), repository);
}

function readVerifiedPull(gh: Exec, repository: string, writer: string, parent: number, number: number): VerifiedPull {
	const pull = readObject(gh, `repos/${repository}/pulls/${number}`, `pull request #${number}`);
	const base = fieldsOf(pull.base, `the base of ${PULL}`);
	const target = repositoryOf(base);
	const head = textIn(fieldsOf(pull.head, `the head of ${PULL}`), "sha", PULL);
	const baseName = textIn(base, "ref", PULL);
	if (
		pull.number !== number ||
		!isSpecBranch(pull, repository, branchName(parent)) ||
		!target ||
		!sameName(textIn(target, "full_name", PULL), repository) ||
		!baseName ||
		baseName !== target.default_branch ||
		!COMMIT.test(head) ||
		!isAnApp(pull.user, PULL) ||
		!sameName(loginOf(pull.user, PULL), writer)
	) {
		throw new Error(`Pull request #${number} does not match the spec branch, writer, or default base.`);
	}
	const body = typeof pull.body === "string" ? managedBody(pull.body, parent) : undefined;
	if (!body) {
		throw new Error(`Pull request #${number} has no valid spec draft marker.`);
	}
	const merged = pull.state === "closed" && pull.merged === true;
	if (!merged && (pull.state !== "open" || pull.merged !== false || typeof pull.draft !== "boolean")) {
		throw new Error(`Pull request #${number} is not open or merged. No replacement spec draft will be created.`);
	}
	const { recordedHead, tickets, scope } = body;
	return {
		draft: {
			number,
			base: baseName,
			head,
			merged,
			editable: !merged && pull.draft === true,
			recordedHead,
			tickets,
			labels: labelNamesOf(pull),
			...(scope && { [SCOPE]: scope }),
		},
		body,
	};
}

function findSpecPull(gh: Exec, repository: string, writer: string, parent: number): VerifiedPull | undefined {
	if (!issueNumber(parent)) {
		throw new Error("A spec draft needs a valid spec issue number.");
	}
	const [owner] = repository.split("/");
	const branch = branchName(parent);
	const path = `repos/${repository}/pulls?state=all&per_page=100&head=${owner}:${branch}`;
	const matches = readPages(gh, path, "the pull requests of the spec branch")
		.map((value) => fieldsOf(value, PULL))
		.filter((pull) => isSpecBranch(pull, repository, branch));
	const [match] = matches;
	if (!match) {
		return undefined;
	}
	if (matches.length !== 1) {
		throw new Error(`Found more than one pull request for spec #${parent}.`);
	}
	const number = numberIn(match, "number", PULL);
	if (!issueNumber(number)) {
		throw new Error("GitHub returned an invalid spec pull request number.");
	}
	return readVerifiedPull(gh, repository, writer, parent, number);
}

export function readSpecDraft(gh: Exec, repository: string, writer: string, parent: number): SpecDraft | undefined {
	return findSpecPull(gh, repository, writer, parent)?.draft;
}

function writePull(gh: Exec, method: "POST" | "PATCH", path: string, payload: object): string | undefined {
	try {
		const answer = gh({
			argv: ["api", "--method", method, path, "--input", "-"],
			actor: "builder",
			stdin: JSON.stringify(payload),
		});
		return answer.status === 0 ? undefined : firstLineOf(answer.stderr || answer.stdout);
	} catch (error) {
		return messageOf(error);
	}
}

function matchingHead(pull: VerifiedPull, base: string, head: string) {
	if (pull.draft.base !== base || pull.draft.head !== head) {
		throw new Error(`Pull request #${pull.draft.number} is not at the expected integration head and base.`);
	}
	return pull;
}

const includesIntegration = ({ draft, body }: VerifiedPull, { recordedHead, tickets, scope }: Integration) =>
	draft.recordedHead === recordedHead &&
	tickets.every((ticket) => draft.tickets.includes(ticket)) &&
	sameScope(body.scope, scope);

function createDraft(gh: Exec, repository: string, writer: string, spec: Spec, base: string, integration: Integration) {
	const branch = branchName(spec.number);
	checkDefaultBase(gh, repository, base);
	if (readBranchTip(gh, repository, branch) !== integration.recordedHead) {
		throw new Error(`The branch ${branch} is not at the expected integration head.`);
	}
	const problem = writePull(gh, "POST", `repos/${repository}/pulls`, {
		title: spec.title,
		base,
		head: branch,
		draft: true,
		body: machineBlock(spec.number, integration),
	});
	const pull = findSpecPull(gh, repository, writer, spec.number);
	if (!pull) {
		throw new Error(`Could not verify the spec draft after creation: ${problem ?? "GitHub did not list it"}.`);
	}
	return pull;
}

export function ensureSpecDraft(
	gh: Exec,
	repository: string,
	writer: string,
	spec: Spec,
	base: string,
	head: string,
	tickets: readonly number[],
	scope?: Scope,
): number {
	if (!COMMIT.test(head) || !tickets.every(issueNumber)) {
		throw new Error("A spec draft needs a full integration commit and valid ticket numbers.");
	}
	const needed = [...new Set(tickets.filter((ticket) => ticket !== spec.number))].sort((a, b) => a - b);
	const currentScope = scope === undefined ? undefined : normalizeScope(scope);
	if (currentScope && !orderedTickets(currentScope, (item) => item.number, spec.number)) {
		throw new Error("A spec draft scope needs distinct, valid child issue numbers.");
	}
	const syncing = tickets.length === 0 && currentScope !== undefined;
	if (needed.length === 0 && !syncing) {
		throw new Error("A spec draft needs at least one integrated ticket.");
	}
	const pull = findSpecPull(gh, repository, writer, spec.number);
	if (!pull && syncing) {
		throw new Error("Cannot synchronize scope without an existing spec draft.");
	}
	const integration = { recordedHead: head, tickets: needed, scope: currentScope };
	const verified = matchingHead(pull ?? createDraft(gh, repository, writer, spec, base, integration), base, head);
	const { number, recordedHead, editable } = verified.draft;
	if (syncing && recordedHead !== head) {
		throw new Error(`Pull request #${number} does not record the expected integration head.`);
	}
	const desired = { ...integration, scope: currentScope ?? verified.body.scope };
	if (includesIntegration(verified, desired)) {
		return number;
	}
	if (!editable) {
		throw new Error(`Pull request #${number} is no longer an open draft.`);
	}
	const all = [...new Set([...verified.draft.tickets, ...needed])].sort((a, b) => a - b);
	const updated = { ...desired, tickets: all };
	const { before, after } = verified.body;
	const body = `${before}${machineBlock(spec.number, updated)}${after}`;
	const problem = writePull(gh, "PATCH", `repos/${repository}/pulls/${number}`, { body });
	const current = matchingHead(readVerifiedPull(gh, repository, writer, spec.number, number), base, head);
	if (!includesIntegration(current, updated)) {
		throw new Error(
			`Could not verify the spec draft after editing: ${problem ?? "GitHub did not record the integration"}.`,
		);
	}
	return number;
}
