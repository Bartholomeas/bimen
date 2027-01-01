import { ROLE_THAT_CHANGES_THE_GUIDES, ROLES, type Role, roleOfAnIssueNamed } from "../extension/roles.ts";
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
	readonly engines: readonly string[];
	readonly needsOwner: boolean;
	readonly stop: boolean;
	readonly fast: boolean;
};

export const NEEDS_OWNER_LABEL = "needs-owner";
export const REVIEW_LABEL = "review";
export const STOP_LABEL = "stop";
export const FAST_LABEL = "fast";
export const KNOWLEDGE_MAINTENANCE_LABEL = "knowledge-maintenance";
export const PLACE_PREFIX = "run:";
export const ROLE_PREFIX = "role:";
export const EFFORT_PREFIX = "effort:";
export const EFFORTS = ["low", "medium", "high"] as const;
export const ENGINE_PREFIX = "engine:";
const BRANCH_PREFIX = "run/";
const RUN_BRANCH = /^run\/[1-9]\d*$/;
const RUN_ID = /^(.+)-(\d+)-([a-z]+)-(\d+)$/;

export const placeLabel = (place: string) => `${PLACE_PREFIX}${place}`;
export const hasPlaceLabel = (labels: readonly string[]) =>
	labels.some((label) => label.toLowerCase().startsWith(PLACE_PREFIX));
export const roleLabel = (role: Role) => `${ROLE_PREFIX}${role}`;
export const engineLabel = (profile: string) => `${ENGINE_PREFIX}${profile}`;

export function runId(name: RunName): string {
	return `${name.repository}-${name.issue}-${name.role}-${name.attempt}`;
}

export const ATTEMPT_OF_A_QUESTION = 0;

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

const LABELS_OF_UPKEEP = [KNOWLEDGE_MAINTENANCE_LABEL, roleLabel(ROLE_THAT_CHANGES_THE_GUIDES)];

export const isKnowledgeMaintenance = (labels: readonly string[]) =>
	labels.some((label) => LABELS_OF_UPKEEP.some((ofUpkeep) => sameName(label, ofUpkeep)));

export function labelsOfAMachine(places: readonly string[], engines: readonly string[] = []): string[] {
	const labels = [
		...places.map(placeLabel),
		...engines.map(engineLabel),
		NEEDS_OWNER_LABEL,
		REVIEW_LABEL,
		STOP_LABEL,
		FAST_LABEL,
		...EFFORTS.map((level) => EFFORT_PREFIX + level),
	];
	return labels.filter((label, index) => labels.findIndex((each) => sameName(each, label)) === index);
}

const valuesOf = (labels: readonly string[], prefix: string) =>
	labels.filter((label) => label.toLowerCase().startsWith(prefix)).map((label) => label.slice(prefix.length));

function oneValueOf(labels: readonly string[], prefix: string): string | undefined {
	const values = valuesOf(labels, prefix);
	if (values.length > 1) {
		throw new Error(`The issue has more than one "${prefix}" label: ${values.join(", ")}.`);
	}
	return values[0];
}

export function builderSelection(labels: readonly string[]) {
	let engine: string | undefined;
	let effort: string | undefined;
	for (const label of labels) {
		const name = label.toLowerCase();
		if (name.startsWith(ENGINE_PREFIX)) {
			if (engine !== undefined) {
				return "conflicting-engines";
			}
			engine = name.slice(ENGINE_PREFIX.length);
		}
		if (name.startsWith(EFFORT_PREFIX)) {
			if (effort !== undefined) {
				return "conflicting-efforts";
			}
			effort = name.slice(EFFORT_PREFIX.length);
		}
	}
	if (effort !== undefined && !EFFORTS.some((level) => level === effort)) {
		return "unsupported-effort";
	}
	return { engine, effort };
}

export const isRoleLabel = (label: string) => label.toLowerCase().startsWith(ROLE_PREFIX);

export function assignmentOf(labels: readonly string[]) {
	return {
		place: oneValueOf(labels, PLACE_PREFIX),
		engines: valuesOf(labels, ENGINE_PREFIX),
		needsOwner: hasLabel(labels, NEEDS_OWNER_LABEL),
		stop: hasLabel(labels, STOP_LABEL),
		fast: hasLabel(labels, FAST_LABEL),
	};
}

export function assignmentForRoleQuestion(labels: readonly string[]) {
	if (labels.filter((label) => label.toLowerCase().startsWith(PLACE_PREFIX)).length !== 1) {
		return undefined;
	}
	const assignment = assignmentOf(labels);
	const { place, stop, needsOwner } = assignment;
	return place && labels.includes(placeLabel(place)) && !stop && !needsOwner ? assignment : undefined;
}

export function readLabels(labels: readonly string[]): IssueLabels {
	return { ...assignmentOf(labels), role: roleOfAnIssueNamed(oneValueOf(labels, ROLE_PREFIX)) };
}

export function faultOfTheLabels(labels: readonly string[]): string | undefined {
	try {
		readLabels(labels);
		return undefined;
	} catch (error) {
		return messageOf(error);
	}
}
