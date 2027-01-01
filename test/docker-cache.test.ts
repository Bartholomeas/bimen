import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { WATCH_LOCK_FILE, watchGeneration } from "../extension/watch-lock.ts";
import { performCleanup } from "../host/cleanup-control.ts";
import { cleanupRequest } from "../host/cleanup-protocol.ts";
import { readMachineConfig } from "../host/config.ts";
import { hourlyDockerCache, previewDockerCache } from "../host/docker-cache.ts";
import { type DockerCacheRow, dockerCacheStatus } from "../host/docker-cache-state.ts";
import type { DockerPin } from "../host/docker-pin.ts";
import type { E2eScope } from "../host/e2e-state.ts";
import { takeWatchLock } from "../host/lock-file.ts";
import type { CleanupScope } from "../host/retirement-record.ts";

const NOW = Date.parse("2026-12-25T18:00:00Z");
const HOUR = 60 * 60_000;
const CHECKOUT = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const HELPERS = ["e2e-state.sh", "e2e-cache.mjs", "e2e-cache-safety.mjs", "e2e-managed.mjs"] as const;

function fixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "limen-cache-state-")));
	t.after(() => rmSync(root, { force: true, recursive: true }));
	const install = mkdtempSync(join(CHECKOUT, ".limen-cache-test-"));
	t.after(() => rmSync(install, { force: true, recursive: true }));
	const maintenanceScript = join(install, "e2e-image-maintenance.sh");
	const callsPath = join(root, "calls");
	const pin: DockerPin = {
		context: "fixture",
		daemonId: "daemon-1",
		socketPath: join(root, "fixture.sock"),
		e2eRepository: "Bartholomeas/bede-app",
		maintenanceScript,
	};
	let now = NOW;
	let held = true;
	const lock = takeWatchLock(root, process.pid, false);
	if (typeof lock === "string") {
		assert.fail(lock);
	}
	const scope: E2eScope = {
		root,
		pin,
		clientDir: join(root, "client"),
		owner: "fixture-owner",
		key: "fixture-scope",
		now: () => now,
		held: () => held && lock.held(),
		acceptsRun: () => false,
	};
	const cleanupScope: CleanupScope = { ...scope, e2e: scope, platform: process.platform, host: () => undefined };
	for (const name of HELPERS) {
		writeFileSync(join(install, name), "# not executed by the test adapter\n", { mode: 0o600 });
	}
	const publish = (cache: Partial<DockerCacheRow> = {}, protocol = 1) => {
		const details = {
			builder: pin.context,
			state: "measured",
			reason: "limit-not-configured",
			usedBeforeBytes: "10",
			usedAfterBytes: null,
			lastAt: new Date(now).toISOString(),
			...cache,
		};
		writeFileSync(
			maintenanceScript,
			`#!/bin/bash
set -eu
[ "\${DOCKER_CONTEXT+x}\${DOCKER_HOST+x}\${BUILDX_BUILDER+x}\${E2E_STATE_DIR+x}\${BASH_ENV+x}\${NODE_OPTIONS+x}" = "" ]
printf '%s;%s;%s;%s;%s;%s;%s;%s\\n' "$*" "$LIMEN_CACHE_CONTEXT" "$LIMEN_CACHE_SOCKET" "$LIMEN_CACHE_DAEMON" "$LIMEN_CACHE_CLIENT" "$LIMEN_CACHE_STATE_DIR" "\${LIMEN_CACHE_LIMIT_BYTES:-}" "\${LIMEN_CACHE_WATCH_LOCK:-}" >> ${JSON.stringify(callsPath)}
if [ "$*" = --cache-protocol ]; then printf '${protocol}\\n'; exit; fi
if [ "$*" = '--cache-only --apply' ]; then [ -d "$LIMEN_CACHE_STATE_DIR" ]; fi
if [ '${details.reason}' = target-not-reached ]; then echo 'bounded diagnostic' >&2; fi
limit=null
if [ -n "\${LIMEN_CACHE_LIMIT_BYTES:-}" ]; then printf -v limit '"%s"' "$LIMEN_CACHE_LIMIT_BYTES"; fi
printf '{"limitBytes":%s,%s\\n' "$limit" '${JSON.stringify(details).slice(1)}'
`,
			{ mode: 0o700 },
		);
	};
	publish();
	const calls = () =>
		existsSync(callsPath)
			? readFileSync(callsPath, "utf8")
					.trim()
					.split("\n")
					.filter(Boolean)
					.map((line) => line.split(";"))
			: [];
	return {
		root,
		install,
		maintenanceScript,
		pin,
		scope,
		cleanupScope,
		publish,
		setTime: (time: number) => {
			now = time;
		},
		setHeld: (owns: boolean) => {
			held = owns;
		},
		clear: () => {
			writeFileSync(callsPath, "");
		},
		calls,
		commands: () => calls().map(([arg]) => arg),
	};
}

function cacheConfig(root: string, pin: unknown) {
	const config = join(root, "limen.json");
	writeFileSync(
		config,
		JSON.stringify({ repositories: ["octo/alpha", "bartholomeas/bede-app"], cleanup: { docker: pin } }),
	);
	return config;
}

test("preview can measure without activating cache; apply sends no cache command", (t) => {
	const fx = fixture(t);
	const env = {
		DOCKER_CONTEXT: "wrong",
		DOCKER_HOST: "wrong",
		BUILDX_BUILDER: "wrong",
		E2E_STATE_DIR: "wrong",
		BASH_ENV: "wrong",
		NODE_OPTIONS: "wrong",
	};
	for (const [name, value] of Object.entries(env)) {
		const old = process.env[name];
		process.env[name] = value;
		t.after(() => {
			if (old === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = old;
			}
		});
	}
	const preview = performCleanup(fx.cleanupScope, cleanupRequest("preview", false, [], []));
	assert.deepEqual(preview.docker?.cache, [
		{
			builder: "fixture",
			state: "measured",
			reason: "limit-not-configured",
			limitBytes: null,
			usedBeforeBytes: "10",
			usedAfterBytes: null,
			lastAt: new Date(NOW).toISOString(),
		},
	]);
	assert.deepEqual(
		fx.calls(),
		["--cache-protocol", "--cache-only --dry-run"].map((arg) => [
			arg,
			"fixture",
			fx.pin.socketPath,
			"daemon-1",
			fx.scope.clientDir,
			join(fx.root, ".shared", "e2e"),
			"",
			"",
		]),
	);
	assert.equal(existsSync(join(fx.root, ".shared")), false);
	assert.deepEqual(dockerCacheStatus(fx.scope), []);
	const result = performCleanup(
		fx.cleanupScope,
		cleanupRequest("apply", false, [], [`missing:${NOW}.${"a".repeat(64)}`]),
	);
	assert.deepEqual(result.runs, []);
	assert.equal(result.docker?.projects[0]?.id, "missing");
	assert.equal(result.docker?.cache, undefined);
	assert.deepEqual(fx.commands(), ["--cache-protocol", "--cache-only --dry-run"]);
});

test("watch needs both opt-ins and a compatible install before any maintenance run", (t) => {
	const fx = fixture(t);
	const withLimit = { ...fx.scope, pin: { ...fx.pin, defaultCacheMaxBytes: 10 } };
	const active = () => true;
	hourlyDockerCache()(fx.scope, active);
	const { maintenanceScript: _absent, ...pin } = withLimit.pin;
	const missing = { ...fx.scope, pin };
	hourlyDockerCache()(missing, active);
	assert.equal(previewDockerCache(missing)[0]?.reason, "maintenance-script-not-configured");
	assert.deepEqual(fx.commands(), []);

	const link = join(fx.install, "linked.sh");
	symlinkSync(fx.maintenanceScript, link);
	const work = join(fx.root, "work");
	mkdirSync(work);
	const inRun = join(work, "maintenance.sh");
	writeFileSync(inRun, readFileSync(fx.maintenanceScript), { mode: 0o700 });
	for (const script of [link, inRun, join(fx.install, "missing.sh")]) {
		assert.equal(
			previewDockerCache({ ...withLimit, pin: { ...withLimit.pin, maintenanceScript: script } })[0]?.state,
			"skipped",
		);
	}
	assert.equal(previewDockerCache({ ...withLimit, writableFolders: [fx.install] })[0]?.state, "skipped");
	chmodSync(join(fx.install, HELPERS[0]), 0o620);
	assert.equal(previewDockerCache(withLimit)[0]?.state, "skipped");
	chmodSync(join(fx.install, HELPERS[0]), 0o600);
	chmodSync(fx.install, 0o770);
	assert.equal(previewDockerCache(withLimit)[0]?.state, "skipped");
	chmodSync(fx.install, 0o700);
	assert.deepEqual(fx.commands(), []);

	fx.publish({}, 2);
	const watch = hourlyDockerCache();
	watch(withLimit, active);
	assert.deepEqual(fx.commands(), ["--cache-protocol"]);
	assert.equal(dockerCacheStatus(fx.scope)[0]?.reason, "maintenance-protocol-unsupported");
	assert.equal(existsSync(join(fx.root, ".shared")), false);
	fx.setHeld(false);
	assert.equal(previewDockerCache(withLimit)[0]?.reason, "request-expired-or-lock-lost");
	assert.deepEqual(fx.commands(), ["--cache-protocol"]);
});

test("watch passes the byte threshold to one maintenance transaction per hour and reports its observed outcome", (t) => {
	const fx = fixture(t);
	const active = () => true;
	const scope = { ...fx.scope, pin: { ...fx.pin, defaultCacheMaxBytes: 10 } };
	const watch = hourlyDockerCache();
	const outcomes = [
		{ usedBeforeBytes: "9", state: "within-budget", reason: "within-limit" },
		{ usedBeforeBytes: "10", state: "within-budget", reason: "within-limit" },
		{ usedBeforeBytes: "11", usedAfterBytes: "10", state: "target-reached", reason: "target-reached" },
		{ usedBeforeBytes: "20", usedAfterBytes: "12", state: "over-budget", reason: "target-not-reached" },
	] as const satisfies readonly Partial<DockerCacheRow>[];
	for (const [index, measured] of outcomes.entries()) {
		fx.clear();
		fx.setTime(NOW + HOUR * index);
		fx.publish(measured);
		watch(scope, () => false);
		assert.deepEqual(fx.commands(), []);
		watch(scope, active);
		watch(scope, active);
		hourlyDockerCache()(scope, active);
		assert.deepEqual(fx.commands(), ["--cache-protocol", "--cache-only --apply"]);
		assert.equal(fx.calls()[1]?.[6], "10");
		assert.equal(fx.calls()[0]?.[7], "");
		assert.deepEqual(JSON.parse(fx.calls()[1]?.[7] ?? ""), {
			file: join(fx.root, WATCH_LOCK_FILE),
			id: watchGeneration(fx.root)?.id,
		});
		const row = dockerCacheStatus(scope)[0];
		assert.deepEqual(row, {
			builder: "fixture",
			usedAfterBytes: null,
			limitBytes: "10",
			lastAt: new Date(NOW + HOUR * index).toISOString(),
			...measured,
		});
	}
});

test("watch does not dispatch cache apply without a readable lock generation", (t) => {
	const fx = fixture(t);
	rmSync(join(fx.root, WATCH_LOCK_FILE));
	const scope = { ...fx.scope, held: () => true, pin: { ...fx.pin, defaultCacheMaxBytes: 10 } };
	hourlyDockerCache()(scope, () => true);
	assert.deepEqual(fx.commands(), ["--cache-protocol"]);
	assert.equal(dockerCacheStatus(scope)[0]?.reason, "request-expired-or-lock-lost");
});

test("an invalid completed watch response is unknown, not confirmation of a cache result", (t) => {
	const fx = fixture(t);
	const scope = { ...fx.scope, pin: { ...fx.pin, defaultCacheMaxBytes: 10 } };
	fx.publish({ builder: "not-the-pinned-context", state: "target-reached", reason: "target-reached" });
	hourlyDockerCache()(scope, () => true);
	assert.deepEqual(fx.commands(), ["--cache-protocol", "--cache-only --apply"]);
	assert.deepEqual(dockerCacheStatus(scope), [
		{
			builder: "fixture",
			state: "unknown",
			reason: "maintenance-response-invalid",
			limitBytes: "10",
			usedBeforeBytes: null,
			usedAfterBytes: null,
			lastAt: new Date(NOW).toISOString(),
		},
	]);
});

test("CLI status shows only private saved rows matching the pin; it never probes the script", (t) => {
	const fx = fixture(t);
	const dedicated: DockerCacheRow = {
		builder: "bede-app-e2e",
		state: "target-reached",
		reason: "target-reached",
		limitBytes: "10",
		usedBeforeBytes: "12",
		usedAfterBytes: "8",
		lastAt: "2026-12-25T18:00:00Z",
	};
	const dir = join(fx.root, ".shared", "e2e");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const saved = join(dir, "cache-dedicated.json");
	const writeDedicated = (daemonId: string, cache: unknown) =>
		writeFileSync(
			saved,
			JSON.stringify({
				v: 1,
				context: "fixture",
				daemonId,
				cache,
			}),
			{ mode: 0o600 },
		);
	let config = cacheConfig(fx.root, fx.pin);
	const status = () => {
		const result = spawnSync(process.execPath, ["bin/limen.ts", "cleanup", "status", "--json"], {
			cwd: CHECKOUT,
			env: { ...process.env, LIMEN_CONFIG: config, LIMEN_RUNS_DIR: fx.root },
			encoding: "utf8",
		});
		assert.equal(result.status, 0, result.stderr);
		return JSON.parse(result.stdout).docker?.cache;
	};
	writeDedicated("daemon-1", dedicated);
	assert.deepEqual(status(), [dedicated]);
	writeDedicated("foreign-daemon", dedicated);
	assert.deepEqual(status(), []);
	writeDedicated("daemon-1", { ...dedicated, usedBeforeBytes: 12 });
	assert.deepEqual(status(), []);
	writeDedicated("daemon-1", dedicated);
	config = cacheConfig(fx.root, { ...fx.pin, e2eRepository: "octo/alpha" });
	assert.deepEqual(status(), []);
	config = cacheConfig(fx.root, { ...fx.pin, e2eRepository: undefined });
	assert.deepEqual(status(), []);
	assert.deepEqual(fx.commands(), []);
});

test("config refuses an unlisted E2E repository and automatic E2E cleanup without a repository", (t) => {
	const fx = fixture(t);
	const read = (pin: object) => readMachineConfig({ path: cacheConfig(fx.root, { ...fx.pin, ...pin }) });
	assert.match(String(read({ e2eRepository: "octo/beta" })), /e2eRepository" names octo\/beta/);
	for (const bad of ["alpha", "octo/a+b", "", null, ["octo/alpha"]]) {
		assert.match(String(read({ e2eRepository: bad })), /cleanup\.docker\.e2eRepository" must be text/);
	}
	assert.match(String(read({ e2eRepository: undefined, reapE2E: true })), /reapE2E" needs the field/);
	for (const pin of [{ reapE2E: true }, { e2eRepository: undefined }, { e2eRepository: undefined, reapE2E: false }]) {
		const config = read(pin);
		assert.ok(typeof config === "object", String(config));
	}
});

test("config requires a positive safe integral byte limit and absolute script path", (t) => {
	const fx = fixture(t);
	for (const bad of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "10", null]) {
		const path = cacheConfig(fx.root, { ...fx.pin, defaultCacheMaxBytes: bad });
		assert.match(String(readMachineConfig({ path })), /defaultCacheMaxBytes/);
	}
	const path = cacheConfig(fx.root, { ...fx.pin, maintenanceScript: "relative.sh" });
	assert.match(String(readMachineConfig({ path })), /maintenanceScript.*absolute path/);
	const config = readMachineConfig({ path: cacheConfig(fx.root, { ...fx.pin, defaultCacheMaxBytes: 10_000_000_000 }) });
	assert.equal(typeof config === "object" && config.cleanup?.docker?.defaultCacheMaxBytes, 10_000_000_000);
});
