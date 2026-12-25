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
export type SpecDraft = {
	readonly number: number;
	readonly head: string;
	readonly recordedHead: string;
	readonly tickets: readonly number[];
	readonly base: string;
	readonly merged: boolean;
	readonly editable: boolean;
	readonly labels: readonly string[];
};
type ManagedBody = {
	readonly recordedHead: string;
	readonly tickets: readonly number[];
	readonly before: string;
	readonly after: string;
};
type VerifiedPull = {
	readonly draft: SpecDraft;
	readonly body: ManagedBody;
};

const PULL = "the spec pull request";
const MARKER = "<!-- limen-spec-draft:";
const END_MARKER = "<!-- /limen-spec-draft -->";
const MACHINE_START = /^<!-- limen-spec-draft:([1-9]\d*) head:([a-f0-9]{40}) tickets:([1-9]\d*(?:,[1-9]\d*)*) -->\r?$/m;
const COMMIT = /^(?!0{40}$)[a-f0-9]{40}$/;
const issueNumber = (number: number) => Number.isSafeInteger(number) && number > 0;

function machineBlock(parent: number, head: string, tickets: readonly number[]) {
	return [
		`${MARKER}${parent} head:${head} tickets:${tickets.join(",")} -->`,
		`Owner, merge this pull request only when all tickets in spec #${parent} are complete.`,
		"",
		...tickets.map((ticket) => `Closes #${ticket}`),
		END_MARKER,
	].join("\n");
}

function managedBody(body: string, parent: number): ManagedBody | undefined {
	const match = MACHINE_START.exec(body);
	const [start, number, recordedHead, integrated] = match ?? [];
	if (!match || !start || Number(number) !== parent || !recordedHead || !COMMIT.test(recordedHead) || !integrated) {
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
	if (
		!tickets.every((ticket, index) => issueNumber(ticket) && ticket !== parent && ticket > (tickets[index - 1] ?? 0))
	) {
		return undefined;
	}
	if (body.slice(match.index, blockEnd).replaceAll("\r\n", "\n") !== machineBlock(parent, recordedHead, tickets)) {
		return undefined;
	}
	return { recordedHead, tickets, before, after };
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
	const { recordedHead, tickets } = body;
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

const includesIntegration = ({ draft }: VerifiedPull, head: string, tickets: readonly number[]) =>
	draft.recordedHead === head && tickets.every((ticket) => draft.tickets.includes(ticket));

function createDraft(gh: Exec, repository: string, spec: Spec, base: string, head: string, tickets: readonly number[]) {
	const branch = branchName(spec.number);
	checkDefaultBase(gh, repository, base);
	if (readBranchTip(gh, repository, branch) !== head) {
		throw new Error(`The branch ${branch} is not at the expected integration head.`);
	}
	return writePull(gh, "POST", `repos/${repository}/pulls`, {
		title: spec.title,
		base,
		head: branch,
		draft: true,
		body: machineBlock(spec.number, head, tickets),
	});
}

export function ensureSpecDraft(
	gh: Exec,
	repository: string,
	writer: string,
	spec: Spec,
	base: string,
	head: string,
	tickets: readonly number[],
): number {
	if (!COMMIT.test(head) || !tickets.every(issueNumber)) {
		throw new Error("A spec draft needs a full integration commit and valid ticket numbers.");
	}
	const needed = [...new Set(tickets.filter((ticket) => ticket !== spec.number))].sort((a, b) => a - b);
	if (needed.length === 0) {
		throw new Error("A spec draft needs at least one integrated ticket.");
	}
	let pull = findSpecPull(gh, repository, writer, spec.number);
	if (!pull) {
		const problem = createDraft(gh, repository, spec, base, head, needed);
		pull = findSpecPull(gh, repository, writer, spec.number);
		if (!pull) {
			throw new Error(`Could not verify the spec draft after creation: ${problem ?? "GitHub did not list it"}.`);
		}
	}
	const verified = matchingHead(pull, base, head);
	if (includesIntegration(verified, head, needed)) {
		return verified.draft.number;
	}
	if (!verified.draft.editable) {
		throw new Error(`Pull request #${verified.draft.number} is no longer an open draft.`);
	}
	const all = [...new Set([...verified.draft.tickets, ...needed])].sort((a, b) => a - b);
	const { before, after } = verified.body;
	const { number } = verified.draft;
	const body = `${before}${machineBlock(spec.number, head, all)}${after}`;
	const problem = writePull(gh, "PATCH", `repos/${repository}/pulls/${number}`, { body });
	const current = matchingHead(readVerifiedPull(gh, repository, writer, spec.number, number), base, head);
	if (!includesIntegration(current, head, all)) {
		throw new Error(
			`Could not verify the spec draft after editing: ${problem ?? "GitHub did not record the integration"}.`,
		);
	}
	return number;
}
