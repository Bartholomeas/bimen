import { hash, randomUUID } from "node:crypto";
import {
	closeSync,
	fstatSync,
	lstatSync,
	opendirSync,
	openSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { inPrivateRecord, OVER_FILE } from "../extension/record.ts";
import { FIXED_PROMPT_FILE } from "../extension/work-folder.ts";
import { fieldsOf } from "../github/api-json.ts";
import { CLEANUP_SCAFFOLD } from "./cleanup-closure.ts";
import { privateFolder } from "./private-inventory.ts";
import {
	type CleanupCandidate,
	type CleanupRun,
	type CleanupScope,
	digest,
	EXACT,
	endTime,
	fileIn,
	identity,
	MAX_RECORD_BYTES,
	MAX_RUNS,
	PROOF,
	PROOF_MS,
	Refusal,
	type Run,
	readRecord,
	records,
	refuse,
	row,
	runAt,
	SHA256,
	STATUS,
} from "./retirement-record.ts";
import { remoteProof } from "./retirement-remote.ts";
import { retirementTree } from "./retirement-tree.ts";
import type { RunFolder } from "./run-folder.ts";
import { workProcessPresence } from "./work-process.ts";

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

export function quarantined(folder: RunFolder) {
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

export function knownReason(error: unknown) {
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
