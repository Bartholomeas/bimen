import { ROLES, type Role, roleOfAnIssueNamed } from "../extension/roles.ts";
import { messageOf } from "../host/error-facts.ts";

type RunName = {
	readonly repository: string;
	readonly issue: number;
	readonly role: Role;
	readonly attempt: number;
};
type IssueLabels = {
	readonly place: string | undefined;
	readonly role: Role;
	readonly needsOwner: boolean;
	readonly stop: boolean;
	readonly fast: boolean;
};

export const NEEDS_OWNER_LABEL = "needs-owner";
export const REVIEW_LABEL = "review";
export const STOP_LABEL = "stop";
export const FAST_LABEL = "fast";
export const PLACE_PREFIX = "run:";
export const ROLE_PREFIX = "role:";
export const MODEL_PREFIX = "model:";
export const EFFORT_PREFIX = "effort:";
export const EFFORTS = ["low", "medium", "high"] as const;
const BRANCH_PREFIX = "run/";
const RUN_BRANCH = /^run\/[1-9]\d*$/;
const RUN_ID = /^(.+)-(\d+)-([a-z]+)-(\d+)$/;

export const placeLabel = (place: string) => `${PLACE_PREFIX}${place}`;
export const hasPlaceLabel = (labels: readonly string[]) =>
	labels.some((label) => label.toLowerCase().startsWith(PLACE_PREFIX));

export function runId(name: RunName): string {
	return `${name.repository}-${name.issue}-${name.role}-${name.attempt}`;
}

export const hasRunIdShape = (name: string) => RUN_ID.test(name);

export function parseRunId(id: string): RunName | undefined {
	const [, repository, issue, roleName, attempt] = RUN_ID.exec(id) ?? [];
	const role = ROLES.find((candidate) => candidate === roleName);
	if (!repository || !role) {
		return undefined;
	}
	return { repository, issue: Number(issue), role, attempt: Number(attempt) };
}

export const branchName = (issue: number) => `${BRANCH_PREFIX}${issue}`;
export const isARunBranch = (branch: string) => RUN_BRANCH.test(branch);
export const sameName = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();
export const hasLabel = (labels: readonly string[], name: string) => labels.some((label) => sameName(label, name));

export const isKnowledgeMaintenance = (labels: readonly string[]) =>
	labels.some((label) => sameName(label, "knowledge-maintenance"));

export function labelsOfAMachine(places: readonly string[], aliases: readonly string[] = []): string[] {
	const labels = [...places.map(placeLabel), NEEDS_OWNER_LABEL, REVIEW_LABEL, STOP_LABEL, FAST_LABEL];
	if (aliases.length) {
		labels.push(...aliases.map((name) => MODEL_PREFIX + name), ...EFFORTS.map((level) => EFFORT_PREFIX + level));
	}
	return labels.filter((label, index) => labels.findIndex((each) => sameName(each, label)) === index);
}

function oneValueOf(labels: readonly string[], prefix: string): string | undefined {
	const values = labels
		.filter((label) => label.toLowerCase().startsWith(prefix))
		.map((label) => label.slice(prefix.length));
	if (values.length > 1) {
		throw new Error(`The issue has more than one "${prefix}" label: ${values.join(", ")}.`);
	}
	return values[0];
}

export function modelRequest(labels: readonly string[]) {
	let alias: string | undefined;
	let effort: string | undefined;
	for (const label of labels) {
		const name = label.toLowerCase();
		if (name.startsWith(MODEL_PREFIX)) {
			if (alias !== undefined) {
				return "conflicting-models";
			}
			alias = name.slice(MODEL_PREFIX.length);
		}
		if (name.startsWith(EFFORT_PREFIX)) {
			if (effort !== undefined) {
				return "conflicting-efforts";
			}
			effort = name.slice(EFFORT_PREFIX.length);
		}
	}
	if (alias === "") {
		return "invalid-model";
	}
	if (effort !== undefined && !EFFORTS.some((level) => level === effort)) {
		return "unsupported-effort";
	}
	return { alias, effort };
}

export function readLabels(labels: readonly string[]): IssueLabels {
	return {
		place: oneValueOf(labels, PLACE_PREFIX),
		role: roleOfAnIssueNamed(oneValueOf(labels, ROLE_PREFIX)),
		needsOwner: hasLabel(labels, NEEDS_OWNER_LABEL),
		stop: hasLabel(labels, STOP_LABEL),
		fast: hasLabel(labels, FAST_LABEL),
	};
}

export function faultOfTheLabels(labels: readonly string[]): string | undefined {
	try {
		readLabels(labels);
		return undefined;
	} catch (error) {
		return messageOf(error);
	}
}
