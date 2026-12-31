import { isDeepStrictEqual } from "node:util";
import { shaOfLock } from "../github/claim.ts";
import { hasLabel, hasPlaceLabel, STOP_LABEL } from "../github/names.ts";
import type { ListedIssue } from "../github/poll.ts";
import { type IssueRead, issueRequest } from "../github/read.ts";
import { readSpecDraft } from "../github/spec-draft.ts";
import { type IssueGraph, readIssueGraph } from "../github/spec-graph.ts";
import type { IssueView } from "../loop/world.ts";
import { messageOf } from "./error-facts.ts";
import { readIssueAtMerge, readIssueForTick } from "./issue-read.ts";
import type { LocalRunHere } from "./machine.ts";
import { type Progress, specProgress } from "./spec-progress.ts";
import { alreadyReported, hasSpecHistory, syncSpecScope } from "./spec-status.ts";
import type { Host } from "./tick-state.ts";
import type { IssuesOfThisTick } from "./watch-reads.ts";

const assigned = (row: ListedIssue) => hasPlaceLabel(row.labels);

export function specCandidates(listed: readonly ListedIssue[], selected: Set<number>) {
	const parents = new Set(listed.filter(assigned).map((row) => row.number));
	const tickets = new Map<number, number>();
	for (const row of listed) {
		const parent = row.graph?.parent;
		if (parent && parents.has(parent) && selected.has(row.number)) {
			selected.add(parent);
		}
	}
	for (const row of listed) {
		const parent = row.graph?.parent;
		if (parent && selected.has(parent) && parents.has(parent) && !row.graph?.total) {
			selected.add(row.number);
			tickets.set(row.number, parent);
		}
	}
	return tickets;
}

const blocked = (graph: IssueGraph, done?: ReadonlySet<number>) =>
	graph.incomplete || graph.externalBlocker || graph.blockers.some((number) => !done?.has(number));
const waiting = (read: IssueRead): IssueRead => ({ ...read, view: { ...read.view, schedule: "wait" } });
const stopped = (read: IssueRead): IssueRead => ({ ...read, view: { ...read.view, stop: { said: true } } });

function parentStep(graph: IssueGraph, progress: Progress): IssueView["schedule"] {
	const { draft, gate, integrated } = progress;
	if (gate === "review" && draft) {
		return { review: draft.number, head: draft.head };
	}
	if (gate === "open" && draft && integrated.size > 0 && integrated.size === graph.total - graph.closed) {
		return { ready: draft.number, head: draft.head };
	}
	if (graph.total === graph.closed && (!draft || draft.merged)) {
		return "complete";
	}
	return "wait";
}

function ticketWithFeedback(child: IssueRead, progress: Progress): IssueRead {
	const { feedback, draft, gate } = progress;
	if (!draft) {
		return child;
	}
	if (feedback) {
		const texts = new Map(child.texts);
		for (const text of feedback.texts) {
			texts.set(text.id, text);
		}
		return { ...child, texts, view: { ...child.view, inputs: [...child.view.inputs, ...feedback.inputs] } };
	}
	if (gate !== "failed") {
		return child;
	}
	const mark = child.view.runs.find((run) => run.run === progress.repair?.run && run.state === "ended");
	if (!mark?.endedAt) {
		return child;
	}
	const id = `checks-${draft.head}`;
	const at = mark.endedAt;
	const body = `Fix failed checks on shared draft #${draft.number} at ${draft.head}. Test the combined changes.`;
	const texts = new Map(child.texts).set(id, { id, at, body, author: "Limen", byABot: true });
	return { ...child, texts, view: { ...child.view, inputs: [...child.view.inputs, { id, at, kind: "review" }] } };
}

function asTicket(child: IssueRead, parent: IssueRead, progress: Progress): IssueRead {
	const { graph, view } = child;
	const { schedule: _schedule, ...rest } = view;
	const place = view.place ?? parent.view.place;
	const inputs = view.place === undefined ? [issueRequest(child.issue), ...view.inputs] : view.inputs;
	const ticket = { ...child, specification: parent.issue, view: { ...rest, place, inputs } };
	if (parent.view.stop || !parent.view.open) {
		return stopped(ticket);
	}
	if (!graph || graph.total || view.role !== "builder" || progress.gate === "merged") {
		return waiting(ticket);
	}
	const { draft, feedback } = progress;
	let repair = progress.repair?.ticket === child.issue.number;
	if (draft && feedback?.blockingReview && feedback.inputs.every((input) => input.byTheReviewer)) {
		if (!draft.tickets.includes(child.issue.number)) {
			repair = true;
		} else if (
			progress.integrated.has(child.issue.number) &&
			child.draftScope?.some((issue) => !draft.tickets.includes(issue.number))
		) {
			return waiting(ticket);
		}
	}
	const accepted = progress.gate === "open" || repair ? progress.integrated : undefined;
	if (blocked(graph, accepted)) {
		return waiting(ticket);
	}
	return repair ? ticketWithFeedback(ticket, progress) : ticket;
}

function planSpec(
	host: Host,
	issues: IssuesOfThisTick,
	parent: IssueRead,
	children: IssueRead[],
	print: (line: string) => void,
) {
	const graph = parent.graph;
	if (!graph || graph.incomplete || !parent.view.place) {
		return;
	}
	if (!graph.total || blocked(graph) || parent.view.needsOwner || parent.view.stop) {
		const draft = readSpecDraft(host.gh, host.repository, host.markAuthor, parent.issue.number);
		syncSpecScope(host, parent, children, draft);
		return;
	}
	const draftScope = children.map((child) => child.issue);
	for (const child of children) {
		issues.set(child.issue.number, waiting({ ...child, specification: parent.issue, draftScope }));
	}
	const progress = specProgress(host, parent, children);
	syncSpecScope(host, parent, children, progress.draft);
	const step = parentStep(graph, progress);
	const reviewUnavailable = progress.gate === "review" ? host.whyNoReviewerRun : undefined;
	if (reviewUnavailable !== undefined) {
		print(`${host.repository}#${parent.issue.number}: specification review waits: ${reviewUnavailable}`);
	} else if (step && !alreadyReported(host, parent, step)) {
		const context = progress.reviewScope ? { reviewScope: progress.reviewScope } : {};
		issues.set(parent.issue.number, { ...parent, ...context, view: { ...parent.view, schedule: step } });
	}
	for (const child of children) {
		issues.set(child.issue.number, asTicket({ ...child, draftScope }, parent, progress));
	}
	return progress;
}

function assignmentEnded(local: LocalRunHere | undefined, graph: IssueGraph, grouped: boolean) {
	if (!local || local.facts.review || graph.incomplete) {
		return false;
	}
	const spec = local.facts.specification;
	return graph.total > 0 || (spec ? !grouped || spec !== graph.parent : grouped);
}

export type SpecificationsOfThisTick = ReadonlyMap<number, Pick<Progress, "gate" | "integrated" | "draft"> | null>;

function planGroups(
	host: Host,
	issues: IssuesOfThisTick,
	groups: Map<number, IssueRead[]>,
	print: (line: string) => void,
): SpecificationsOfThisTick {
	const specifications = new Map<number, Pick<Progress, "gate" | "integrated"> | null>();
	for (const [number, children] of groups) {
		const parent = issues.get(number);
		if (!parent?.graph) {
			continue;
		}
		try {
			const progress = planSpec(host, issues, parent, children, print);
			if (progress) {
				specifications.set(number, progress);
			}
		} catch (error) {
			specifications.set(number, null);
			print(`${host.repository}#${number}: specification waits: ${messageOf(error)}`);
		}
	}
	return specifications;
}

function groupTicket(groups: Map<number, IssueRead[]>, read: IssueRead, graph: IssueGraph, grouped: boolean) {
	if (graph.total && read.view.place) {
		groups.set(read.issue.number, groups.get(read.issue.number) ?? []);
	}
	if (grouped && graph.parent && !graph.total) {
		const children = groups.get(graph.parent) ?? [];
		children.push(read);
		groups.set(graph.parent, children);
	}
}

export function scheduleIssues(
	host: Host,
	issues: IssuesOfThisTick,
	listed: readonly ListedIssue[],
	runs: readonly LocalRunHere[],
	print: (line: string) => void,
) {
	const index = new Map(listed.map((row) => [row.number, row]));
	const groups = new Map<number, IssueRead[]>();
	for (const [number, raw] of issues) {
		const graph = index.get(number)?.graph;
		if (!graph) {
			issues.set(number, waiting(raw));
			continue;
		}
		const read = { ...raw, graph };
		const parent = graph.parent ? index.get(graph.parent) : undefined;
		const grouped = parent !== undefined && assigned(parent);
		const local = runs.find((run) => run.facts.repository === host.repository && run.facts.issue === number);
		if (parent && hasLabel(parent.labels, STOP_LABEL)) {
			groupTicket(groups, read, graph, grouped);
			issues.set(number, stopped(read));
			continue;
		}
		if (assignmentEnded(local, graph, grouped)) {
			issues.set(number, stopped(read));
			continue;
		}
		if (!graph.total && !graph.incomplete && read.view.place && hasSpecHistory(host, read)) {
			issues.set(number, waiting(read));
			groups.set(number, []);
			continue;
		}
		groupTicket(groups, read, graph, grouped);
		issues.set(number, grouped || graph.total || blocked(graph) ? waiting(read) : read);
		if (graph.incomplete) {
			print(`${host.repository}#${number}: incomplete dependency data, no start`);
		}
	}
	return planGroups(host, issues, groups, print);
}

function verifiedBlockers(host: Host, parent: IssueRead, graph: IssueGraph, publishing?: string) {
	const reads: IssueRead[] = [];
	const pending = new Set(graph.blockers);
	for (const number of pending) {
		const relation = readIssueGraph(host.gh, host.repository, number);
		if (relation.incomplete || relation.parent !== parent.issue.number || relation.total) {
			throw new Error(`Cannot verify blocker #${number} in this specification`);
		}
		const blocker = readIssueForTick(host, number, true, parent.issue.number);
		if (shaOfLock(host.locks, number)) {
			throw new Error(`Blocker #${number} is still locked`);
		}
		reads.push({ ...blocker, graph: relation });
		for (const dependency of relation.blockers) {
			pending.add(dependency);
		}
	}
	return specProgress(host, parent, reads, { publishing });
}

export function freshAssignment(host: Host, prior: IssueRead, publishing?: string): IssueRead | undefined {
	const number = prior.issue.number;
	const spec = prior.specification?.number;
	const graph = readIssueGraph(host.gh, host.repository, number);
	if (
		graph.incomplete ||
		graph.externalBlocker ||
		(spec !== undefined && graph.parent !== spec) ||
		(prior.graph && !isDeepStrictEqual(graph, prior.graph))
	) {
		return undefined;
	}
	const read = readIssueForTick(host, number, true, spec);
	if (graph.total) {
		const step = prior.view.schedule;
		if (blocked(graph) || typeof step !== "object" || !("review" in step)) {
			return undefined;
		}
		const { draft, gate, reviewScope } = specProgress(host, { ...read, graph }, [], { freshReview: true });
		return gate === "review" &&
			isDeepStrictEqual(read.issue.labels, prior.issue.labels) &&
			isDeepStrictEqual(reviewScope, prior.reviewScope) &&
			draft?.head === step.head &&
			draft.number === step.review &&
			host.whyNoReviewerRun === undefined
			? read
			: undefined;
	}
	if (prior.specification) {
		return freshTicket(host, prior.specification, read, graph, publishing);
	}
	if (blocked(graph) || hasSpecHistory(host, read)) {
		return undefined;
	}
	if (graph.parent) {
		const fields = readIssueAtMerge(host, graph.parent);
		if (hasLabel(fields.labels, STOP_LABEL) || hasPlaceLabel(fields.labels)) {
			return undefined;
		}
	}
	return read;
}

function freshTicket(
	host: Host,
	specification: IssueRead["issue"],
	read: IssueRead,
	graph: IssueGraph,
	publishing?: string,
) {
	const spec = specification.number;
	const parent = readIssueForTick(host, spec, true);
	const relation = readIssueGraph(host.gh, host.repository, spec);
	if (
		!relation.total ||
		blocked(relation) ||
		!parent.view.open ||
		parent.view.stop ||
		parent.view.needsOwner ||
		!parent.view.place ||
		!isDeepStrictEqual(parent.issue, specification)
	) {
		return undefined;
	}
	const progress = verifiedBlockers(host, { ...parent, graph: relation }, graph, publishing);
	const ticket = asTicket({ ...read, graph }, parent, progress);
	return ticket.view.schedule || ticket.view.stop ? undefined : ticket;
}
