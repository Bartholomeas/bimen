import {
	callDocker,
	type Inventory,
	openDocker,
	type ParsedContainer,
	type ParsedNetwork,
	type ParsedVolume,
	readAll,
	sortedLabelEntries,
} from "./e2e-inventory.ts";
import {
	canonicalRegistration,
	type E2eRegistration,
	groupPresence,
	readRegistration,
	registrationMatches,
} from "./e2e-registration.ts";
import {
	belongsToProject,
	type Evaluation,
	ensureSameResources,
	ensureUnused,
	evaluate,
	type Snapshot,
	type SnapshotResources,
} from "./e2e-snapshot.ts";
import {
	activeReader,
	clockOf,
	currentRunAccepted,
	E2E_PROOF_MS,
	type E2eProject,
	type E2eScope,
	e2eNames,
	held,
	knownReason,
	MOST_DELETE_BYTES,
	PROOF,
	REASON,
	refuse,
	row,
} from "./e2e-state.ts";
import { saveStatus } from "./e2e-status.ts";
import type { Exec } from "./exec.ts";

function guardedCurrent(scope: E2eScope, active: () => boolean, expires: number): boolean {
	if (!held(scope) || !activeReader(active)) {
		return false;
	}
	const now = clockOf(scope);
	return now !== undefined && now < expires;
}

function validateProof(
	scope: E2eScope,
	proof: string,
): { readonly expires: number; readonly digest: string } | undefined {
	const parsed = PROOF.exec(proof);
	if (!parsed) {
		return undefined;
	}
	const expires = Number(parsed[1]);
	const digest = parsed[2];
	if (!Number.isSafeInteger(expires) || !digest) {
		return undefined;
	}
	const now = clockOf(scope);
	if (now === undefined || expires <= now || expires > now + E2E_PROOF_MS) {
		return undefined;
	}
	return { expires, digest };
}

type StepState = { started: boolean };

type StepResult = { readonly docker: Exec } | { readonly result: E2eProject };

function stepFailure(project: string, run: string, state: StepState, reason: string): StepResult {
	const normalized = REASON.test(reason) ? reason : "changed";
	return {
		result: row(
			project,
			run,
			state.started ? "interrupted" : "blocked",
			state.started && normalized === "request-expired-or-lock-lost" ? "lock-lost" : normalized,
		),
	};
}

type Resource = SnapshotResources[keyof SnapshotResources][number];

function verifyResource(current: ParsedContainer | ParsedNetwork | ParsedVolume | undefined, target: Resource): void {
	if (!current || current.name !== target.name) {
		refuse("changed");
	}
	if (target.kind === "volume" && (!("createdAt" in current) || current.createdAt !== target.createdAt)) {
		refuse("changed");
	}
	if (JSON.stringify(sortedLabelEntries(current.labels)) !== JSON.stringify(target.labels)) {
		refuse("changed");
	}
}

function verifyRemovalInventory(
	docker: Exec,
	project: string,
	snapshot: Snapshot,
	target: Resource,
	started: boolean,
): void {
	const inventory = readAll(docker);
	ensureSameResources(inventory, project, snapshot, !started);
	ensureUnused(inventory, snapshot);
	switch (target.kind) {
		case "container":
			verifyResource(
				inventory.containers.find((item) => item.id === target.id),
				target,
			);
			break;
		case "network":
			verifyResource(
				inventory.networks.find((item) => item.id === target.id),
				target,
			);
			break;
		case "volume":
			verifyResource(
				inventory.volumes.find((item) => item.name === target.name),
				target,
			);
			break;
	}
}

function verifyRemovalOwner(scope: E2eScope, project: string, expected: E2eRegistration): void {
	const reg = readRegistration(scope, project);
	if (!reg || canonicalRegistration(reg) !== canonicalRegistration(expected)) {
		refuse("changed");
	}
	if (!registrationMatches(scope, project, reg)) {
		refuse("registration-mismatch");
	}
	if (!currentRunAccepted(scope, reg.run)) {
		refuse("run-unverified");
	}
	const presence = groupPresence(reg);
	if (presence === "live") {
		refuse("process-live");
	}
	if (presence !== "gone") {
		refuse("process-unknown");
	}
}

function prepareStep(
	scope: E2eScope,
	project: string,
	snapshot: Snapshot,
	target: Resource,
	state: StepState,
	active: () => boolean,
	expires: number,
): StepResult {
	const current = () => (state.started ? held(scope) : guardedCurrent(scope, active, expires));
	try {
		if (!current()) {
			refuse("request-expired-or-lock-lost");
		}
		const docker = openDocker(scope);
		verifyRemovalInventory(docker, project, snapshot, target, state.started);
		verifyRemovalOwner(scope, project, snapshot.registration);
		if (!current()) {
			refuse("request-expired-or-lock-lost");
		}
		return { docker };
	} catch (error) {
		return stepFailure(project, snapshot.registration.run, state, knownReason(error));
	}
}

function removalArgs(target: Resource): string[] {
	switch (target.kind) {
		case "container":
			return ["rm", "-f", target.id];
		case "network":
			return ["network", "rm", target.id];
		case "volume":
			return ["volume", "rm", target.name];
	}
}

function removeProject(
	scope: E2eScope,
	project: string,
	snapshot: Snapshot,
	active: () => boolean,
	expires: number,
): E2eProject {
	const run = snapshot.registration.run;
	const state: StepState = { started: false };
	const interrupted = (reason: string): E2eProject =>
		row(project, run, "interrupted", REASON.test(reason) ? reason : "changed");
	const execute = (docker: Exec, argv: readonly string[]): string | undefined => {
		state.started = true;
		try {
			callDocker(docker, argv, MOST_DELETE_BYTES);
			return undefined;
		} catch (error) {
			return knownReason(error);
		}
	};
	for (const group of [snapshot.containers, snapshot.networks, snapshot.volumes]) {
		for (const target of group) {
			const ready = prepareStep(scope, project, snapshot, target, state, active, expires);
			if ("result" in ready) {
				return ready.result;
			}
			const failure = execute(ready.docker, removalArgs(target));
			if (failure) {
				return interrupted(failure);
			}
		}
	}
	if (!held(scope)) {
		return interrupted("lock-lost");
	}
	let inventory: Inventory;
	try {
		const docker = openDocker(scope);
		inventory = readAll(docker);
	} catch (error) {
		return interrupted(knownReason(error));
	}
	const remainingContainers = inventory.containers.filter((item) => belongsToProject(item.labels, project));
	const remainingNetworks = inventory.networks.filter((item) => belongsToProject(item.labels, project));
	const remainingVolumes = inventory.volumes.filter((item) => belongsToProject(item.labels, project));
	if (remainingContainers.length + remainingNetworks.length + remainingVolumes.length > 0) {
		const parts: string[] = [];
		if (remainingContainers.length > 0) {
			parts.push("containers");
		}
		if (remainingNetworks.length > 0) {
			parts.push("networks");
		}
		if (remainingVolumes.length > 0) {
			parts.push("volumes");
		}
		return interrupted(`remnants-${parts.join("-")}`);
	}
	return row(project, run, "removed", "removed");
}

export function assessE2e(
	scope: E2eScope,
	id: string,
	mode: "automatic" | { readonly proof: string },
	active?: () => boolean,
): E2eProject {
	const isAutomatic = mode === "automatic";
	const finish = (result: E2eProject): E2eProject => {
		try {
			saveStatus(scope, result);
		} catch {}
		return result;
	};
	if (isAutomatic && scope.pin.reapE2E !== true) {
		return row(id, null, "unverified", "not-opted-in");
	}
	const names = e2eNames(scope.pin.e2eRepository);
	if (!names) {
		return row(id, null, "blocked", "repository-not-configured");
	}
	if (!names.managed.test(id)) {
		return row(id, null, "blocked", names.legacy.test(id) ? "legacy-excluded" : "invalid-project-name");
	}
	if (!held(scope)) {
		return row(id, null, "blocked", "request-expired-or-lock-lost");
	}
	const now = clockOf(scope);
	if (now === undefined) {
		return row(id, null, "blocked", "request-expired-or-lock-lost");
	}
	let expires: number;
	let suppliedDigest: string | undefined;
	if (isAutomatic) {
		expires = now + E2E_PROOF_MS;
		if (!Number.isSafeInteger(expires)) {
			return row(id, null, "blocked", "request-expired-or-lock-lost");
		}
	} else {
		const parsed = validateProof(scope, mode.proof);
		if (!parsed) {
			return row(id, null, "blocked", "request-expired-or-lock-lost");
		}
		expires = parsed.expires;
		suppliedDigest = parsed.digest;
	}
	const requestActive = () => activeReader(active);
	if (!guardedCurrent(scope, requestActive, expires)) {
		return row(id, null, "blocked", "request-expired-or-lock-lost");
	}
	let initial: Evaluation;
	try {
		const docker = openDocker(scope);
		const inventory = readAll(docker);
		initial = evaluate(scope, id, inventory, expires, false);
	} catch (error) {
		return finish(row(id, null, "blocked", knownReason(error)));
	}
	if (initial.result.state !== "eligible") {
		return finish(initial.result);
	}
	if (!isAutomatic && initial.fingerprint !== suppliedDigest) {
		return finish(row(id, initial.result.run, "blocked", "proof-changed"));
	}
	const snapshot = initial.snapshot;
	if (!snapshot) {
		return finish(row(id, initial.result.run, "blocked", "changed"));
	}
	const result = removeProject(scope, id, snapshot, requestActive, expires);
	return finish(result);
}
