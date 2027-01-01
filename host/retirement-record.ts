import { hash } from "node:crypto";
import { type BigIntStats, lstatSync, opendirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LOCAL_RUN_FILE, OVER_FILE, PUBLICATION_RECEIPT, RESULT_FILE } from "../extension/record.ts";
import { fieldsOf } from "../github/api-json.ts";
import { readHandoff } from "../github/handoff.ts";
import { parseRunId, runId } from "../github/names.ts";
import { FULL_COMMIT } from "./build.ts";
import { CLEANUP_CLOSURE, CLEANUP_SCAFFOLD } from "./cleanup-closure.ts";
import { REPOSITORY_NAME } from "./config.ts";
import { readDisk } from "./disk-reserve.ts";
import type { DockerCacheRow } from "./docker-cache-state.ts";
import type { E2eProject, E2eScope } from "./e2e-state.ts";
import { pinnedPrivateEntry, privateFolder } from "./private-inventory.ts";
import { confirmsPublication, publicationSource } from "./publication-receipt.ts";
import { knownReason, quarantined } from "./retirement.ts";
import {
	type LocalRunFacts,
	localRunFrom,
	localRunText,
	MOST_LOCAL_BYTES,
	matchesRunFolder,
	type RunFolder,
	runFolderOf,
} from "./run-folder.ts";
import type { Host } from "./tick-state.ts";

export const EXACT = { bigint: true } as const;

export const STATUS = "cleanup.json";

export const MAX_RECORD_BYTES = 1024 * 1024;

export const MAX_RUNS = 10_000;

export const PROOF_MS = 15 * 60_000;

export const CANDIDATE = /^([A-Za-z0-9_.+-]{1,255}):(\d{1,15}\.[0-9a-f]{64})$/;

export const PROOF = /^(\d{1,15})\.([0-9a-f]{64})$/;

export const SHA256 = /^[a-f0-9]{64}$/;

export const identity = (entry: BigIntStats) => `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;

export const digest = (value: unknown) => hash("sha256", JSON.stringify(value));

export const positiveInteger = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export type CleanupState = "active" | "unverified" | "blocked" | "eligible" | "removed" | "absent" | "interrupted";

export type CleanupRun = {
	readonly id: string;
	readonly repository: string | null;
	readonly issue: number | null;
	readonly attempt: number | null;
	readonly role: string | null;
	readonly state: CleanupState;
	readonly reason: string;
	readonly workBytes: string | null;
	readonly proof?: string;
	readonly run?: string;
	readonly artifactPath?: string;
	readonly mergedPR?: number;
	readonly nestedGit?: boolean;
};

export type CleanupReport = {
	readonly version: 1;
	readonly kind?: "artifacts" | "manual";
	readonly dependencyVerification?: 1;

	readonly availableBytes: string | null;
	readonly runs: readonly CleanupRun[];
	readonly docker?: {
		readonly context: string;
		readonly projects: readonly E2eProject[];
		readonly cache?: readonly DockerCacheRow[];
		readonly inventoryError?: string;
	};
};

export type CleanupScope = {
	readonly referenceRoot?: string;
	readonly root: string;
	readonly platform: string;
	readonly key: string;
	readonly now: () => number;
	readonly held: () => boolean;
	readonly host: (repository: string) => Host | undefined;
	readonly manualRepositories?: readonly string[];
	readonly e2e?: E2eScope;
};

export type CleanupCandidate = { readonly id: string; readonly proof: string };

export type Run = {
	readonly folder: RunFolder;
	readonly record: BigIntStats;
	readonly facts: LocalRunFacts;
	readonly role: string;
	readonly local: string;
	readonly localStamp: string;
};

export class Refusal extends Error {}

export function refuse(reason: string): never {
	throw new Refusal(reason);
}

export function fileIn(dir: string, device: bigint, name: string, limit: number) {
	const path = join(dir, name);
	const info = lstatSync(path, { ...EXACT, throwIfNoEntry: false });
	if (!info) {
		return undefined;
	}
	if (!info.isFile() || info.nlink !== 1n || info.size > limit || info.dev !== device) {
		refuse("unsafe-record");
	}
	let text = "";
	pinnedPrivateEntry(path, info, (fd) => {
		text = readFileSync(fd, { encoding: "utf8", flag: "r" });
		if (Buffer.byteLength(text) !== Number(info.size)) {
			refuse("unsafe-record");
		}
	});
	return { text, info, stamp: [text, identity(info), String(info.ctimeNs)] };
}

export function runAt(root: string, id: string): Run {
	if (!/^[A-Za-z0-9_.+-]{1,255}$/.test(id) || id.startsWith(".")) {
		refuse("identity");
	}
	const folder = runFolderOf(root, id);
	const device = privateFolder(root).dev;
	const record = privateFolder(folder.record);
	if (privateFolder(folder.root).dev !== device || record.dev !== device) {
		refuse("identity");
	}
	const entry = fileIn(folder.record, device, LOCAL_RUN_FILE, MOST_LOCAL_BYTES);
	if (!entry) {
		refuse("missing-record");
	}
	const facts = localRunFrom(entry.text, LOCAL_RUN_FILE);
	const parsed = parseRunId(facts.run);
	if (
		!parsed ||
		!REPOSITORY_NAME.test(facts.repository) ||
		!matchesRunFolder(id, facts) ||
		parsed.repository !== facts.repository.split("/")[1] ||
		parsed.issue !== facts.issue ||
		parsed.attempt !== facts.attempt ||
		runId(parsed) !== facts.run ||
		![facts.issue, facts.attempt, facts.pid, facts.started].every(positiveInteger) ||
		(parsed.role === "reviewer") !== Boolean(facts.review) ||
		(facts.review && (!FULL_COMMIT.test(facts.review.commit) || facts.review.commit !== facts.pushed))
	) {
		refuse("identity");
	}
	return { folder, record, facts, role: parsed.role, local: entry.text, localStamp: digest(entry.stamp) };
}

export function cleanupRunRepository(root: string, id: string): string | undefined {
	try {
		return runAt(root, id).facts.repository;
	} catch {
		return undefined;
	}
}

export function row(
	id: string,
	run: Run | undefined,
	state: CleanupState,
	reason: string,
	bytes: string | null = null,
): CleanupRun {
	return {
		id,
		repository: run?.facts.repository ?? null,
		issue: run?.facts.issue ?? null,
		attempt: run?.facts.attempt ?? null,
		role: run?.role ?? null,
		state,
		reason,
		workBytes: bytes,
	};
}

export function readRecord(run: Run, name: string, limit: number) {
	return fileIn(run.folder.record, run.record.dev, name, limit);
}

export function endTime(run: Run, now: () => number) {
	const overFile = readRecord(run, OVER_FILE, 25);
	if (!overFile) {
		refuse("not-over");
	}
	const over = Date.parse(overFile.text.trim());
	if (
		!positiveInteger(over) ||
		over > now() ||
		over < run.facts.started ||
		overFile.text !== `${new Date(over).toISOString()}\n`
	) {
		refuse("invalid-over");
	}
	return { overFile, over };
}

type RecordMode = { platform: string; now: () => number; legacy: boolean };

function publicationEvidence(run: Run, id: string, { platform, legacy }: RecordMode, over: number) {
	const { facts, role, folder } = run;
	const closure = readRecord(run, CLEANUP_CLOSURE, 8192);
	if (closure) {
		const entry = fieldsOf(JSON.parse(closure.text), CLEANUP_CLOSURE);
		if (
			entry.v !== 1 ||
			entry.id !== id ||
			entry.repository !== facts.repository ||
			entry.issue !== facts.issue ||
			entry.run !== facts.run ||
			entry.attempt !== facts.attempt ||
			entry.started !== facts.started ||
			entry.role !== role ||
			entry.head !== facts.pushed ||
			entry.platform !== platform ||
			!positiveInteger(entry.endedAt) ||
			!positiveInteger(entry.completedAt) ||
			entry.completedAt < entry.endedAt ||
			entry.completedAt > over ||
			!positiveInteger(entry.commentId)
		) {
			refuse("invalid-closure");
		}
		return { endedAt: entry.endedAt, commentId: entry.commentId, closureStamp: closure.stamp };
	}
	const receipt = readRecord(run, PUBLICATION_RECEIPT, 128);
	if (!receipt) {
		refuse("no-publication-proof");
	}
	if (!legacy) {
		refuse("legacy-excluded");
	}
	const source = publicationSource(folder);
	const sandboxMatches =
		(platform === "darwin" && facts.sandbox === "sandbox-exec") || (platform === "linux" && facts.sandbox === "bwrap");
	if (
		!source ||
		role !== "builder" ||
		!sandboxMatches ||
		!facts.branchOnRemote ||
		localRunText(facts) !== run.local ||
		!confirmsPublication(receipt, source, run.local, facts.started, over)
	) {
		refuse("invalid-receipt");
	}
	return { endedAt: Number(receipt.text.split(" ")[1]), commentId: undefined, closureStamp: [receipt.stamp, source] };
}

export function records(run: Run, id: string, mode: RecordMode) {
	const { over, overFile } = endTime(run, mode.now);
	const { facts, role } = run;
	if (facts.pushing) {
		refuse("pending");
	}
	if (!FULL_COMMIT.test(facts.base) || !FULL_COMMIT.test(facts.pushed)) {
		refuse("identity");
	}
	const result = readRecord(run, RESULT_FILE, MAX_RECORD_BYTES);
	const handoff = result && readHandoff(result.text);
	if (!handoff || handoff.role !== role) {
		refuse("handoff");
	}
	const outcome = handoff.role === "reviewer" ? handoff.verdict : handoff.outcome;
	const { endedAt, commentId, closureStamp } = publicationEvidence(run, id, mode, over);
	if (facts.started > endedAt || endedAt > over) {
		refuse("invalid-closure");
	}
	const scaffold = facts.cleanupWork ? readRecord(run, CLEANUP_SCAFFOLD, MAX_RECORD_BYTES) : undefined;
	if (facts.cleanupWork && (facts.cleanupPlatform !== mode.platform || !scaffold)) {
		refuse("invalid-scaffold");
	}
	return {
		endedAt,
		commentId,
		outcome,
		stamp: digest([identity(run.record), run.localStamp, closureStamp, overFile.stamp, result.stamp, scaffold?.stamp]),
		scaffold,
	};
}

export function cleanupIds(root: string): string[] {
	privateFolder(root);
	const dir = opendirSync(root);
	try {
		const ids: string[] = [];
		let remaining = MAX_RUNS;
		for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
			if (--remaining < 0) {
				refuse("inventory-limit");
			}
			if (!entry.name.startsWith(".") && (entry.isDirectory() || parseRunId(entry.name))) {
				ids.push(entry.name);
			}
		}
		return ids.sort();
	} finally {
		dir.closeSync();
	}
}

export function cleanupReport(
	root: string,
	runs: readonly CleanupRun[],
	docker?: CleanupReport["docker"],
): CleanupReport {
	let availableBytes: string | null = null;
	try {
		availableBytes = String(readDisk(root).available);
	} catch {}
	return { version: 1, availableBytes, runs, ...(docker ? { docker } : {}) };
}

export function cleanupStatus(root: string): CleanupReport {
	return cleanupReport(
		root,
		cleanupIds(root).map((id) => {
			let run: Run | undefined;
			try {
				run = runAt(root, id);
				if (quarantined(run.folder)) {
					return row(id, run, "interrupted", "quarantined");
				}
				if (!readRecord(run, OVER_FILE, 25)) {
					return row(id, run, "active", "not-over");
				}
				const last = readRecord(run, STATUS, 4096);
				if (last) {
					const { v, state, reason, workBytes } = fieldsOf(JSON.parse(last.text), STATUS);
					if (
						v === 1 &&
						(state === "blocked" || state === "unverified" || state === "removed" || state === "interrupted") &&
						typeof reason === "string" &&
						/^[a-z-]+$/.test(reason) &&
						(workBytes === null || (typeof workBytes === "string" && /^\d+$/.test(workBytes)))
					) {
						return row(id, run, state, reason, workBytes);
					}
				}
				return row(id, run, "unverified", "not-previewed");
			} catch (error) {
				return row(id, run, "unverified", knownReason(error));
			}
		}),
	);
}

export function readyForArchive(run: Run) {
	const status = readRecord(run, STATUS, 4096);
	if (!status) {
		return false;
	}
	const saved = fieldsOf(JSON.parse(status.text), STATUS);
	return saved.v === 1 && saved.state === "removed" && saved.archiveAfterMerge === true;
}

export function optedInRunIsOver(root: string, id: string) {
	try {
		const run = runAt(root, id);
		return (
			run.facts.cleanupWork &&
			Boolean(lstatSync(join(run.folder.record, OVER_FILE), { throwIfNoEntry: false })) &&
			(Boolean(lstatSync(run.folder.work, { throwIfNoEntry: false })) || readyForArchive(run))
		);
	} catch {
		return false;
	}
}
