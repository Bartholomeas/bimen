import { lstatSync } from "node:fs";
import { createConnection } from "node:net";
import { Worker } from "node:worker_threads";
import {
	artifactMode,
	type CleanupReply,
	type CleanupRequest,
	checkSocketDir,
	cleanupApplies,
	cleanupSocketPath,
	type Handshake,
	MAX_REPLY_BYTES,
	manualMode,
	REQUEST_MS,
} from "./cleanup-protocol.ts";
import { previewDockerCache } from "./docker-cache.ts";
import { assessE2e } from "./e2e-cleanup.ts";
import { e2eProjects } from "./e2e-snapshot.ts";
import type { E2eProject } from "./e2e-state.ts";
import {
	artifactPreview,
	artifactRefusal,
	assessArtifact,
	assessWork,
	discardWork,
	removeManualArtifact,
} from "./retirement.ts";
import {
	type CleanupReport,
	type CleanupRun,
	type CleanupScope,
	cleanupIds,
	cleanupReport,
} from "./retirement-record.ts";

type Job = {
	readonly request: CleanupRequest;
	readonly id: number;
	readonly live: Int32Array;
	readonly deadline: number;
	readonly scope: string;
};
type Pending = Job & {
	readonly results: CleanupRun[];
	readonly projects: E2eProject[];
	preview?: ReturnType<typeof artifactPreview>;
};

const projectRefusal = (id: string, reason: string): E2eProject => ({ id, run: null, state: "blocked", reason });

function resultReport(
	scope: CleanupScope,
	results: readonly CleanupRun[],
	projects: readonly E2eProject[],
	mode: CleanupRequest["mode"],
): CleanupReport {
	if (manualMode(mode)) {
		return { ...cleanupReport(scope.root, results), kind: "manual" };
	}
	if (artifactMode(mode)) {
		return { ...cleanupReport(scope.root, results), kind: "artifacts", dependencyVerification: 1 };
	}
	return cleanupReport(
		scope.root,
		results,
		scope.e2e && mode !== "discard-work" ? { context: scope.e2e.pin.context, projects } : undefined,
	);
}

function stopApply(scope: CleanupScope, { request, results, projects }: Pending, reason: string): CleanupReport {
	for (const { id } of request.candidates.slice(results.length)) {
		if (artifactMode(request.mode)) {
			results.push(artifactRefusal(id, reason));
			continue;
		}
		results.push({
			id,
			repository: null,
			issue: null,
			role: null,
			attempt: null,
			workBytes: null,
			state: "blocked",
			reason,
		});
	}
	for (const { id } of request.e2eCandidates?.slice(projects.length) ?? []) {
		projects.push(projectRefusal(id, reason));
	}
	return resultReport(scope, results, projects, request.mode);
}

function assertConfigured(scope: CleanupScope, request: CleanupRequest) {
	if (request.e2eCandidates?.length && !scope.e2e) {
		throw Error("docker-not-configured");
	}
}

function applyCandidate(
	scope: CleanupScope,
	mode: CleanupRequest["mode"],
	legacy: boolean,
	candidate: CleanupRequest["candidates"][number],
	active?: () => boolean,
) {
	if ("repository" in candidate) {
		return mode === "discard-work"
			? discardWork(scope, candidate.id, candidate.repository, active)
			: removeManualArtifact(scope, candidate.id, candidate.repository, active);
	}
	return artifactMode(mode)
		? assessArtifact(scope, candidate.id, candidate.proof, active, manualMode(mode))
		: assessWork(scope, candidate.id, legacy, candidate, active);
}

export function performCleanup(scope: CleanupScope, request: CleanupRequest, active?: () => boolean): CleanupReport {
	assertConfigured(scope, request);
	if (artifactMode(request.mode)) {
		const manual = manualMode(request.mode);
		if (cleanupApplies(request.mode)) {
			const rows = request.candidates.map((candidate) =>
				applyCandidate(scope, request.mode, request.legacy, candidate, active),
			);
			return resultReport(scope, rows, [], request.mode);
		}
		const rows: CleanupRun[] = [];
		const next = artifactPreview(scope.root, manual, request.previewRuns);
		let complete: boolean;
		do {
			complete = next(scope, rows, active);
		} while (!complete);
		return resultReport(scope, rows, [], request.mode);
	}
	const apply = cleanupApplies(request.mode);
	const runs = apply
		? request.candidates.map((candidate) => applyCandidate(scope, request.mode, request.legacy, candidate, active))
		: cleanupIds(scope.root).map((id) => assessWork(scope, id, request.legacy, "preview", active));
	const e2e = scope.e2e;
	if (!e2e) {
		return resultReport(scope, runs, [], request.mode);
	}
	if (apply) {
		return resultReport(
			scope,
			runs,
			(request.e2eCandidates ?? []).map((candidate) => assessE2e(e2e, candidate.id, candidate, active)),
			request.mode,
		);
	}
	const inventory =
		active?.() === false
			? { projects: [], inventoryError: "request-expired-or-lock-lost" }
			: e2eProjects(e2e, request.legacy);
	return cleanupReport(scope.root, runs, {
		context: e2e.pin.context,
		...inventory,
		cache: previewDockerCache(e2e, active),
	});
}

function stoppedRequest(requestScope: string, scope: string, active: () => boolean, held: () => boolean) {
	if (requestScope !== scope) {
		return "incompatible-watch-scope-or-generation";
	}
	return active() && held() ? undefined : "request-expired-or-lock-lost";
}

function stepApply(scope: CleanupScope, { request, results, projects }: Pending, active: () => boolean) {
	assertConfigured(scope, request);
	const candidate = request.candidates[results.length];
	const e2e = request.e2eCandidates ?? [];
	const next = e2e[projects.length];
	if (candidate) {
		results.push(applyCandidate(scope, request.mode, request.legacy, candidate, active));
	} else if (next && scope.e2e) {
		projects.push(assessE2e(scope.e2e, next.id, next, active));
	}
	return results.length === request.candidates.length && projects.length === e2e.length
		? resultReport(scope, results, projects, request.mode)
		: undefined;
}

function stepRequest(scope: CleanupScope, pending: Pending, active: () => boolean) {
	const { request, results } = pending;
	if (request.mode === "manual-preview") {
		pending.preview ??= artifactPreview(scope.root, true, request.previewRuns);
		return pending.preview(scope, results, active) ? resultReport(scope, results, [], request.mode) : undefined;
	}
	return cleanupApplies(request.mode) ? stepApply(scope, pending, active) : performCleanup(scope, request, active);
}

export function watchCleanupControl(
	handshake: Handshake,
	held: () => boolean,
	wake: () => void,
	print: (line: string) => void,
) {
	let worker: Worker | undefined;
	let pending: Pending | undefined;
	let advertisedScope = handshake.scope;
	const operator = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
	try {
		cleanupSocketPath(handshake.root);
		worker = new Worker(new URL("./cleanup-socket-worker.ts", import.meta.url), {
			workerData: { handshake, operator },
		});
		worker.on("message", (message: Job | { ready: true } | { error: string }) => {
			if ("request" in message) {
				if (!held() || (pending && Atomics.load(pending.live, 0) === 1)) {
					worker?.postMessage({ id: message.id, reply: { error: "cleanup-request-in-progress" } });
					return;
				}
				pending = { ...message, results: [], projects: [] };
				wake();
			} else if ("error" in message) {
				print(`Cleanup control: ${message.error}`);
			}
		});
		worker.on("error", () => print("Cleanup control: cleanup-socket-unavailable"));
		worker.on("exit", () => Atomics.store(operator, 0, 0));
	} catch {
		print("Cleanup control: cleanup-socket-unavailable");
	}
	return {
		operatorPending: () => Atomics.load(operator, 0) === 1,
		tick(scope: CleanupScope, scopeKey: string) {
			if (scopeKey !== advertisedScope) {
				advertisedScope = scopeKey;
				worker?.postMessage({ scope: scopeKey });
			}
			if (!pending) {
				return false;
			}
			const request = pending;
			const active = () => performance.now() < request.deadline && Atomics.load(request.live, 0) === 1;
			const finish = (reply: CleanupReply) => {
				pending = undefined;
				worker?.postMessage({ id: request.id, reply });
			};
			try {
				const reason = stoppedRequest(request.scope, scopeKey, active, held);
				if (reason) {
					finish(
						cleanupApplies(request.request.mode) ? { result: stopApply(scope, request, reason) } : { error: reason },
					);
				} else {
					const result = stepRequest(scope, request, active);
					if (result) {
						finish({ result });
					} else {
						wake();
					}
				}
			} catch {
				finish({ error: "cleanup-request-failed" });
			}
			return true;
		},
		async close() {
			if (!worker || worker.threadId < 0) {
				return;
			}
			await new Promise<void>((resolve) => {
				worker?.once("exit", () => resolve());
				worker?.postMessage({ close: true });
			});
		},
	};
}

function reportOf(answer: CleanupReply, request: CleanupRequest) {
	const { mode, candidates } = request;
	const report = "result" in answer ? answer.result : undefined;
	if (report?.version !== 1 || !Array.isArray(report.runs)) {
		return undefined;
	}
	if (
		(mode === "manual-remove" || mode === "discard-work") &&
		(report.runs.length !== candidates.length ||
			report.runs.some((row, index) => {
				const target = candidates[index];
				return (
					!target ||
					row.id !== target.id ||
					((row.state === "removed" || row.state === "absent") && row.repository !== target.repository)
				);
			}))
	) {
		return undefined;
	}
	const kind = manualMode(mode) ? "manual" : "artifacts";
	return (artifactMode(mode) ? report.kind === kind && !report.docker : !report.kind) ? report : undefined;
}

export async function requestWatchCleanup(handshake: Handshake, request: CleanupRequest): Promise<CleanupReport> {
	const { dir, path } = cleanupSocketPath(handshake.root);
	checkSocketDir(handshake.root, dir);
	const info = lstatSync(path, { throwIfNoEntry: false });
	if (!info?.isSocket() || info.uid !== process.getuid?.()) {
		throw Error("incompatible-watch-socket");
	}
	return new Promise((resolve, reject) => {
		const socket = createConnection(path);
		let sent = false;
		let buffer = "";
		let size = 0;
		const fail = () => {
			clearTimeout(timer);
			socket.destroy();
			reject(
				Error(
					sent && cleanupApplies(request.mode)
						? "apply-result-unknown-see-cleanup-status"
						: "incompatible-or-unavailable-watch-socket",
				),
			);
		};
		const timer = setTimeout(fail, REQUEST_MS + 5_000);
		socket.setEncoding("utf8");
		socket.once("connect", () => {
			sent = true;
			socket.write(
				`${JSON.stringify({
					...request,
					handshake,
					candidates: request.candidates.map(
						(candidate) => `${candidate.id}:${"repository" in candidate ? candidate.repository : candidate.proof}`,
					),
					e2eCandidates: request.e2eCandidates?.map(({ id, proof }) => `${id}:${proof}`),
				})}\n`,
			);
		});
		socket.once("error", fail);
		socket.once("close", fail);
		socket.on("data", (text: string) => {
			size += Buffer.byteLength(text);
			if (size > MAX_REPLY_BYTES) {
				fail();
				return;
			}
			buffer += text;
			if (!buffer.endsWith("\n")) {
				return;
			}
			try {
				const answer: CleanupReply = JSON.parse(buffer);
				const report = reportOf(answer, request);
				if (report) {
					resolve(report);
				} else if ("error" in answer && /^[a-z-]+$/.test(answer.error)) {
					reject(Error(answer.error));
				} else {
					fail();
				}
			} catch {
				fail();
			} finally {
				clearTimeout(timer);
				socket.destroy();
			}
		});
	});
}
