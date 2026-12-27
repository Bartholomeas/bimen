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
import { type MergeEvidence, mergedRunPull } from "../github/pull-requests.ts";
import { CLEANUP_SCAFFOLD } from "./cleanup-closure.ts";
import { dependencyReference } from "./dependency-reference.ts";
import {
	type ArtifactTarget,
	artifactKinds,
	artifactPath,
	artifactTarget,
	inspectArtifactTree,
	manualKinds,
} from "./incremental-cache.ts";
import { privateFolder } from "./private-inventory.ts";
import { artifactCheckoutProof } from "./retirement-git.ts";
import {
	type CleanupCandidate,
	type CleanupRun,
	type CleanupScope,
	type CleanupState,
	cleanupIds,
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
import { type RetirementTree, retirementTree } from "./retirement-tree.ts";
import type { RunFolder } from "./run-folder.ts";
import type { Host } from "./tick-state.ts";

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
			`${JSON.stringify({
				v: 1,
				state: result.state,
				reason: result.reason,
				workBytes: result.workBytes,
				at: now,
				archiveAfterMerge: result.state === "removed" && run.facts.cleanupWork,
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
	});
}

export function knownReason(error: unknown) {
	if (error instanceof Refusal) {
		return error.message;
	}
	const reason = error instanceof Error ? error.message : "";
	return [
		"git-unsafe",
		"dirty",
		"remote",
		"unrecoverable",
		"inventory-limit",
		"changed",
		"unsafe-tree",
		"artifact-tracked",
		"quarantined",
		"unknown-artifact-data",
		"unverified-cargo-cache",
		"missing-dependency-reference",
		"dependency-input-mismatch",
		"dependency-content-mismatch",
		"invalid-dependency-layout",
	].includes(reason)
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

function detachVerified(
	tree: RetirementTree,
	held: () => boolean,
	current: () => boolean,
	prepare: () => boolean,
	ready: (pin: { fd: number; path: string }) => boolean,
): [CleanupState, string] {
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
		held,
		() => guarded(prepare),
		(pin) => guarded(() => ready(pin) && requireCurrent(current)),
	);
	return outcome === "changed" ? ["blocked", reason] : [outcome, outcome];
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

type ObserveMerge = (host: Host, issue: number) => MergeEvidence | undefined;

function requiredArtifact(id: string) {
	const target = artifactTarget(id);
	if (!target) {
		refuse("invalid-artifact-request");
	}
	return target;
}

function artifactRow(
	id: string,
	target: ArtifactTarget,
	run: Run | undefined,
	state: CleanupState,
	reason: string,
	bytes: string | null = null,
	mergedPR?: number,
): CleanupRun {
	return {
		...row(id, run, state, reason, bytes),
		run: target.run,
		artifactPath: artifactPath(target.kind),
		...(mergedPR === undefined ? {} : { mergedPR }),
	};
}

export function artifactRefusal(id: string, reason: string): CleanupRun {
	return artifactRow(id, requiredArtifact(id), undefined, "blocked", reason);
}

function observeMerge(host: Host, issue: number) {
	try {
		return mergedRunPull(host.gh, host.repository, issue);
	} catch {
		refuse("merge-unverified");
	}
}

export function assessArtifact(
	scope: CleanupScope,
	id: string,
	proof: string,
	requestActive: () => boolean = () => true,
	manual = false,
) {
	const target = requiredArtifact(id);
	if (target.kind.startsWith("manual-") !== manual) {
		refuse("invalid-artifact-request");
	}
	return inspectArtifact(scope, id, target, requestActive, { proof });
}

export function removeManualArtifact(
	scope: CleanupScope,
	id: string,
	repository: string,
	requestActive: () => boolean = () => true,
) {
	const target = requiredArtifact(id);
	if (!target.kind.startsWith("manual-")) {
		refuse("invalid-artifact-request");
	}
	return inspectArtifact(scope, id, target, requestActive, { repository });
}

type ArtifactInspection =
	| { readonly proof: string }
	| { readonly repository: string }
	| { readonly run: Run; readonly observe: ObserveMerge };

function lockArtifactRun(run: Run, scope: CleanupScope, apply: boolean, manual: boolean) {
	const endStamp = digest(endTime(run, scope.now).overFile.stamp);
	const { folder, facts } = run;
	if (facts.pushing) {
		refuse("pending");
	}
	const host = manual ? undefined : scope.host(facts.repository);
	if (
		manual
			? !scope.manualRepositories?.includes(facts.repository)
			: !host || host.repository !== facts.repository || host.runsRoot !== scope.root
	) {
		refuse("repository-unavailable");
	}
	const lock = join(folder.record, ".retirement");
	if (lstatSync(lock, { throwIfNoEntry: false })) {
		refuse("retirement-busy");
	}
	return { host, endStamp, lease: retirementLease(run, scope, lock, apply) };
}

function inspectTarget(scope: CleanupScope, run: Run, target: ArtifactTarget) {
	const path = artifactPath(target.kind);
	const manual = target.kind.startsWith("manual-");
	const dependency =
		manual || path.endsWith("/incremental") ? undefined : dependencyReference(scope, run, target.kind, path);
	const inventory = inspectArtifactTree(run.folder, target.kind, dependency?.verify);
	const gitPath = path.startsWith("work/code/") ? path.slice("work/code/".length) : null;
	const git = (host: Host) => artifactCheckoutProof(run.folder, host, gitPath, dependency?.inputs());
	const verified = dependency ? "verified-dependency" : "verified-rust-cache";
	return { inventory, git, reason: manual ? "manual-risk" : verified };
}

function artifactEvidence(
	host: Host | undefined,
	issue: number,
	inspection: ArtifactInspection,
	git: (host: Host) => string,
) {
	if (!host) {
		return undefined;
	}
	const merge = ("run" in inspection ? inspection.observe : observeMerge)(host, issue);
	if (!merge) {
		refuse("no-verified-merge");
	}
	const checkout = git(host);
	return {
		mergedPR: merge.number,
		stamps: [checkout, merge.stamp],
		sameMerge: () => observeMerge(host, issue)?.stamp === merge.stamp,
		sameCheckout: () => git(host) === checkout,
	};
}

function checkArtifactPreview(manual: boolean, tree: RetirementTree, gone: () => boolean, current: () => boolean) {
	if (!gone()) {
		refuse("process");
	}
	if ((!manual && !tree.unchanged()) || !current()) {
		refuse("changed");
	}
}

function inspectArtifact(
	scope: CleanupScope,
	id: string,
	target: ArtifactTarget,
	requestActive: () => boolean,
	inspection: ArtifactInspection,
): CleanupRun {
	const apply = !("run" in inspection);
	const proof = "proof" in inspection ? inspection.proof : undefined;
	let run = apply ? undefined : inspection.run;
	let bytes: string | null = null;
	let mergedPR: number | undefined;
	const result = (state: CleanupState, reason: string) => artifactRow(id, target, run, state, reason, bytes, mergedPR);
	try {
		const expires = proof === undefined ? scope.now() + PROOF_MS : Number(PROOF.exec(proof)?.[1]);
		const current = () => requestActive() && scope.held() && scope.now() < expires;
		requireCurrent(current);
		run ??= runAt(scope.root, target.run);
		const { folder, facts, localStamp } = run;
		if ("repository" in inspection && inspection.repository !== facts.repository) {
			refuse("identity");
		}
		if (quarantined(folder)) {
			refuse("quarantined");
		}
		const manual = target.kind.startsWith("manual-");
		const { inventory, git, reason: verified } = inspectTarget(scope, run, target);
		if (!inventory) {
			return result("absent", "no-artifact");
		}
		bytes = String(inventory.tree.bytes);
		const { host, endStamp, lease } = lockArtifactRun(run, scope, apply, manual);
		try {
			const evidence = artifactEvidence(host, facts.issue, inspection, git);
			mergedPR = evidence?.mergedPR;
			const sameRecords = () => {
				const latest = runAt(scope.root, target.run);
				return latest.localStamp === localStamp && digest(endTime(latest, scope.now).overFile.stamp) === endStamp;
			};
			const gone = (pin?: { fd: number; path: string }) =>
				workProcessPresence(folder.work, facts.pid, scope.platform, pin) === "gone";
			const held = () => lease.owns() && inventory.current();
			const fingerprint = () =>
				`${expires}.${digest([
					manual ? "manual-artifact" : "artifact",
					scope.root,
					scope.key,
					expires,
					id,
					localStamp,
					endStamp,
					inventory.stamp,
					inventory.tree.stamp,
					...(evidence?.stamps ?? []),
				])}`;
			if (!apply) {
				checkArtifactPreview(manual, inventory.tree, gone, () => sameRecords() && held() && requireCurrent(current));
				return { ...result("eligible", verified), proof: fingerprint(), ...inventory.warnings };
			}
			if ("proof" in inspection && proof !== fingerprint()) {
				refuse("proof-changed");
			}
			const [state, reason] = detachVerified(
				inventory.tree,
				held,
				current,
				() => !evidence || evidence.sameMerge(),
				(pin) => {
					if (!inventory.recheck() || (evidence && !evidence.sameCheckout())) {
						refuse("proof-changed");
					}
					if (!gone(pin)) {
						refuse("process");
					}
					return sameRecords();
				},
			);
			return result(state, reason);
		} finally {
			lease.close();
		}
	} catch (error) {
		const reason = knownReason(error);
		const state = reason === "not-over" ? "active" : "blocked";
		return result(reason === "quarantined" ? "interrupted" : state, reason);
	}
}

export function artifactPreview(root: string, manual: boolean, previewRuns?: readonly string[]) {
	const listed = cleanupIds(root);
	// A client may only narrow the server's own inventory, never supply paths to runAt.
	const ids = previewRuns ? previewRuns.filter((id) => listed.includes(id)) : listed;
	let index = 0;
	const observations = new Map<string, MergeEvidence | Error | undefined>();
	const observe: ObserveMerge = (host, issue) => {
		const key = `${host.repository}#${issue}`;
		if (!observations.has(key)) {
			try {
				observations.set(key, observeMerge(host, issue));
			} catch (error) {
				if (!(error instanceof Error)) {
					throw error;
				}
				observations.set(key, error);
			}
		}
		const observation = observations.get(key);
		if (observation instanceof Error) {
			throw observation;
		}
		return observation;
	};
	return (scope: CleanupScope, results: CleanupRun[], active: () => boolean = () => true) => {
		requireCurrent(() => active() && scope.held());
		const runId = ids[index++];
		if (!runId) {
			return true;
		}
		let run: Run;
		try {
			run = runAt(root, runId);
		} catch {
			return index >= ids.length;
		}
		for (const kind of manual ? manualKinds : artifactKinds) {
			const id = `${kind}+${runId}`;
			const target = artifactTarget(id);
			if (!target) {
				continue;
			}
			const candidate = inspectArtifact(scope, id, target, active, { run, observe });
			if (candidate.state !== "absent") {
				results.push(candidate);
			}
		}
		return index >= ids.length;
	};
}
