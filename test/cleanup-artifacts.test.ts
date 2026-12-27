import assert from "node:assert/strict";
import { once } from "node:events";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupCommand } from "../bin/cleanup.ts";
import { artifactInventory } from "../host/artifact-inventory.ts";
import { performCleanup, requestWatchCleanup } from "../host/cleanup-control.ts";
import { cleanupRequest, cleanupSocketPath, parseCleanupRequest } from "../host/cleanup-protocol.ts";
import { execOf, succeeded } from "../host/exec.ts";
import { takeWatchLock } from "../host/lock-file.ts";
import { type CleanupReport, type CleanupScope, cleanupStatus, PROOF_MS } from "../host/retirement-record.ts";
import { runFolderOf } from "../host/run-folder.ts";
import type { Host } from "../host/tick-state.ts";
import { theBuilderAppIn } from "./command-world.ts";
import { TOKEN_OF_THE_BUILDER_OF_THE_WORLDS } from "./fake-gh.ts";
import { putRun } from "./runs-world.ts";
import { scriptedTerminal } from "./scripted-terminal.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const REPO = "octo/alpha";
const TIMESTAMP = "2025-01-02T03:04:05Z";
const TAG = "Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n";
const now = Date.now();
const git = execOf("git");
const gitIn = (cwd: string, ...argv: string[]) =>
	succeeded(
		git({ cwd, argv, environment: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }),
		argv[0] ?? "git",
	).trim();

function incremental(code: string, profile: string) {
	const target = join(code, "target");
	const crate = join(target, profile, "incremental", "sample-1234567890abc");
	const session = join(crate, "s-aaa-bbb-ccc");
	mkdirSync(session, { recursive: true });
	writeFileSync(join(target, "CACHEDIR.TAG"), TAG);
	writeFileSync(join(crate, "s-aaa-bbb.lock"), "");
	for (const name of ["dep-graph.bin", "query-cache.bin", "work-products.bin"]) {
		writeFileSync(join(session, name), "RSIC\x00\x00\x1e1.100.1 (fixture)\n");
	}
	return session;
}

const BUDGET = { timeout: 15_000 };

function artifactWorld() {
	const root = realpathSync(tempFolderOfATest("lac-", undefined, "/tmp"));
	const id = putRun(root, { repository: REPO, issue: 7, started: now - 60_000, over: now - 30_000 }, "scoped");
	const { code, record } = runFolderOf(root, id);
	gitIn(code, "init", "--initial-branch=main", "--template=");
	writeFileSync(join(code, "local.txt"), "original\n");
	gitIn(code, "add", "local.txt");
	gitIn(code, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "original");
	const head = gitIn(code, "rev-parse", "HEAD");
	writeFileSync(join(code, "local.txt"), "preserve this edit\n");
	writeFileSync(join(code, "ignored-local-note"), "preserve this untracked file\n");
	const debug = incremental(code, "debug");
	const release = incremental(code, "release");
	mkdirSync(join(record, "session"));
	writeFileSync(join(record, "session", "saved.jsonl"), "session\n");
	writeFileSync(join(record, "result.json"), "result\n");
	const files = [
		join(record, "local.json"),
		join(record, "over"),
		join(record, "result.json"),
		join(record, "session", "saved.jsonl"),
		join(code, "local.txt"),
		join(code, "ignored-local-note"),
		join(code, ".git", "index"),
		join(code, ".git", "HEAD"),
		join(release, "work-products.bin"),
	];
	const before = files.map((name) => readFileSync(name));
	let merged = true;
	const remote = { full_name: REPO, default_branch: "main" };
	const pull = () => ({
		number: 41,
		state: "closed",
		merged,
		merged_at: merged ? TIMESTAMP : null,
		merge_commit_sha: merged ? head : null,
		head: { ref: "run/7", sha: head, repo: remote },
		base: { ref: "main", sha: head, repo: remote },
	});
	const host = {
		repository: REPO,
		runsRoot: root,
		git,
		markAuthor: "builder",
		gh: ({ argv }) => {
			const path = argv.at(-1);
			let body: unknown;
			if (path === `repos/${REPO}`) {
				body = remote;
			} else if (path === `repos/${REPO}/pulls/41`) {
				body = pull();
			} else {
				assert.ok(path?.startsWith(`repos/${REPO}/pulls?`), `unexpected API route: ${argv.join(" ")}`);
				body = [pull()];
			}
			return { status: 0, stdout: JSON.stringify(body), stderr: "" };
		},
	} satisfies Pick<Host, "repository" | "runsRoot" | "git" | "gh" | "markAuthor">;
	const scope: CleanupScope = {
		root,
		platform: process.platform,
		key: "test-generation",
		now: () => now,
		held: () => true,
		host: (repository) => (repository === REPO ? (host as Host) : undefined),
	};
	return {
		root,
		id,
		code,
		debug,
		scope,
		files,
		before,
		setMerged: (value: boolean) => {
			merged = value;
		},
	};
}

test("only independently reproduced dependencies qualify and apply rechecks both trees", BUDGET, () => {
	const { root, id, scope, code, files, before } = artifactWorld();
	const referenceRoot = realpathSync(tempFolderOfATest("reference-"));
	const trusted = join(referenceRoot, REPO, "work/code");
	const local = { ...scope, referenceRoot };
	const preview = () => idlePreview(() => performCleanup(local, cleanupRequest("artifact-preview", false, [], [])));
	const apply = (kind: string, proof: string) =>
		performCleanup(local, cleanupRequest("artifact-apply", false, [`${kind}+${id}:${proof}`], [])).runs[0];
	const module = "node_modules/.pnpm/sample@1.0.0/node_modules/sample";
	const lock = "lockfileVersion: '9.0'\n";
	const cache = "../home/.cache/pnpm/metadata-v1.3/registry.npmjs.org";
	for (const dir of [code, trusted]) {
		mkdirSync(join(dir, module), { recursive: true });
		mkdirSync(join(dir, cache), { recursive: true });
		writeFileSync(join(dir, cache, "sample.json"), '{"name":"sample"}');
		writeFileSync(join(dir, "package.json"), '{"dependencies":{"sample":"1.0.0"}}');
		writeFileSync(join(dir, "pnpm-lock.yaml"), lock);
		writeFileSync(join(dir, "node_modules/.pnpm/lock.yaml"), lock);
		writeFileSync(join(dir, module, "package.json"), '{"name":"sample","version":"1.0.0"}');
		if (dir === code) {
			const missing = preview().runs.find((r) => r.id === `node-modules+${id}`);
			assert.equal(missing?.reason, "missing-dependency-reference");
			assert.equal(missing?.proof, undefined);
		}
	}
	gitIn(code, "add", "package.json", "pnpm-lock.yaml");
	gitIn(code, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "dependencies");
	const report = preview();
	assert.equal(report.dependencyVerification, 1);
	const node = report.runs.find((r) => r.id === `node-modules+${id}`);
	const pnpm = report.runs.find((r) => r.id === `pnpm-linux-cache+${id}`);
	assert.ok(node?.proof && pnpm?.proof, JSON.stringify(report.runs.map((r) => r.reason)));
	assert.equal(apply("pnpm-linux-cache", node.proof)?.state, "blocked");
	writeFileSync(join(code, "pnpm-lock.yaml"), `${lock}# changed`);
	assert.equal(apply("node-modules", node.proof)?.reason, "dependency-input-mismatch");
	writeFileSync(join(code, "pnpm-lock.yaml"), lock);
	writeFileSync(join(trusted, cache, "sample.json"), "{}");
	assert.equal(apply("pnpm-linux-cache", pnpm.proof)?.reason, "dependency-content-mismatch");
	assert.equal(apply("node-modules", node.proof)?.state, "removed");
	assert.equal(existsSync(join(code, "node_modules")), false);
	assert.equal(existsSync(join(code, cache, "sample.json")), true);
	assert.equal(existsSync(join(trusted, module, "package.json")), true);
	assert.equal(apply("node-modules", node.proof)?.state, "absent");
	writeFileSync(join(trusted, cache, "sample.json"), '{"name":"sample"}');
	assert.equal(apply("pnpm-linux-cache", pnpm.proof)?.state, "removed");
	assert.equal(existsSync(join(code, cache, "sample.json")), false);
	for (const [i, name] of files.entries()) {
		if (!name.endsWith("/index")) {
			assert.deepEqual(readFileSync(name), before[i]);
		}
	}
	assert.ok(existsSync(join(root, id, "work/code/.git/index")));
});

test(
	"expanded inventory separates local changes and unsafe paths from measured dependency and build data",
	BUDGET,
	() => {
		const { root, code, scope, files, before } = artifactWorld();
		const host = scope.host(REPO);
		assert.ok(host);
		mkdirSync(join(code, "target/debug/.fingerprint"));
		mkdirSync(join(code, "node_modules/.pnpm"), { recursive: true });
		writeFileSync(join(code, "package.json"), "{}");
		writeFileSync(join(code, "pnpm-lock.yaml"), "lockfileVersion: '9.0'");
		writeFileSync(join(code, "node_modules/.pnpm/lock.yaml"), "different");
		mkdirSync(join(code, "../home/pnpm-store/v10/files"), { recursive: true });
		mkdirSync(join(code, "../home/pnpm-store/v10/index"));
		symlinkSync(code, join(code, "../home/.pnpm-store"));
		const { rows } = artifactInventory(root, host.git, [REPO], () => host.gh);
		assert.equal(rows.find((r) => r.group === "dependencies")?.reason, "different-pnpm-lock");
		assert.equal(rows.find((r) => r.group === "rust")?.reason, "contents-unverified");
		assert.equal(rows.find((r) => r.artifactPath === "work/home/pnpm-store")?.reason, "contents-unverified");
		assert.equal(rows.find((r) => r.artifactPath === "work/home/.pnpm-store")?.workBytes, null);
		assert.ok(rows.every((r) => !("proof" in r) && r.mergedPR === 41));
		assert.deepEqual(
			files.map((name) => readFileSync(name)),
			before,
		);
	},
);
test(
	"artifact preview proves only the exact incremental target; stale and mismatched requests preserve data",
	BUDGET,
	() => {
		const { root, id, code, debug, scope, files, before, setMerged } = artifactWorld();
		assert.equal(cleanupStatus(root).runs[0]?.state, "unverified");
		const preview = () => idlePreview(() => performCleanup(scope, cleanupRequest("artifact-preview", false, [], [])));
		const candidate = `cargo-debug+${id}`;
		const report = preview();
		assert.equal(report.kind, "artifacts");
		assert.equal(report.docker, undefined);
		assert.deepEqual(
			report.runs.map((r) => [r.id, r.state, r.reason, r.artifactPath, r.mergedPR]),
			[
				[candidate, "eligible", "verified-rust-cache", "work/code/target/debug/incremental", 41],
				[`cargo-release+${id}`, "eligible", "verified-rust-cache", "work/code/target/release/incremental", 41],
			],
		);
		const proof = report.runs[0]?.proof;
		assert.ok(proof);
		const apply = (target: string, givenProof: string, localScope = scope) =>
			performCleanup(localScope, cleanupRequest("artifact-apply", false, [`${target}:${givenProof}`], [])).runs[0];
		assert.equal(apply(`cargo-release+${id}`, proof)?.reason, "proof-changed");
		assert.equal(apply(candidate, proof, { ...scope, key: "different-generation" })?.reason, "proof-changed");
		assert.equal(
			apply(candidate, proof, { ...scope, now: () => now + PROOF_MS })?.reason,
			"request-expired-or-lock-lost",
		);
		assert.equal(apply(candidate, proof, { ...scope, held: () => false })?.reason, "request-expired-or-lock-lost");
		setMerged(false);
		assert.equal(apply(candidate, proof)?.reason, "no-verified-merge");
		setMerged(true);
		writeFileSync(join(debug, "unknown-notes.txt"), "keep this data\n");
		assert.equal(apply(candidate, proof)?.reason, "unknown-artifact-data");
		const quarantine = join(code, "target", "release", ".retiring-inspect-me");
		mkdirSync(quarantine);
		assert.equal(preview().runs.find((r) => r.id === `cargo-release+${id}`)?.state, "interrupted");
		assert.deepEqual(
			files.map((name) => readFileSync(name)),
			before,
		);
		assert.equal(readFileSync(join(debug, "unknown-notes.txt"), "utf8"), "keep this data\n");
	},
);

function artifactCommands(root: string, scope: CleanupScope) {
	const host = scope.host(REPO);
	assert.ok(host);
	const home = tempFolderOfATest("limen-artifact-home-");
	const config = join(home, "cleanup.json");
	writeFileSync(
		config,
		JSON.stringify({
			repositories: [REPO],
			models: { workhorse: { provider: "fake", model: "fake-model", thinking: "medium" } },
			cleanup: { work: false },
		}),
	);
	let serviceCalls = 0;
	const watch = {
		...theBuilderAppIn(home),
		environment: { LIMEN_CONFIG: config, LIMEN_RUNS_DIR: root, GH_TOKEN: "never-use-this-token" },
		home,
		platform: process.platform,
		hostName: "fixture.local",
		build: "b0b0b0b",
		now: scope.now,
		git: (call: Parameters<Host["git"]>[0]) => {
			serviceCalls++;
			return git(call);
		},
		gh: (call: Parameters<Host["gh"]>[0]) => {
			serviceCalls++;
			assert.equal(call.environment?.GH_TOKEN, TOKEN_OF_THE_BUILDER_OF_THE_WORLDS);
			return host.gh(call);
		},
		print: () => undefined,
		sleep: async () => undefined,
	};
	const invoke = async (
		mode: "artifact-preview" | "artifact-apply" | "manual-preview" | "manual-apply" | "manual-remove",
		...args: string[]
	) => {
		const output = scriptedTerminal();
		const exit = await cleanupCommand(mode, ["--json", ...args], { terminal: output.terminal, watch });
		const report = JSON.parse(output.raw());
		assert.equal(exit, 0, output.raw());
		return report;
	};
	return { invoke, config, calls: () => serviceCalls };
}

test(
	"artifact commands use the configured builder App and remove only the selected fixture directory",
	BUDGET,
	async () => {
		const { root, id, code, debug, scope, files, before } = artifactWorld();
		const { invoke, config, calls } = artifactCommands(root, scope);
		const lock = takeWatchLock(root, process.pid, false);
		assert.ok(typeof lock !== "string");
		try {
			const inventory = await invoke("artifact-preview", "--expanded", "--inventory-only");
			assert.equal(inventory.kind, "artifact-inventory");
			assert.equal(inventory.inventory.rows[0]?.mergedPR, 41);
			assert.equal(inventory.runs, undefined);
			assert.equal(lock.held(), true);
			assert.ok(existsSync(debug));
		} finally {
			lock.release();
		}

		const preview = await invoke("artifact-preview");
		assert.equal(preview.kind, "artifacts");
		const candidate = preview.runs.find((run: { id: string }) => run.id === `cargo-debug+${id}`);
		assert.equal(candidate?.state, "eligible");
		assert.ok(candidate.proof);
		const selection = `${candidate.id}:${candidate.proof}`;
		const applied = await invoke("artifact-apply", "--candidate", selection);
		assert.deepEqual(
			applied.runs.map((run: { id: string; state: string }) => [run.id, run.state]),
			[[candidate.id, "removed"]],
		);
		assert.equal(existsSync(debug), false);
		assert.equal(existsSync(join(code, "target/debug")), true);
		assert.deepEqual(
			files.map((file) => readFileSync(file)),
			before,
		);
		assert.equal((await invoke("artifact-apply", "--candidate", selection)).runs[0]?.state, "absent");
		const strictCalls = calls();
		await checkManualStore(code, id, invoke);
		const manualStore = join(code, "../home/pnpm-store");
		mkdirSync(manualStore, { recursive: true });
		const currentConfig = JSON.parse(readFileSync(config, "utf8"));
		writeFileSync(config, JSON.stringify({ ...currentConfig, repositories: ["octo/other"] }));
		const denied = await invoke("manual-preview", "--run", id);
		assert.equal(
			denied.runs.find((run: { id: string }) => run.id === `manual-pnpm-store+${id}`)?.reason,
			"repository-unavailable",
		);
		assert.equal(existsSync(manualStore), true);
		assert.equal(calls(), strictCalls, "manual commands must not call Git or GitHub");
		assert.deepEqual(
			files.map((file) => readFileSync(file)),
			before,
		);
	},
);

async function checkManualStore(
	code: string,
	id: string,
	invoke: (mode: "manual-remove", ...args: string[]) => Promise<CleanupReport>,
) {
	const store = join(code, "../home/pnpm-store");
	mkdirSync(store, { recursive: true });
	writeFileSync(join(store, "custom"), "local data");
	const result = await invoke("manual-remove", "--candidate", `manual-pnpm-store+${id}:${REPO}`);
	assert.equal(result.kind, "manual");
	assert.equal(result.runs[0]?.state, "removed");
	assert.equal(existsSync(store), false);
}

// A transiently incomplete macOS process census can block an idle fixture. Never retry apply.
function idlePreview(read: () => CleanupReport) {
	let report = read();
	for (let left = 2; left > 0 && report.runs.some((row) => row.reason === "process"); left--) {
		report = read();
	}
	return report;
}

function manualWorld() {
	const world = artifactWorld();
	const { code, id, scope } = world;
	const cargo = join(code, "target");
	const tauri = join(code, "src-tauri/target");
	const modules = join(code, "node_modules");
	mkdirSync(tauri, { recursive: true });
	mkdirSync(join(modules, "custom-package"), { recursive: true });
	const cargoData = join(cargo, "debug", "manual-notes.txt");
	const tauriData = join(tauri, "bundle.txt");
	const moduleData = join(modules, "custom-package", "local-patch.txt");
	writeFileSync(cargoData, "custom cargo data\n");
	writeFileSync(tauriData, "custom tauri data\n");
	writeFileSync(moduleData, "custom dependency data\n");
	let hostLookups = 0;
	const local = {
		...scope,
		manualRepositories: [REPO],
		host: () => {
			hostLookups++;
			return undefined;
		},
	};
	const checked = (report: CleanupReport) => {
		assert.equal(hostLookups, 0, "manual cleanup must not consult hosts");
		return report;
	};
	const preview = () =>
		checked(idlePreview(() => performCleanup(local, cleanupRequest("manual-preview", false, [], []))));
	const apply = (...candidates: string[]) =>
		checked(performCleanup(local, cleanupRequest("manual-apply", false, candidates, [])));
	const cargoId = `manual-cargo-target+${id}`;
	const tauriId = `manual-tauri-target+${id}`;
	const moduleId = `manual-node-modules+${id}`;
	return {
		...world,
		local,
		cargo,
		tauri,
		modules,
		cargoData,
		tauriData,
		moduleData,
		preview,
		apply,
		cargoId,
		tauriId,
		moduleId,
	};
}

test(
	"manual cleanup removes selected whole directories, including custom data, without touching Git or records",
	BUDGET,
	() => {
		const {
			code,
			scope,
			id,
			cargo,
			tauri,
			modules,
			cargoData,
			tauriData,
			moduleData,
			preview,
			apply,
			cargoId,
			tauriId,
			moduleId,
			files,
			before,
		} = manualWorld();
		const report = preview();
		assert.equal(report.version, 1);
		assert.equal(report.kind, "manual");
		const selected = [cargoId, tauriId, moduleId].map((candidate) => {
			const row = report.runs.find((r) => r.id === candidate);
			assert.equal(row?.state, "eligible", row?.reason);
			assert.equal(row.reason, "manual-risk");
			assert.ok(row.proof);
			return row.proof;
		});
		const [cargoProof, tauriProof, moduleProof] = selected;
		assert.deepEqual(
			[cargoData, tauriData, moduleData].map((file) => readFileSync(file, "utf8")),
			["custom cargo data\n", "custom tauri data\n", "custom dependency data\n"],
		);

		// Incremental cleanup cannot authorize deleting an entire target, or accept its ID.
		const artifactId = `cargo-release+${id}`;
		const artifactReport = idlePreview(() => performCleanup(scope, cleanupRequest("artifact-preview", false, [], [])));
		const artifactProof = artifactReport.runs.find((r) => r.id === artifactId)?.proof;
		assert.ok(artifactProof);
		assert.throws(() => cleanupRequest("artifact-apply", false, [`${cargoId}:${cargoProof}`], []));
		assert.throws(() => cleanupRequest("manual-apply", false, [`${artifactId}:${artifactProof}`], []));
		assert.equal(apply(`${cargoId}:${artifactProof}`).runs[0]?.state, "blocked");
		assert.equal(apply(`${cargoId}:${tauriProof}`).runs[0]?.state, "blocked");
		assert.equal(readFileSync(cargoData, "utf8"), "custom cargo data\n");

		const applied = apply(`${cargoId}:${cargoProof}`, `${moduleId}:${moduleProof}`);
		assert.equal(applied.kind, "manual");
		for (const row of applied.runs) {
			assert.equal(row.state, "removed", row.reason);
		}
		assert.deepEqual(
			applied.runs.map(({ id, state }) => [id, state]).sort(),
			[
				[cargoId, "removed"],
				[moduleId, "removed"],
			].sort(),
		);
		assert.equal(existsSync(cargo), false);
		assert.equal(existsSync(modules), false);
		assert.equal(readFileSync(tauriData, "utf8"), "custom tauri data\n");
		for (const [i, file] of files.entries()) {
			if (!file.startsWith(`${cargo}/`)) {
				assert.deepEqual(readFileSync(file), before[i], file);
			}
		}
		assert.equal(existsSync(join(code, "src-tauri")), true);

		const freshTauri = preview().runs.find((r) => r.id === tauriId);
		assert.ok(freshTauri?.proof, freshTauri?.reason);
		assert.equal(apply(`${tauriId}:${freshTauri.proof}`).runs[0]?.state, "removed");
		assert.equal(existsSync(tauri), false);
		assert.equal(existsSync(join(code, "src-tauri")), true);
	},
);

test("manual cleanup flags nested Git but refuses quarantine, expired and oversized selections", BUDGET, () => {
	const { code, cargo, modules, preview, apply, cargoId, moduleId, files, before } = manualWorld();
	const proof = preview().runs.find((row) => row.id === cargoId)?.proof;
	assert.ok(proof);
	assert.throws(() => apply(), /candidate-count/);
	assert.throws(() => apply(...Array(65).fill(`${cargoId}:${proof}`)), /candidate-count/);
	assert.equal(apply(`${cargoId}:1.${proof.split(".")[1]}`).runs[0]?.state, "blocked");
	const nested = join(cargo, "debug", ".git");
	mkdirSync(nested);
	writeFileSync(join(nested, "HEAD"), "ref: refs/heads/main\n");
	symlinkSync(join(code, ".git"), join(nested, "outside"));
	assert.equal(apply(`${cargoId}:${proof}`).runs[0]?.state, "blocked");
	mkdirSync(join(modules, ".retiring-saved"));
	const rows = preview().runs;
	assert.equal(rows.find((row) => row.id === moduleId)?.state, "blocked");
	const row = rows.find((candidate) => candidate.id === cargoId);
	assert.ok(row?.proof, row?.reason);
	assert.equal(row.nestedGit, true);
	assert.equal(apply(`${cargoId}:${row.proof}`).runs[0]?.state, "removed");
	assert.equal(existsSync(cargo), false);
	for (const [i, file] of files.entries()) {
		if (!file.startsWith(`${cargo}/`)) {
			assert.deepEqual(readFileSync(file), before[i], file);
		}
	}
});

test("manual cleanup blocks an open file elsewhere in the same workspace", BUDGET, () => {
	const { code, cargoId, cargoData, preview, apply, local } = manualWorld();
	const row = preview().runs.find((candidate) => candidate.id === cargoId);
	assert.ok(row?.proof, row?.reason);
	const fd = openSync(join(code, "local.txt"), "r");
	try {
		assert.equal(apply(`${cargoId}:${row.proof}`).runs[0]?.reason, "process");
		const direct = cleanupRequest("manual-remove", false, [`${cargoId}:${REPO}`], []);
		assert.equal(performCleanup(local, direct).runs[0]?.reason, "process");
		assert.equal(readFileSync(cargoData, "utf8"), "custom cargo data\n");
	} finally {
		closeSync(fd);
	}
});

test("manual cleanup revalidates the tree and local records without requiring a merge or Git checkout", BUDGET, () => {
	const { root, id, code, cargo, modules, moduleData, cargoData, preview, apply, cargoId, moduleId, local } =
		manualWorld();
	const proofFor = (report: CleanupReport, id: string) => {
		const row = report.runs.find((r) => r.id === id);
		assert.equal(row?.state, "eligible", row?.reason);
		assert.ok(row.proof);
		return row.proof;
	};
	const direct = (id: string, repository = REPO) => cleanupRequest("manual-remove", false, [`${id}:${repository}`], []);
	assert.equal(performCleanup(local, direct(cargoId, "another/alpha")).runs[0]?.reason, "identity");
	assert.equal(readFileSync(cargoData, "utf8"), "custom cargo data\n");
	const initial = preview();
	const cargoProof = proofFor(initial, cargoId);
	const moduleProof = proofFor(initial, moduleId);
	const added = join(cargo, "added-after-preview.txt");
	writeFileSync(added, "new local data\n");
	assert.equal(apply(`${cargoId}:${cargoProof}`).runs[0]?.state, "blocked");
	assert.equal(readFileSync(added, "utf8"), "new local data\n");

	const unconfigured = { ...local, manualRepositories: ["octo/other"] };
	const deniedPreview = performCleanup(unconfigured, cleanupRequest("manual-preview", false, [], []));
	assert.equal(deniedPreview.runs.find((r) => r.id === moduleId)?.reason, "repository-unavailable");
	assert.equal(
		performCleanup(unconfigured, cleanupRequest("manual-apply", false, [`${moduleId}:${moduleProof}`], [])).runs[0]
			?.reason,
		"repository-unavailable",
	);
	assert.equal(readFileSync(moduleData, "utf8"), "custom dependency data\n");

	const external = realpathSync(tempFolderOfATest("manual-link-"));
	writeFileSync(join(external, "keep.txt"), "not part of this checkout\n");
	const parked = join(code, "saved-node-modules");
	renameSync(modules, parked);
	symlinkSync(external, modules);
	assert.equal(apply(`${moduleId}:${moduleProof}`).runs[0]?.state, "blocked");
	assert.equal(performCleanup(local, direct(moduleId)).runs[0]?.reason, "unsafe-tree");
	assert.equal(realpathSync(modules), external);
	assert.equal(readFileSync(join(external, "keep.txt"), "utf8"), "not part of this checkout\n");
	unlinkSync(modules);
	renameSync(parked, modules);

	const gitMetadata = join(code, ".git");
	renameSync(gitMetadata, join(root, "parked-git"));
	const currentModuleProof = proofFor(preview(), moduleId);
	const { record } = runFolderOf(root, id);
	const recordFile = join(record, "local.json");
	const original = readFileSync(recordFile);
	writeFileSync(recordFile, JSON.stringify({ ...JSON.parse(original.toString()), pushing: "a".repeat(40) }));
	assert.equal(apply(`${moduleId}:${currentModuleProof}`).runs[0]?.reason, "pending");
	assert.equal(readFileSync(moduleData, "utf8"), "custom dependency data\n");
	writeFileSync(recordFile, original);
	const fresh = preview();
	const removed = apply(`${moduleId}:${proofFor(fresh, moduleId)}`).runs[0];
	assert.equal(removed?.state, "removed", removed?.reason);

	const freshCargo = proofFor(fresh, cargoId);
	unlinkSync(join(record, "over"));
	const active = apply(`${cargoId}:${freshCargo}`).runs[0];
	assert.equal(active?.state, "active");
	assert.equal(active.proof, undefined);
	assert.equal(performCleanup(local, direct(cargoId)).runs[0]?.state, "active");
	assert.equal(readFileSync(cargoData, "utf8"), "custom cargo data\n");
});

test("manual pages narrow the server inventory and cannot authorize apply", () => {
	const { local: scope, id, cargoId } = manualWorld();
	const handshake = { version: 1 as const, root: scope.root, scope: "scope", pid: 7, generation: "fixture" };
	const page = (previewRuns: string[], mode = "manual-preview", candidates: string[] = []) =>
		parseCleanupRequest(JSON.stringify({ handshake, mode, legacy: false, candidates, previewRuns }), handshake);
	assert.deepEqual(performCleanup(scope, page(["../other"])).runs, []);
	assert.ok(performCleanup(scope, page([id])).runs.some((row) => row.id === cargoId));
	assert.throws(() => page([id, id]), /invalid-cleanup-request/);
	assert.throws(() => page([]), /invalid-cleanup-request/);
	assert.throws(() => page(Array.from({ length: 65 }, (_, i) => String(i))), /invalid-cleanup-request/);
	const candidate = `${cargoId}:${now + 60_000}.${"a".repeat(64)}`;
	assert.throws(() => page([id], "manual-apply", [candidate]), /invalid-cleanup-request/);
	assert.throws(() => page([id], "manual-remove", [`${cargoId}:${REPO}`]), /invalid-cleanup-request/);
	assert.throws(() => cleanupRequest("manual-remove", false, [candidate], []), /invalid-or-duplicate-candidate/);
	assert.throws(
		() => cleanupRequest("manual-remove", false, [`cargo-debug+${id}:${REPO}`], []),
		/invalid-or-duplicate-candidate/,
	);
	assert.throws(() => page([id], "artifact-preview"), /invalid-cleanup-request/);
});

function previewClient(root: string) {
	const home = tempFolderOfATest("manual-pages-");
	const config = join(home, "cleanup.json");
	writeFileSync(
		config,
		JSON.stringify({
			repositories: [REPO],
			models: { workhorse: { provider: "fake", model: "fake-model", thinking: "medium" } },
		}),
	);
	const watch = {
		...theBuilderAppIn(home),
		home,
		git,
		platform: process.platform,
		hostName: "fixture.local",
		build: "b0b0b0b",
		environment: { LIMEN_CONFIG: config, LIMEN_RUNS_DIR: root },
		now: Date.now,
		gh: () => assert.fail("unexpected standalone preview"),
		print: () => undefined,
		sleep: async () => undefined,
	};
	return watch;
}

test("manual CLI checks the focused run last and discards earlier pages on generation loss", BUDGET, async () => {
	const root = realpathSync(tempFolderOfATest("lac-", undefined, "/tmp"));
	const ids = Array.from({ length: 13 }, (_, i) => putRun(root, { repository: REPO, issue: i + 1, started: now }));
	const watch = previewClient(root);
	const lock = takeWatchLock(root);
	assert.ok(typeof lock !== "string");
	const { dir, path } = cleanupSocketPath(root);
	mkdirSync(dir, { mode: 0o700 });
	const pages: string[][] = [];
	const server = createServer((socket) => {
		let buffer = "";
		socket.setEncoding("utf8").on("data", (chunk) => {
			buffer += chunk;
			if (!buffer.endsWith("\n")) {
				return;
			}
			const { previewRuns } = JSON.parse(buffer);
			pages.push(previewRuns);
			const runs = previewRuns.map((run: string) => ({ run, id: `manual-cargo-target+${run}` }));
			const reply =
				pages.length === 4
					? { error: "incompatible-watch-scope-or-generation" }
					: { result: { version: 1, kind: "manual", runs } };
			socket.end(`${JSON.stringify(reply)}\n`);
		});
	});
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve));
	try {
		const focus = ids.toSorted()[0] as string;
		for (const expected of [0, 1]) {
			const output = scriptedTerminal();
			const exit = await cleanupCommand("manual-preview", ["--json", "--last-run", focus], {
				terminal: output.terminal,
				watch,
			});
			assert.equal(exit, expected, output.raw());
			const report = JSON.parse(output.raw());
			assert.deepEqual(
				report.runs.map((row: { run: string }) => row.run),
				expected ? [] : [...ids.toSorted().slice(1), focus],
			);
			if (expected) {
				assert.equal(report.error, "incompatible-watch-scope-or-generation");
			}
		}
		assert.deepEqual(
			pages.map((page) => page.length),
			[12, 1, 12, 1],
		);
		const output = scriptedTerminal();
		assert.equal(
			await cleanupCommand("manual-preview", ["--json", "--run", focus], { terminal: output.terminal, watch }),
			0,
		);
		assert.deepEqual(
			JSON.parse(output.raw()).runs.map((row: { run: string }) => row.run),
			[focus],
		);
		assert.deepEqual(pages.slice(4), [[focus]]);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		lock.release();
	}
});

test("artifact request rejects mixed targets, duplicates and over-limit selection", () => {
	const handshake = { version: 1 as const, root: "/fixture", scope: "scope", pid: 7, generation: "fixture" };
	const proof = `${now + 60_000}.${"a".repeat(64)}`;
	const target = `cargo-debug+alpha-7-builder-1:${proof}`;
	const candidates = Array.from({ length: 65 }, (_, i) => `cargo-debug+alpha-${i + 1}-builder-1:${proof}`);
	const request = (work: string[], projects: string[] = [], legacy = false) =>
		parseCleanupRequest(
			JSON.stringify({ handshake, mode: "artifact-apply", legacy, candidates: work, e2eCandidates: projects }),
			handshake,
		);
	assert.equal(request(candidates.slice(0, 64)).candidates.length, 64);
	assert.throws(() => request(candidates), /cleanup-candidate-count/);
	assert.throws(() => request([]), /cleanup-candidate-count/);
	assert.throws(() => request([target, target]), /invalid-or-duplicate-candidate/);
	assert.throws(() => request([target, `alpha-7-builder-1:${proof}`]), /invalid-artifact-request/);
	assert.throws(() => request([target], [`project:${proof}`]), /invalid-artifact-request/);
	assert.throws(() => request([target], [], true), /invalid-artifact-request/);
	assert.throws(() => cleanupRequest("apply", false, [target], []), /invalid-artifact-request/);
});

test("manual removal treats incomplete or mismatched watch results as unknown without retrying", BUDGET, async () => {
	const root = realpathSync(tempFolderOfATest("lac-", undefined, "/tmp"));
	const handshake = { version: 1 as const, root, scope: "scope", pid: process.pid, generation: "fixture" };
	const { dir, path } = cleanupSocketPath(root);
	mkdirSync(dir, { mode: 0o700 });
	const id = "manual-cargo-target+alpha-7-builder-1";
	const row = { id, repository: REPO, state: "removed" };
	const replies = [
		[],
		[{ ...row, id: "manual-node-modules+alpha-7-builder-1" }],
		[{ ...row, repository: "other/alpha" }],
	];
	let seen = 0;
	const server = createServer((socket) => {
		socket.once("data", () => {
			const result = { version: 1, kind: "manual", runs: replies[seen++] };
			socket.end(`${JSON.stringify({ result })}\n`);
		});
	});
	await once(server.listen(path), "listening");
	try {
		const request = cleanupRequest("manual-remove", false, [`${id}:${REPO}`], []);
		for (let i = 0; i < replies.length; i++) {
			await assert.rejects(requestWatchCleanup(handshake, request), /apply-result-unknown-see-cleanup-status/);
			assert.equal(seen, i + 1);
		}
	} finally {
		await server[Symbol.asyncDispose]();
	}
});

test("artifact preview does not accept a workspace reply or retry against an older watch", BUDGET, async () => {
	const root = realpathSync(tempFolderOfATest("lac-", undefined, "/tmp"));
	const handshake = { version: 1 as const, root, scope: "scope", pid: process.pid, generation: "old" };
	const { dir, path } = cleanupSocketPath(root);
	mkdirSync(dir, { mode: 0o700 });
	const seen: string[] = [];
	const server = createServer((socket) => {
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("data", (text) => {
			buffer += text;
			if (buffer.endsWith("\n")) {
				const request = JSON.parse(buffer);
				seen.push(request.mode);
				socket.end(
					`${JSON.stringify(seen.length === 1 ? { error: "invalid-cleanup-request" } : { result: cleanupStatus(root) })}\n`,
				);
			}
		});
	});
	await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve));
	try {
		const request = cleanupRequest("artifact-preview", false, [], []);
		await assert.rejects(requestWatchCleanup(handshake, request), /invalid-cleanup-request/);
		await assert.rejects(requestWatchCleanup(handshake, request), /incompatible-or-unavailable-watch-socket/);
		assert.deepEqual(seen, ["artifact-preview", "artifact-preview"]);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});
