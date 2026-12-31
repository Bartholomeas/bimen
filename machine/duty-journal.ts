import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../apps/api.ts";
import { type Environment, limenFoldersOf } from "../host/limen-home.ts";
import { replaceFile } from "./duty-file.ts";

export const DUTY_STATES = ["deciding", "answered", "for-owner", "failed", "closed"] as const;
export type DutyState = (typeof DUTY_STATES)[number];

export type Decision = {
	readonly id: number;
	readonly repository: string;
	readonly issue: number;
	readonly title: string;
	readonly link: string;
	readonly state: DutyState;
	readonly at: string;
	readonly question: string;
	readonly questionAt?: string;
	readonly answer: string | null;
	readonly reason: string | null;
	readonly touches: readonly string[];
	readonly by: "duty" | "owner" | null;
	readonly answerLink: string | null;
	readonly pullRequestLink?: string | null;
	readonly attempts: number;
};

export type CheckFailure = { readonly target: string | null; readonly reason: string; readonly since: string };
export type LastCheck = {
	readonly at: string;
	readonly problem: string | null;
	readonly failures: readonly CheckFailure[];
};

export type DutyPlaces = {
	readonly folder: string;
	readonly journal: string;
	readonly lastCheck: string;
	readonly questions: string;
	readonly log: string;
	readonly agent: string;
};

const OWNER_ONLY_FOLDER = 0o700;
const OWNER_ONLY_FILE = 0o600;

export function dutyPlacesOf(facts: { readonly home: string; readonly environment: Environment }): DutyPlaces {
	const { config, data } = limenFoldersOf(facts);
	const folder = join(data, "duty");
	return {
		folder,
		journal: join(folder, "journal.jsonl"),
		lastCheck: join(folder, "last-check.json"),
		questions: join(folder, "questions"),
		log: join(folder, "duty.log"),
		agent: join(config, "duty-agent"),
	};
}

const isDecision = (value: unknown): value is Decision =>
	isRecord(value) &&
	typeof value.id === "number" &&
	typeof value.repository === "string" &&
	typeof value.issue === "number" &&
	typeof value.attempts === "number" &&
	DUTY_STATES.some((state) => state === value.state);

function decisionOfLine(line: string, number: number, file: string): Decision {
	try {
		const value: unknown = JSON.parse(line);
		if (isDecision(value)) {
			return value;
		}
	} catch {}
	throw new Error(`${file}: line ${number} is not a decision of the duty agent.`);
}

export function readDecisions({ journal }: DutyPlaces): ReadonlyMap<number, Decision> {
	const newest = new Map<number, Decision>();
	if (!existsSync(journal)) {
		return newest;
	}
	for (const [index, line] of readFileSync(journal, "utf8").split("\n").entries()) {
		if (line) {
			const decision = decisionOfLine(line, index + 1, journal);
			newest.set(decision.id, decision);
		}
	}
	return newest;
}

export function appendDecision(places: DutyPlaces, decision: Decision): void {
	mkdirSync(places.folder, { recursive: true, mode: OWNER_ONLY_FOLDER });
	appendFileSync(places.journal, `${JSON.stringify(decision)}\n`, { mode: OWNER_ONLY_FILE });
}

export function writeLastCheck(places: DutyPlaces, check: LastCheck): void {
	mkdirSync(places.folder, { recursive: true, mode: OWNER_ONLY_FOLDER });
	replaceFile(places.lastCheck, `${JSON.stringify(check)}\n`);
}

export function readLastCheck({ lastCheck }: DutyPlaces): LastCheck | undefined {
	if (!existsSync(lastCheck)) {
		return undefined;
	}
	const { at, problem, failures } = JSON.parse(readFileSync(lastCheck, "utf8"));
	return {
		at: String(at),
		problem: typeof problem === "string" ? problem : null,
		failures: Array.isArray(failures) ? failures : [],
	};
}
