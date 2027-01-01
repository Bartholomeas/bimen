import { lstatSync } from "node:fs";
import { join } from "node:path";
import { type MergeEvidence, mergedRunPull } from "../github/merged-run-pull.ts";
import { dependencyReference } from "./dependency-reference.ts";
import {
	type ArtifactTarget,
	artifactKinds,
	artifactPath,
	artifactTarget,
	inspectArtifactTree,
	manualKinds,
} from "./incremental-cache.ts";
import { artifactCheckoutProof } from "./retirement-git.ts";
import { detachVerified, knownReason, quarantined, requireCurrent, retirementLease } from "./retirement-guard.ts";
import {
	type CleanupRun,
	type CleanupScope,
	type CleanupState,
	cleanupIds,
	digest,
	endTime,
	PROOF,
	PROOF_MS,
	type Run,
	refuse,
	row,
	runAt,
} from "./retirement-record.ts";
import type { RetirementTree } from "./retirement-tree.ts";
import type { Host } from "./tick-state.ts";
import { workProcessPresence } from "./work-process.ts";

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
