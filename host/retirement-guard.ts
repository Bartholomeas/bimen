import { closeSync, fstatSync, lstatSync, opendirSync, openSync, unlinkSync } from "node:fs";
import { privateFolder } from "./private-inventory.ts";
import {
	type CleanupScope,
	type CleanupState,
	EXACT,
	identity,
	MAX_RUNS,
	Refusal,
	type Run,
	refuse,
} from "./retirement-record.ts";
import type { RetirementTree } from "./retirement-tree.ts";
import type { RunFolder } from "./run-folder.ts";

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

export function retirementLease(run: Run, scope: CleanupScope, lock: string, apply: boolean) {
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

export function detachVerified(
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

export function requireCurrent(current: () => boolean) {
	if (!current()) {
		refuse("request-expired-or-lock-lost");
	}
	return true;
}
