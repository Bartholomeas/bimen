import { hash, randomUUID } from "node:crypto";
import { lstatSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { inPrivateRecord, OVER_FILE, SESSION_FOLDER } from "../extension/record.ts";
import { FIXED_PROMPT_FILE, RUN_HOME_FOLDER, RUN_TEMP_FOLDER } from "../extension/work-folder.ts";
import { fieldsOf } from "../github/api-json.ts";
import { CLEANUP_SCAFFOLD } from "./cleanup-closure.ts";
import { detachVerified, knownReason, quarantined, requireCurrent, retirementLease } from "./retirement-guard.ts";
import {
	type CleanupCandidate,
	type CleanupRun,
	type CleanupScope,
	type CleanupState,
	digest,
	EXACT,
	endTime,
	fileIn,
	identity,
	MAX_RECORD_BYTES,
	PROOF,
	PROOF_MS,
	type Run,
	readRecord,
	readyForArchive,
	records,
	refuse,
	row,
	runAt,
	SHA256,
	STATUS,
} from "./retirement-record.ts";
import { remoteProof } from "./retirement-remote.ts";
import { type RetirementTree, retirementSubtree, retirementTree } from "./retirement-tree.ts";
import { RECORD_FOLDER } from "./run-folder.ts";
import { workProcessPresence } from "./work-process.ts";

export { artifactPreview, artifactRefusal, assessArtifact, removeManualArtifact } from "./retirement-artifact.ts";
export { knownReason, quarantined } from "./retirement-guard.ts";

const disposable = (path: string, name: string) => path === name || path.startsWith(`${name}/`);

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
		if (
			path === "code" ||
			path.startsWith("code/") ||
			disposable(path, RUN_HOME_FOLDER) ||
			disposable(path, RUN_TEMP_FOLDER)
		) {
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

function saveResult(run: Run, result: CleanupRun, now: number, archive = true) {
	return inPrivateRecord(run.folder.record, (record) => {
		const current = statSync(record, EXACT);
		if (identity(current) !== identity(run.record)) {
			refuse("changed");
		}
		const pending = join(record, `.cleanup-${randomUUID()}.tmp`);
		writeFileSync(
			pending,
			`${JSON.stringify({
				v: 1,
				state: result.state,
				reason: result.reason,
				workBytes: result.workBytes,
				at: now,
				archiveAfterMerge: archive && result.state === "removed" && run.facts.cleanupWork,
			})}\n`,
			{ flag: "wx", mode: 0o600 },
		);
		try {
			renameSync(pending, join(record, STATUS));
		} finally {
			if (lstatSync(pending, { throwIfNoEntry: false })) {
				unlinkSync(pending);
			}
		}
		return true;
	});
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
	const first = records(run, id, modeOfRecords);
	const tree = retirementTree(folder);
	const bytes = String(tree.bytes);
	inventoried(bytes);
	const evidence = records(run, id, modeOfRecords);
	if (first.stamp !== evidence.stamp) {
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
	const [state, reason] = detachVerified(
		tree,
		owns,
		current,
		() => remoteProof(host, run, evidence) === remote,
		() => {
			if (!processesGone()) {
				refuse("process");
			}
			return sameRecords();
		},
	);
	return row(id, run, state, reason, bytes);
}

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
		} catch {}
	}
	return result;
}

const DISCARD_AGE_MS = 2 * 60 * 60_000;

function discardClosure(run: Run, now: () => number) {
	const { over, overFile } = endTime(run, now);
	if (now() - over < DISCARD_AGE_MS) {
		refuse("too-recent");
	}
	if (run.facts.pushing) {
		refuse("pending");
	}
	return digest([identity(run.record), run.localStamp, overFile.stamp]);
}

function discardRecordTree(run: Run) {
	let hasSession = false;
	const tree = retirementSubtree(run.folder.root, RECORD_FOLDER, undefined, (_path, relative, info) => {
		if (
			relative.startsWith(`${SESSION_FOLDER}/`) &&
			relative.endsWith(".jsonl") &&
			info.isFile() &&
			info.nlink === 1n &&
			info.size > 0n
		) {
			hasSession = true;
		}
		return true;
	});
	for (const path of tree.entries.keys()) {
		if (basename(path).startsWith(".retiring-")) {
			refuse("quarantined");
		}
	}
	if (!hasSession) {
		refuse("missing-session");
	}
	return tree.stamp;
}

function allowedGitDirectory(lower: string, kind: string, gitDir: string, insideTemporary: boolean) {
	return kind === "directory" && (lower === gitDir || insideTemporary);
}

function linkedGitMetadata(lower: string, name: string, gitDir: string, temporaryCheckout: string) {
	if (name !== "worktrees" && name !== "commondir" && name !== "gitdir") {
		return false;
	}
	const parent = dirname(lower);
	return parent === gitDir || (lower.startsWith(`${temporaryCheckout}/`) && basename(parent) === ".git");
}

function checkDiscardTree(folder: Run["folder"], tree: RetirementTree) {
	const checkout = relative(folder.work, folder.code).toLowerCase();
	const gitDir = join(checkout, ".git");
	const temporaryCheckout = join(checkout, ".tmp");
	for (const [path, entry] of tree.entries) {
		const lower = path.toLowerCase();
		const name = basename(lower);
		if (name.startsWith(".retiring-")) {
			refuse("quarantined");
		}
		if (disposable(path, RUN_HOME_FOLDER) || disposable(path, RUN_TEMP_FOLDER)) {
			continue;
		}
		if (lower === checkout && entry.kind === "symlink") {
			refuse("unsafe-tree");
		}
		const insideTemporary = lower.startsWith(`${temporaryCheckout}/`);
		if (name === ".git") {
			if (!allowedGitDirectory(lower, entry.kind, gitDir, insideTemporary)) {
				refuse("git-unsafe");
			}
			continue;
		}
		if (linkedGitMetadata(lower, name, gitDir, temporaryCheckout)) {
			refuse("git-unsafe");
		}
	}
}

function discardFailureState(reason: string): CleanupState {
	if (reason === "quarantined") {
		return "interrupted";
	}
	return reason === "not-over" ? "active" : "blocked";
}

export function discardWork(
	scope: CleanupScope,
	id: string,
	repository: string,
	active: () => boolean = () => true,
): CleanupRun {
	let run: Run | undefined;
	let bytes: string | null = null;
	const current = () => scope.held() && active();
	try {
		requireCurrent(current);
		run = runAt(scope.root, id);
		const { folder, facts } = run;
		if (facts.repository !== repository) {
			refuse("identity");
		}
		if (!scope.manualRepositories?.includes(repository)) {
			refuse("repository-unavailable");
		}
		const closure = discardClosure(run, scope.now);
		if (quarantined(folder)) {
			refuse("quarantined");
		}
		const lock = join(folder.record, ".retirement");
		if (lstatSync(lock, { throwIfNoEntry: false })) {
			refuse("retirement-busy");
		}
		if (!lstatSync(folder.work, { throwIfNoEntry: false })) {
			return row(id, run, "absent", "no-work");
		}
		const lease = retirementLease(run, scope, lock, true);
		try {
			const tree = retirementTree(folder);
			bytes = String(tree.bytes);
			checkDiscardTree(folder, tree);
			const gone = () => workProcessPresence(folder.work, facts.pid, scope.platform) === "gone";
			const retained = discardRecordTree(run);
			if (!gone()) {
				refuse("process");
			}
			const [state, reason] = detachVerified(
				tree,
				lease.owns,
				current,
				() => true,
				() => {
					if (!gone()) {
						refuse("process");
					}
					if (quarantined(folder)) {
						refuse("quarantined");
					}
					const latest = runAt(scope.root, id);
					if (discardClosure(latest, scope.now) !== closure || discardRecordTree(latest) !== retained) {
						return false;
					}
					return (
						!readyForArchive(latest) ||
						saveResult(latest, row(id, latest, "blocked", "changed", bytes), scope.now(), false) === true
					);
				},
			);
			const result = row(id, run, state, state === "removed" ? "discarded" : reason, bytes);
			if ((state === "removed" || state === "interrupted") && lease.owns()) {
				try {
					saveResult(run, result, scope.now(), false);
				} catch {}
			}
			return result;
		} finally {
			lease.close();
		}
	} catch (error) {
		const reason = knownReason(error);
		return row(id, run, discardFailureState(reason), reason, bytes);
	}
}
