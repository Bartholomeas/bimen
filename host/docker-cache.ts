import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { WATCH_LOCK_FILE, watchGeneration } from "../extension/watch-lock.ts";
import {
	type CacheMode,
	type CacheResult,
	type CacheScope,
	cacheRow,
	type DockerCacheRow,
	HOUR_MS,
	MAX_ROW_BYTES,
	safePath,
	saveDefault,
	savedDedicated,
	savedDefault,
	sharedState,
	trustedInstall,
} from "./docker-cache-state.ts";
import { codeOf } from "./error-facts.ts";

function cacheCommand(
	scope: CacheScope,
	script: string,
	mode: CacheMode,
	limitBytes: string | null,
	approved: () => boolean,
): CacheResult {
	const stillInstalled = trustedInstall(scope, script);
	const { pin } = scope;
	const env = {
		PATH: safePath(scope),
		LC_ALL: "C",
		LIMEN_CACHE_CONTEXT: pin.context,
		LIMEN_CACHE_SOCKET: pin.socketPath,
		LIMEN_CACHE_DAEMON: pin.daemonId,
		LIMEN_CACHE_CLIENT: scope.clientDir,
		LIMEN_CACHE_STATE_DIR: sharedState(scope),
		...(limitBytes !== null ? { LIMEN_CACHE_LIMIT_BYTES: limitBytes } : {}),
	};
	const call = (argv: string[], timeout: number, watchLock?: string) =>
		spawnSync(script, argv, {
			cwd: dirname(script),
			env: watchLock ? { ...env, LIMEN_CACHE_WATCH_LOCK: watchLock } : env,
			timeout,
			killSignal: "SIGKILL",
			maxBuffer: MAX_ROW_BYTES,
			stdio: ["ignore", "pipe", "pipe"],
			encoding: "utf8",
		});
	const version = call(["--cache-protocol"], 2_000);
	if (version.error || version.status !== 0 || version.stderr || !/^1\n?$/.test(version.stdout)) {
		return "maintenance-protocol-unsupported";
	}
	if (mode === "--apply" && approved()) {
		sharedState(scope, true);
	}
	stillInstalled();
	if (!approved()) {
		return "request-expired-or-lock-lost";
	}
	let watchLock: string | undefined;
	if (mode === "--apply") {
		try {
			const generation = watchGeneration(scope.root);
			if (generation?.pid === process.pid && approved()) {
				watchLock = JSON.stringify({ file: join(scope.root, WATCH_LOCK_FILE), id: generation.id });
			}
		} catch {}
		if (!watchLock) {
			return "request-expired-or-lock-lost";
		}
	}

	return call(["--cache-only", mode], 120_000, watchLock);
}

function measurement(stdout: string, context: string, limitBytes: string | null, mode: CacheMode) {
	const text = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
	if (text.includes("\n") || text.includes("\r")) {
		return undefined;
	}
	const row = cacheRow(JSON.parse(text), context);
	if (row?.limitBytes !== limitBytes) {
		return undefined;
	}
	if (mode === "--dry-run" && (row.state === "target-reached" || row.usedAfterBytes !== null)) {
		return undefined;
	}
	return row;
}

function invoke(scope: CacheScope, mode: CacheMode, active: () => boolean): DockerCacheRow {
	const { pin } = scope;
	const budget = pin.defaultCacheMaxBytes;
	const limitBytes = Number.isSafeInteger(budget) && budget !== undefined && budget > 0 ? String(budget) : null;
	const lastAt = new Date(scope.now()).toISOString();
	const reported = (reason: string, state: "skipped" | "unknown" = "skipped"): DockerCacheRow => ({
		builder: pin.context,
		state,
		reason,
		limitBytes,
		usedBeforeBytes: null,
		usedAfterBytes: null,
		lastAt,
	});
	if (!pin.maintenanceScript) {
		return reported("maintenance-script-not-configured");
	}
	if ((budget !== undefined || mode === "--apply") && limitBytes === null) {
		return reported("budget-invalid");
	}
	const approved = () => scope.held() && active();
	if (!approved()) {
		return reported("request-expired-or-lock-lost");
	}
	let result: CacheResult;
	try {
		result = cacheCommand(scope, pin.maintenanceScript, mode, limitBytes, approved);
	} catch (error) {
		const untrusted =
			codeOf(error) === "ENOENT" || (error instanceof Error && error.message === "untrusted-maintenance-install");
		return reported(untrusted ? "untrusted-maintenance-install" : "maintenance-unavailable");
	}
	if (typeof result === "string") {
		return reported(result);
	}
	const failure = mode === "--apply" ? "unknown" : "skipped";
	if (result.error || result.status !== 0) {
		return reported("maintenance-failed", failure);
	}
	try {
		return (
			measurement(result.stdout, pin.context, limitBytes, mode) ?? reported("maintenance-response-invalid", failure)
		);
	} catch {
		return reported("maintenance-response-invalid", failure);
	}
}

export function previewDockerCache(scope: CacheScope, active: () => boolean = () => true): DockerCacheRow[] {
	const row = invoke(scope, "--dry-run", active);
	const dedicated = savedDedicated(scope);
	return dedicated ? [row, dedicated] : [row];
}

export function hourlyDockerCache() {
	let nextAt: number | undefined;
	return (scope: CacheScope, active: () => boolean): void => {
		if (!scope.pin.maintenanceScript || scope.pin.defaultCacheMaxBytes === undefined || !scope.held() || !active()) {
			return;
		}
		const now = scope.now();
		if (nextAt === undefined) {
			const saved = savedDefault(scope);
			nextAt = saved ? Date.parse(saved.lastAt) + HOUR_MS : now;
		}
		if (now < nextAt) {
			return;
		}
		nextAt = now + HOUR_MS;
		const row = invoke(scope, "--apply", active);
		try {
			saveDefault(scope, row);
		} catch {}
	};
}
