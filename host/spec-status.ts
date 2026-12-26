import { createLock, deleteLock, type Lock, shaOfLock } from "../github/claim.ts";
import { changeLabels, commentOnIssue } from "../github/gh.ts";
import { hiddenLine } from "../github/hidden-line.ts";
import { placeLabel, runId, sameName } from "../github/names.ts";
import { pollRepository } from "../github/poll.ts";
import type { IssueRead } from "../github/read.ts";
import { ensureSpecDraft, matchesSpecScope, readSpecDraft, type SpecDraft } from "../github/spec-draft.ts";
import { readIssueGraph } from "../github/spec-graph.ts";
import type { IssueView } from "../loop/world.ts";
import { personToMention } from "./act-owner.ts";
import { requireLiveLock } from "./end-of-a-run.ts";
import { readIssueForTick } from "./issue-read.ts";
import { specProgress } from "./spec-progress.ts";
import { integrationOf } from "./spec-receipt.ts";
import { type Host, repositoryName, type TickState } from "./tick-state.ts";

export const SPEC_LOCK = { role: "reviewer", attempt: 0 } as const;

export function withSpecLock<T>(host: Host, issue: number, write: (lock: Lock) => T): T | undefined {
	const run = runId({ repository: repositoryName(host.repository), issue, ...SPEC_LOCK });
	const data = {
		run,
		role: SPEC_LOCK.role,
		sawUpTo: 0,
		machine: host.machine,
		build: host.build,
		expiresAt: host.now() + host.limits.leaseMs,
	} as const;
	const lock = createLock(host.locks, issue, data);
	if (lock.lock === "refused") {
		return undefined;
	}
	try {
		return write({ issue, data, sha: lock.sha });
	} finally {
		deleteLock(host.locks, issue, lock.sha);
	}
}

export function hasSpecHistory(host: Host, read: IssueRead) {
	return read.comments.some((row) => integrationOf(host, row, read.issue.number) !== undefined);
}

export function currentScope(host: Host, parent: number, titles: readonly IssueRead["issue"][]) {
	const rows = pollRepository(host.gh, host.repository).issues;
	const graph = rows.find((row) => row.number === parent)?.graph;
	const children = rows.filter((row) => row.graph?.parent === parent);
	if (!graph || graph.incomplete || graph.total - graph.closed !== children.length) {
		throw new Error(`Cannot confirm the scope of specification #${parent}.`);
	}
	const known = new Map(titles.map((issue) => [issue.number, issue.title]));
	return children.map(({ number }) => {
		const title = known.get(number) ?? readIssueForTick(host, number, true, parent).issue.title;
		return { number, title };
	});
}

export function syncSpecScope(host: Host, parent: IssueRead, children: IssueRead[], draft: SpecDraft | undefined) {
	if (!draft?.editable || draft.head !== draft.recordedHead) {
		return;
	}
	const titles = children.map((child) => child.issue);
	if (parent.graph && titles.length === parent.graph.total - parent.graph.closed && matchesSpecScope(draft, titles)) {
		return;
	}
	const number = parent.issue.number;
	withSpecLock(host, number, (lock) => {
		const fresh = readIssueForTick(host, number, true);
		if (!fresh.view.open || fresh.view.place !== parent.view.place) {
			return;
		}
		const scope = currentScope(host, number, titles);
		if (!matchesSpecScope(draft, scope)) {
			requireLiveLock(host, lock);
			ensureSpecDraft(host.gh, host.repository, host.markAuthor, fresh.issue, draft.base, draft.head, [], scope);
		}
	});
}

type Step = NonNullable<IssueView["schedule"]>;
const marker = (step: Step) => hiddenLine("spec", typeof step === "object" ? { head: step.head } : { status: step });

export function alreadyReported(host: Host, read: IssueRead, step: Step) {
	if (typeof step !== "object" || !("ready" in step)) {
		return false;
	}
	return read.comments.some((row) => sameName(row.login, host.markAuthor) && row.body.trimEnd().endsWith(marker(step)));
}

function stillReady(
	host: Host,
	read: IssueRead,
	step: { readonly ready: number; readonly head: string },
	count: number,
) {
	const poll = pollRepository(host.gh, host.repository);
	const rows = poll.issues.filter((row) => row.graph?.parent === read.issue.number);
	if (!count || rows.length !== count) {
		return false;
	}
	const children: IssueRead[] = [];
	for (const row of rows) {
		if (!row.graph || row.graph.incomplete || row.graph.total || shaOfLock(host.locks, row.number)) {
			return false;
		}
		children.push({ ...readIssueForTick(host, row.number, true, read.issue.number), graph: row.graph });
	}
	const { integrated, draft, gate } = specProgress(host, read, children);
	return (
		gate === "open" &&
		draft?.head === step.head &&
		draft.number === step.ready &&
		integrated.size === count &&
		matchesSpecScope(
			draft,
			children.map((child) => child.issue),
		)
	);
}

function remaining(host: Host, fresh: IssueRead, place: string | undefined) {
	const graph = readIssueGraph(host.gh, host.repository, fresh.issue.number);
	const view = fresh.view;
	if (!view.open || view.stop || view.needsOwner || !place || place !== view.place) {
		return undefined;
	}
	if (!graph.total || graph.incomplete || graph.externalBlocker || graph.blockers.length) {
		return undefined;
	}
	return graph.total - graph.closed;
}

type Report = "complete" | Extract<Step, { ready: number }>;

function notifyOwner(host: Host, fresh: IssueRead, lock: Lock, step: Report) {
	const line = marker(step);
	if (fresh.comments.some((row) => sameName(row.login, host.markAuthor) && row.body.trimEnd().endsWith(line))) {
		return;
	}
	const person = personToMention(host, fresh);
	const message =
		step === "complete"
			? "All sub-issues are closed. Please close the specification after acceptance."
			: `All remaining tickets are integrated in draft #${step.ready} at \`${step.head}\`. Review the combined result, mark it ready and merge it when satisfied.`;
	requireLiveLock(host, lock);
	commentOnIssue(host.gh, host.repository, fresh.issue.number, `${person ? `@${person} ` : ""}${message}\n\n${line}`);
}

export function reportSpecStatus({ host, read }: TickState): string {
	const step = read.view.schedule;
	const issue = read.issue.number;
	if (!step || step === "wait" || (typeof step === "object" && !("ready" in step))) {
		return "";
	}
	return (
		withSpecLock(host, issue, (lock) => {
			const fresh = readIssueForTick(host, issue, true);
			const place = fresh.view.place;
			const left = remaining(host, fresh, read.view.place);
			if (!place || left === undefined) {
				return "";
			}
			if (step === "complete" ? left !== 0 : !stillReady(host, fresh, step, left)) {
				return "";
			}
			if (step === "complete") {
				const draft = readSpecDraft(host.gh, host.repository, host.markAuthor, issue);
				if (draft && !draft.merged) {
					return "";
				}
			}
			notifyOwner(host, fresh, lock, step);
			if (step === "complete") {
				requireLiveLock(host, lock);
				changeLabels(host.gh, host.repository, issue, { add: [], remove: [placeLabel(place)] });
			}
			return `specification #${issue}: ${step === "complete" ? "complete" : "ready for owner review"}`;
		}) ?? ""
	);
}
