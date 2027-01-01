import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { tuiPath } from "../bin/tui.ts";
import { inPrivateRecord, saveOnce } from "../extension/record.ts";
import { mergedRunPull } from "../github/merged-run-pull.ts";
import { execOf } from "./exec.ts";
import { privateFolder } from "./private-inventory.ts";
import {
	type CleanupScope,
	fileIn,
	MAX_RECORD_BYTES,
	type Run,
	readyForArchive,
	records,
	runAt,
} from "./retirement-record.ts";
import { publicationProof } from "./retirement-remote.ts";
import { retirementSubtree } from "./retirement-tree.ts";
import { workProcessPresence } from "./work-process.ts";

const HOUR = 60 * 60_000;
export const MERGE_RETENTION_MS = 72 * HOUR;

function archive(root: string, id: string, run: Run, home: string) {
	const answer = execOf(
		tuiPath(home),
		10_000,
	)({
		argv: ["--analytics-run", run.folder.root],
		inheritEnvironment: false,
	});
	if (answer.status !== 0 || answer.stderr || Buffer.byteLength(answer.stdout) > MAX_RECORD_BYTES) {
		throw Error("analytics-unavailable");
	}
	const report = JSON.parse(answer.stdout);
	const row = report.runs?.[0];
	const { facts } = run;
	if (
		report.version !== 2 ||
		report.complete !== true ||
		report.runs?.length !== 1 ||
		row.repo !== facts.repository ||
		row.run !== facts.run ||
		row.issue !== facts.issue ||
		row.attempt !== facts.attempt ||
		row.role !== run.role ||
		Date.parse(row.started) !== facts.started ||
		row.head !== facts.pushed ||
		row.usage !== "complete" ||
		!Array.isArray(row.models) ||
		!row.models.length
	) {
		throw Error("analytics-mismatch");
	}
	const folder = join(root, ".analytics");
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	const original = privateFolder(folder);
	const name = `${id}.json`;
	inPrivateRecord(folder, (dir) => saveOnce(dir, [name], answer.stdout, true));
	return () => {
		const current = privateFolder(folder);
		return (
			current.dev === original.dev &&
			current.ino === original.ino &&
			fileIn(folder, original.dev, name, MAX_RECORD_BYTES)?.text === answer.stdout
		);
	};
}

export function expireMergedRun(
	scope: CleanupScope,
	id: string,
	home: string,
	active: () => boolean,
	print: (line: string) => void,
): number | undefined {
	const held = () => scope.held() && active();
	const retry = scope.now() + 6 * HOUR;
	try {
		const run = runAt(scope.root, id);
		const { facts, folder } = run;
		if (!facts.cleanupWork || !readyForArchive(run) || !held()) {
			return undefined;
		}
		const mode = { platform: scope.platform, now: scope.now, legacy: false };
		const evidence = records(run, id, mode);
		const earliest = facts.started + MERGE_RETENTION_MS;
		if (scope.now() < earliest) {
			return earliest;
		}
		const host = scope.host(facts.repository);
		if (!host || host.repository !== facts.repository || host.runsRoot !== scope.root) {
			return retry;
		}
		const merge = mergedRunPull(host.gh, facts.repository, facts.specification ?? facts.issue, {
			pushed: facts.pushed,
			targetBranch: facts.targetBranch,
			pullRequest: facts.review?.pullRequest,
		});
		if (!merge || merge.mergedAt + 999 < facts.started) {
			return retry;
		}
		const due = merge.mergedAt + MERGE_RETENTION_MS;
		if (scope.now() < due) {
			return due;
		}
		const tree = retirementSubtree(
			scope.root,
			id,
			undefined,
			(_path, relative, info) =>
				(relative === "record" && info.isDirectory()) ||
				(relative.startsWith("record/") && relative !== "record/.retirement" && !info.isSymbolicLink()),
		);
		if (records(runAt(scope.root, id), id, mode).stamp !== evidence.stamp) {
			return retry;
		}
		if (!held() || workProcessPresence(folder.root, facts.pid, scope.platform) !== "gone") {
			return retry;
		}
		const saved = archive(scope.root, id, run, home);
		const result = tree.remove(
			held,
			() => {
				publicationProof(host, run, evidence);
				return saved();
			},
			() => workProcessPresence(folder.root, facts.pid, scope.platform) === "gone" && saved(),
		);
		if (result === "changed") {
			return retry;
		}
		print(`Cleanup: ${id} ${result} after merge #${merge.number}.`);
		return undefined;
	} catch {
		print(`Cleanup: retained ${id}; could not verify merge, publication or analytics.`);
		return retry;
	}
}
