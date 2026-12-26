import { hash, randomUUID } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	fstatSync,
	lstatSync,
	opendirSync,
	openSync,
	readFileSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { inPrivateRecord, LOCAL_RUN_FILE, OVER_FILE, PUBLICATION_RECEIPT, RESULT_FILE } from "../extension/record.ts";
import { FIXED_PROMPT_FILE } from "../extension/work-folder.ts";
import { fieldsOf, readObject } from "../github/api-json.ts";
import { lockReference, NO_LOCK, shaOfLock } from "../github/claim.ts";
import { readComments } from "../github/comments.ts";
import { readHandoff } from "../github/handoff.ts";
import { hiddenDataIn } from "../github/hidden-line.ts";
import { parseRunId, readLabels, runId, sameName } from "../github/names.ts";
import { issueStateAndLabels } from "../github/read.ts";
import { runMarkOf } from "../github/run-mark.ts";
import { OUTCOMES_THAT_THE_LOOP_WRITES } from "../loop/world.ts";
import { FULL_COMMIT } from "./build.ts";
import { CLEANUP_CLOSURE, CLEANUP_SCAFFOLD } from "./cleanup-closure.ts";
import { REPOSITORY_NAME } from "./config.ts";
import { readDisk } from "./disk-reserve.ts";
import type { DockerCacheRow } from "./docker-cache.ts";
import type { E2eProject, E2eScope } from "./e2e-cleanup.ts";
import type { Exec } from "./exec.ts";
import { pinnedPrivateEntry, privateFolder } from "./private-inventory.ts";
import { workProcessPresence } from "./process.ts";
import { confirmsPublication, MOST_LOCAL_BYTES, publicationSource } from "./publication-receipt.ts";
import { checkoutProof } from "./retirement-git.ts";
import { retirementTree } from "./retirement-tree.ts";
import {
	type LocalRunFacts,
	localRunFrom,
	localRunText,
	matchesRunFolder,
	type RunFolder,
	runFolderOf,
} from "./run-folder.ts";
import type { Host } from "./tick-state.ts";

const EXACT = { bigint: true } as const;
const STATUS = "cleanup.json";
const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_RUNS = 10_000;
export const PROOF_MS = 15 * 60_000;
export const CANDIDATE = /^([A-Za-z0-9_.+-]{1,255}):(\d{1,15}\.[0-9a-f]{64})$/;
const PROOF = /^(\d{1,15})\.([0-9a-f]{64})$/;
const SHA256 = /^[a-f0-9]{64}$/;
const identity = (entry: BigIntStats) => `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;
const digest = (value: unknown) => hash("sha256", JSON.stringify(value));
const positiveInteger = (value: unknown): value is number =>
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
};
export type CleanupReport = {
	readonly version: 1;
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
	readonly root: string;
	readonly platform: string;
	readonly key: string;
	readonly now: () => number;
	readonly held: () => boolean;
	readonly host: (repository: string) => Host | undefined;
	readonly e2e?: E2eScope;
};
export type CleanupCandidate = { readonly id: string; readonly proof: string };

type Run = {
	readonly folder: RunFolder;
	readonly record: BigIntStats;
	readonly facts: LocalRunFacts;
	readonly role: string;
	readonly local: string;
	readonly localStamp: string;
};

class Refusal extends Error {}

function refuse(reason: string): never {
	throw new Refusal(reason);
}

function fileIn(dir: string, device: bigint, name: string, limit: number) {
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

function runAt(root: string, id: string): Run {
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

function row(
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

function readRecord(run: Run, name: string, limit: number) {
	return fileIn(run.folder.record, run.record.dev, name, limit);
}

function endTime(run: Run, now: () => number) {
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

function records(run: Run, id: string, mode: RecordMode) {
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
	const outcome = handoff.role === "builder" ? handoff.outcome : handoff.verdict;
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

const bounded =
	(exec: Exec): Exec =>
	(call) => {
		const result = exec({ ...call, timeoutMs: 5_000, onTimeout: { signal: "SIGKILL", name: "cleanup read" } });
		if (result.stderr || Buffer.byteLength(result.stdout) > 4 * 1024 * 1024) {
			refuse("remote");
		}
		return result;
	};

function authorizedEnd(gh: Exec, host: Host, { repository, issue, run, attempt }: LocalRunFacts) {
	let match: { mark: NonNullable<ReturnType<typeof runMarkOf>>; id: number } | undefined;
	for (const comment of readComments(gh, repository, issue)) {
		if (!sameName(comment.login, host.markAuthor)) {
			continue;
		}
		for (const line of comment.body.split("\n")) {
			const raw = hiddenDataIn("run", line);
			if (
				!raw ||
				(raw.run !== run &&
					raw.attempt !== attempt &&
					(typeof raw.run !== "string" || parseRunId(raw.run)?.attempt !== attempt))
			) {
				continue;
			}
			const mark = runMarkOf(line);
			if (
				match ||
				!mark ||
				(raw.publicationFailed !== undefined && raw.publicationFailed !== false) ||
				raw.commit !== mark.commit ||
				!positiveInteger(comment.id)
			) {
				refuse("end-marker");
			}
			match = { mark, id: comment.id };
		}
	}
	return match ?? refuse("end-marker");
}

function remoteProof(
	host: Host,
	run: Run,
	evidence: Pick<ReturnType<typeof records>, "endedAt" | "commentId" | "outcome">,
) {
	const { facts, role } = run;
	const { repository, issue } = facts;
	const gh = bounded(host.gh);
	const labels = readLabels(
		issueStateAndLabels(readObject(gh, `repos/${repository}/issues/${issue}`, "cleanup issue"), issue).labels,
	);
	if (labels.needsOwner || labels.stop) {
		refuse("issue-hold");
	}
	const match = authorizedEnd(gh, host, facts);
	if (
		(evidence.commentId !== undefined && match.id !== evidence.commentId) ||
		match.mark.run !== facts.run ||
		match.mark.role !== role ||
		match.mark.endedAt !== evidence.endedAt ||
		match.mark.publicationFailed ||
		match.mark.outcome !== evidence.outcome ||
		OUTCOMES_THAT_THE_LOOP_WRITES.includes(match.mark.outcome) ||
		(role === "builder"
			? match.mark.commit !== facts.pushed
			: match.mark.commit !== undefined && match.mark.commit !== facts.pushed)
	) {
		refuse("end-marker");
	}
	const checkout = checkoutProof(run.folder, host, facts.pushed);
	if (readIssueLock(host, issue) !== NO_LOCK) {
		refuse("issue-lock");
	}
	return digest([match, checkout]);
}

function readIssueLock(host: Host, issue: number) {
	const observe = bounded(host.git);
	const git: Exec = (call) => {
		const answer = observe({
			...call,
			inheritEnvironment: false,
			environment: {
				...call.environment,
				PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
				LC_ALL: "C",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_DIR: "/dev/null",
				GIT_ALLOW_PROTOCOL: host.cloneUrl.startsWith("https://") ? "https" : "file",
				GIT_TERMINAL_PROMPT: "0",
			},
		});
		if (answer.status === 0 && answer.stdout) {
			const [oid, ref, tail] = answer.stdout.split(/[\t\n]/);
			if (
				!oid ||
				!FULL_COMMIT.test(oid) ||
				ref !== lockReference(issue) ||
				tail !== "" ||
				answer.stdout !== `${oid}\t${ref}\n`
			) {
				refuse("remote");
			}
		}
		return answer;
	};
	return shaOfLock({ ...host.locks, remote: host.cloneUrl, folder: host.runsRoot, git }, issue);
}

function checkScaffold(
	run: Run,
	tree: { entries: ReadonlyMap<string, { kind: string }> },
	scaffold: string | undefined,
) {
	let files: Readonly<Record<string, unknown>> = {};
	if (scaffold !== undefined) {
		const entry = fieldsOf(JSON.parse(scaffold), CLEANUP_SCAFFOLD);
		if (entry.v !== 1) {
			refuse("invalid-scaffold");
		}
		files = fieldsOf(entry.files, CLEANUP_SCAFFOLD);
	}
	for (const [path, entry] of tree.entries) {
		if (path === "code" || path.startsWith("code/")) {
			continue;
		}
		if (entry.kind === "directory" && scaffold !== undefined) {
			continue;
		}
		if (
			entry.kind !== "file" ||
			path !== FIXED_PROMPT_FILE ||
			!Object.hasOwn(files, path) ||
			!SHA256.test(String(files[path]))
		) {
			refuse("unknown-work-data");
		}
		const file = fileIn(run.folder.work, run.record.dev, path, MAX_RECORD_BYTES);
		if (!file || hash("sha256", file.text) !== files[path]) {
			refuse("unknown-work-data");
		}
	}
}

function quarantined(folder: RunFolder) {
	const dir = opendirSync(folder.root);
	try {
		let remaining = MAX_RUNS;
		for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
			if (--remaining < 0) {
				refuse("inventory-limit");
			}
			if (entry.name.startsWith(".retiring-")) {
				return true;
			}
		}
		return false;
	} finally {
		dir.closeSync();
	}
}

function saveResult(run: Run, result: CleanupRun, now: number) {
	inPrivateRecord(run.folder.record, (record) => {
		const current = statSync(record, EXACT);
		if (identity(current) !== identity(run.record)) {
			refuse("changed");
		}
		const pending = join(record, `.cleanup-${randomUUID()}.tmp`);
		writeFileSync(
			pending,
			`${JSON.stringify({ v: 1, state: result.state, reason: result.reason, workBytes: result.workBytes, at: now })}\n`,
			{ flag: "wx", mode: 0o600 },
		);
		try {
			renameSync(pending, join(record, STATUS));
		} finally {
			if (lstatSync(pending, { throwIfNoEntry: false })) {
				unlinkSync(pending);
			}
		}
	});
}

function knownReason(error: unknown) {
	if (error instanceof Refusal) {
		return error.message;
	}
	const reason = error instanceof Error ? error.message : "";
	return ["git-unsafe", "dirty", "remote", "unrecoverable", "inventory-limit", "changed", "unsafe-tree"].includes(
		reason,
	)
		? reason
		: "unverified";
}

function retirementLease(run: Run, scope: CleanupScope, lock: string, apply: boolean) {
	const fd = apply ? openSync(lock, "wx", 0o600) : undefined;
	const entry = fd === undefined ? undefined : fstatSync(fd, EXACT);
	const actual = () => lstatSync(lock, { ...EXACT, throwIfNoEntry: false });
	const owns = () => {
		if (!scope.held() || identity(privateFolder(run.folder.record)) !== identity(run.record)) {
			return false;
		}
		const current = actual();
		return entry ? Boolean(current && current.nlink === 1n && identity(current) === identity(entry)) : !current;
	};
	const close = () => {
		if (fd !== undefined) {
			try {
				const current = actual();
				if (entry && current && identity(current) === identity(entry)) {
					unlinkSync(lock);
				}
			} finally {
				closeSync(fd);
			}
		}
	};
	return { owns, close };
}

function inspectWork(
	scope: CleanupScope,
	run: Run,
	id: string,
	mode: "preview" | "automatic" | CleanupCandidate,
	fresh: { legacy: boolean; expires: number; current: () => boolean; owns: () => boolean },
	inventoried: (bytes: string) => void,
): CleanupRun {
	const { folder, facts } = run;
	const { legacy, expires, current, owns } = fresh;
	const apply = mode !== "preview";
	const modeOfRecords = { platform: scope.platform, now: scope.now, legacy };
	const first = apply ? records(run, id, modeOfRecords) : undefined;
	const tree = retirementTree(folder);
	const bytes = String(tree.bytes);
	inventoried(bytes);
	const evidence = records(run, id, modeOfRecords);
	if (first && first.stamp !== evidence.stamp) {
		refuse("changed");
	}
	const host = scope.host(facts.repository);
	if (!host || host.repository !== facts.repository || host.runsRoot !== scope.root) {
		refuse("repository-unavailable");
	}
	const processesGone = () => workProcessPresence(folder.work, facts.pid, scope.platform) === "gone";
	if (!processesGone()) {
		refuse("process");
	}
	checkScaffold(run, tree, evidence.scaffold?.text);
	const remote = remoteProof(host, run, evidence);
	const fingerprint = `${expires}.${digest([scope.root, scope.key, legacy, expires, id, tree.stamp, evidence.stamp, facts.pushed, remote])}`;
	const sameRecords = () => records(runAt(scope.root, id), id, modeOfRecords).stamp === evidence.stamp;
	if (!current() || !owns() || !sameRecords() || (!apply && !tree.unchanged())) {
		refuse("changed");
	}
	if (!apply) {
		return { ...row(id, run, "eligible", "verified", bytes), proof: fingerprint };
	}
	if (typeof mode === "object" && fingerprint !== mode.proof) {
		refuse("proof-changed");
	}
	let reason = "changed";
	const guarded = (check: () => boolean) => {
		try {
			requireCurrent(current);
			return check();
		} catch (error) {
			reason = knownReason(error);
			return false;
		}
	};
	const outcome = tree.remove(
		owns,
		() => guarded(() => remoteProof(host, run, evidence) === remote),
		() =>
			guarded(() => {
				if (!processesGone()) {
					refuse("process");
				}
				return sameRecords() && requireCurrent(current);
			}),
	);
	return outcome === "changed" ? row(id, run, "blocked", reason, bytes) : row(id, run, outcome, outcome, bytes);
}

function requireCurrent(current: () => boolean) {
	if (!current()) {
		refuse("request-expired-or-lock-lost");
	}
	return true;
}

// A supplied proof compares observations; only fresh evidence and the held lease authorize detaching.
export function assessWork(
	scope: CleanupScope,
	id: string,
	legacy: boolean,
	mode: "preview" | "automatic" | CleanupCandidate,
	requestActive: () => boolean = () => true,
): CleanupRun {
	let run: Run | undefined;
	let bytes: string | null = null;
	let result: CleanupRun;
	const apply = mode !== "preview";
	try {
		run = runAt(scope.root, id);
		const { folder, facts } = run;
		const marker = readRecord(run, OVER_FILE, 25);
		if (!marker) {
			return row(id, run, "active", "not-over");
		}
		if (quarantined(folder)) {
			return row(id, run, "interrupted", "quarantined");
		}
		const proof = typeof mode === "object" ? PROOF.exec(mode.proof) : null;
		const expires = typeof mode === "object" ? Number(proof?.[1]) : scope.now() + PROOF_MS;
		const current = () => scope.held() && requestActive() && scope.now() < expires;
		if ((typeof mode === "object" && !proof) || !current()) {
			return row(id, run, "blocked", "request-expired-or-lock-lost");
		}
		const lock = join(folder.record, ".retirement");
		if (lstatSync(lock, { throwIfNoEntry: false })) {
			return row(id, run, "blocked", "retirement-busy");
		}
		if (!lstatSync(folder.work, { throwIfNoEntry: false })) {
			endTime(run, scope.now);
			return row(id, run, "absent", "no-work");
		}
		if (mode === "automatic" && !facts.cleanupWork) {
			return row(id, run, "unverified", "not-opted-in");
		}
		const lease = retirementLease(run, scope, lock, apply);
		try {
			result = inspectWork(scope, run, id, mode, { legacy, expires, current, owns: lease.owns }, (value) => {
				bytes = value;
			});
		} finally {
			lease.close();
		}
	} catch (error) {
		const reason = knownReason(error);
		result = row(
			id,
			run,
			["no-publication-proof", "legacy-excluded", "missing-record", "unverified"].includes(reason)
				? "unverified"
				: "blocked",
			reason,
			bytes,
		);
	}
	if (apply && run && scope.held()) {
		try {
			saveResult(run, result, scope.now());
		} catch {
			// The tree and quarantine remain the source of truth if the status cannot be published.
		}
	}
	return result;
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
	} catch {
		// A failed free-space probe is not a zero-byte disk.
	}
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

export function optedInRunIsOver(root: string, id: string) {
	try {
		const run = runAt(root, id);
		return (
			run.facts.cleanupWork &&
			Boolean(lstatSync(join(run.folder.record, OVER_FILE), { throwIfNoEntry: false })) &&
			Boolean(lstatSync(run.folder.work, { throwIfNoEntry: false }))
		);
	} catch {
		return false;
	}
}
