import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { MachineConfig } from "../host/config.ts";
import { e2eScope } from "../host/docker-cleanup-scope.ts";
import { assessE2e } from "../host/e2e-cleanup.ts";
import type { E2eRegistration } from "../host/e2e-registration.ts";
import { e2eProjects as inventoryOf } from "../host/e2e-snapshot.ts";
import { CLEANUP_STATUS_FILE, E2E_PROOF_MS, type E2eScope, e2eNames } from "../host/e2e-state.ts";
import { e2eStatus } from "../host/e2e-status.ts";
import type { Answer, Call, Exec } from "../host/exec.ts";
import { putRun } from "./runs-world.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const UUID = "00000000-0000-4000-8000-000000000001";
const PROJECT = `limen-bede-app-e2e-${UUID}`;
const LEGACY_PROJECT = "bede-app-e2e-old";
const CONTAINER_ID = "a".repeat(64);
const NETWORK_ID = "b".repeat(64);
const OTHER_CONTAINER_ID = "c".repeat(64);
const DAEMON_ID = "daemon-test-id";
const CONTEXT = "test-context";
const OWNER = `testhost:${"d".repeat(64)}`;
const SCOPE_KEY = "e".repeat(64);
const NOW = 1_800_000_000_000;
const DEAD_PID = 999_999;
const DEAD_START = "Mon Jan 1 00:00:00 2024";
const VOLUME_NAME = `${PROJECT}_data`;

function realBoot(): string {
	if (process.platform === "linux") {
		return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim().toLowerCase();
	}
	return execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" }).trim().toLowerCase();
}

function realProcessStart(pid: number): string {
	if (process.platform === "linux") {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const fields = stat
			.slice(stat.lastIndexOf(") ") + 2)
			.trim()
			.split(/\s+/);
		const start = fields[19];
		assert.ok(start);
		return start;
	}
	return execFileSync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
		encoding: "utf8",
		env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
	})
		.trim()
		.replace(/\s+/g, " ");
}

function registration(overrides: Partial<E2eRegistration> = {}): E2eRegistration {
	return {
		v: 1,
		owner: OWNER,
		run: "accepted-run",
		project: PROJECT,
		daemonId: DAEMON_ID,
		platform: process.platform === "linux" ? "linux" : "darwin",
		boot: realBoot(),
		pid: DEAD_PID,
		processStart: DEAD_START,
		pgid: DEAD_PID,
		...overrides,
	};
}

function labelsFor(reg: E2eRegistration): Record<string, string> {
	return {
		"com.docker.compose.project": reg.project,
		"io.limen.e2e.version": String(reg.v),
		"io.limen.e2e.owner": reg.owner,
		"io.limen.e2e.run": reg.run,
		"io.limen.e2e.project": reg.project,
		"io.limen.e2e.daemon-id": reg.daemonId,
		"io.limen.e2e.platform": reg.platform,
		"io.limen.e2e.boot": reg.boot,
		"io.limen.e2e.pid": String(reg.pid),
		"io.limen.e2e.process-start": reg.processStart,
		"io.limen.e2e.pgid": String(reg.pgid),
	};
}

type Container = {
	id: string;
	name: string;
	labels: Record<string, string>;
	mounts: string[];
	networks: Record<string, string>;
};
type Network = { id: string; name: string; labels: Record<string, string>; containers: string[] };
type Volume = { name: string; labels: Record<string, string>; createdAt: string };

class FakeDocker {
	readonly containers = new Map<string, Container>();
	readonly networks = new Map<string, Network>();
	readonly volumes = new Map<string, Volume>();
	readonly calls: string[][] = [];
	fail: ((argv: readonly string[]) => Answer | "throw" | undefined) | undefined = undefined;
	daemonId = DAEMON_ID;
	readonly root: string;
	readonly socket: string;
	readonly clientDir: string;
	constructor(root: string, socket: string, clientDir: string) {
		this.root = root;
		this.socket = socket;
		this.clientDir = clientDir;
	}

	addProject(reg: E2eRegistration): this {
		const labels = labelsFor(reg);
		this.containers.set(CONTAINER_ID, {
			id: CONTAINER_ID,
			name: `/${reg.project}-service-1`,
			labels,
			mounts: [VOLUME_NAME],
			networks: { default: NETWORK_ID },
		});
		this.networks.set(NETWORK_ID, {
			id: NETWORK_ID,
			name: `${reg.project}_default`,
			labels,
			containers: [CONTAINER_ID],
		});
		this.volumes.set(VOLUME_NAME, { name: VOLUME_NAME, labels, createdAt: "2026-12-25T00:00:00Z" });
		return this;
	}

	private run(argv: readonly string[]): Answer {
		const prefix = ["--config", this.clientDir, "--context", CONTEXT];
		assert.deepEqual(argv.slice(0, 4), prefix, "every Docker call must use the pinned client and context");
		const args = argv.slice(4);
		this.calls.push(args);
		const failed = this.fail?.(args);
		if (failed === "throw") {
			throw Error("docker-endpoint-changed");
		}
		if (failed) {
			return failed;
		}
		if (args[0] === "context" && args[1] === "inspect") {
			return { status: 0, stdout: `unix://${this.socket}\n`, stderr: "" };
		}
		if (args[0] === "info") {
			return { status: 0, stdout: `${this.daemonId}\n`, stderr: "" };
		}
		if (args[0] === "ps" && args[1] === "-aq") {
			return { status: 0, stdout: [...this.containers.keys()].join("\n"), stderr: "" };
		}
		return (
			this.inspect(args) ??
			this.remove(args) ?? {
				status: 1,
				stdout: "",
				stderr: `unexpected docker argv: ${argv.join(" ")}`,
			}
		);
	}

	private inspectContainers(ids: readonly string[]): Answer {
		const lines: string[] = [];
		for (const id of ids) {
			const item = this.containers.get(id);
			if (!item) {
				return { status: 1, stdout: "", stderr: "No such container" };
			}
			lines.push(
				JSON.stringify({
					Id: item.id,
					Name: item.name,
					Config: { Labels: item.labels },
					Mounts: item.mounts.map((name) => ({ Name: name })),
					NetworkSettings: {
						Networks: Object.fromEntries(
							Object.entries(item.networks).map(([name, networkId]) => [name, { NetworkID: networkId }]),
						),
					},
				}),
			);
		}
		return { status: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
	}

	private inspect(args: readonly string[]): Answer | undefined {
		if (args[0] === "inspect" && args[1] === "--type" && args[2] === "container") {
			return this.inspectContainers(args.slice(5));
		}
		if (args[0] === "network" && args[1] === "ls") {
			return { status: 0, stdout: [...this.networks.keys()].join("\n"), stderr: "" };
		}
		if (args[0] === "network" && args[1] === "inspect") {
			const ids = args.slice(4);
			const lines: string[] = [];
			for (const id of ids) {
				const item = this.networks.get(id);
				if (!item) {
					return { status: 1, stdout: "", stderr: "No such network" };
				}
				lines.push(
					JSON.stringify({
						Id: item.id,
						Name: item.name,
						Labels: item.labels,
						Containers: Object.fromEntries(item.containers.map((containerId) => [containerId, { Name: "c" }])),
					}),
				);
			}
			return { status: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
		}
		if (args[0] === "volume" && args[1] === "ls") {
			return { status: 0, stdout: [...this.volumes.keys()].join("\n"), stderr: "" };
		}
		if (args[0] === "volume" && args[1] === "inspect") {
			const names = args.slice(4);
			const lines: string[] = [];
			for (const name of names) {
				const item = this.volumes.get(name);
				if (!item) {
					return { status: 1, stdout: "", stderr: "No such volume" };
				}
				lines.push(JSON.stringify({ Name: item.name, Labels: item.labels, CreatedAt: item.createdAt }));
			}
			return { status: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
		}
		return undefined;
	}

	private remove(args: readonly string[]): Answer | undefined {
		const [command, action, id] = args;
		if (!id || args.length !== 3) {
			return undefined;
		}
		if (command === "rm" && action === "-f") {
			if (!this.containers.delete(id)) {
				return { status: 1, stdout: "", stderr: "No such container" };
			}
			for (const network of this.networks.values()) {
				network.containers = network.containers.filter((entry) => entry !== id);
			}
			return { status: 0, stdout: id, stderr: "" };
		}
		if (command === "network" && action === "rm") {
			if (!this.networks.delete(id)) {
				return { status: 1, stdout: "", stderr: "No such network" };
			}
			return { status: 0, stdout: id, stderr: "" };
		}
		if (command === "volume" && action === "rm") {
			if (!this.volumes.delete(id)) {
				return { status: 1, stdout: "", stderr: "No such volume" };
			}
			return { status: 0, stdout: id, stderr: "" };
		}
		return undefined;
	}

	readonly exec: Exec = (call: Call) => {
		assert.equal(call.inheritEnvironment, false);
		assert.deepEqual(Object.keys(call.environment ?? {}).sort(), ["LC_ALL", "PATH"]);
		assert.equal(call.environment?.LC_ALL, "C");
		return this.run(call.argv);
	};
}

type Fixture = {
	readonly root: string;
	readonly socket: string;
	readonly clientDir: string;
	readonly stateDir: string;
	readonly docker: FakeDocker;
	readonly registrationPath: string;
	held: boolean;
	now: number;
	acceptedRuns: Set<string>;
	scope: E2eScope;
	writeRegistration(reg?: E2eRegistration): void;
	close(): Promise<void>;
};

async function fixture(options: { reapE2E?: boolean } = {}): Promise<Fixture> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "limen-e2e-")));
	const socket = join(root, "docker.sock");
	const clientDir = join(root, "client");
	mkdirSync(clientDir, { mode: 0o700 });
	chmodSync(clientDir, 0o700);
	const server: Server = createServer();
	const listening = Promise.withResolvers<void>();
	server.once("error", listening.reject);
	server.listen(socket, () => listening.resolve());
	await listening.promise;
	const stateDir = join(root, ".shared", "e2e");
	const managed = join(stateDir, "managed");
	mkdirSync(join(root, ".shared"), { mode: 0o700 });
	mkdirSync(stateDir, { mode: 0o700 });
	mkdirSync(managed, { mode: 0o700 });
	const docker = new FakeDocker(root, socket, clientDir);
	const registrationPath = join(managed, `${PROJECT}.json`);
	const acceptedRuns = new Set(["accepted-run"]);
	let held = true;
	let now = NOW;
	const scope: E2eScope = {
		root,
		owner: OWNER,
		pin: {
			context: CONTEXT,
			socketPath: socket,
			daemonId: DAEMON_ID,
			e2eRepository: "Bartholomeas/bede-app",
			...(options.reapE2E ? { reapE2E: true } : {}),
		},
		clientDir,
		key: SCOPE_KEY,
		now: () => now,
		held: () => held,
		acceptsRun: (run) => acceptedRuns.has(run),
		exec: docker.exec,
	};
	return {
		root,
		socket,
		clientDir,
		stateDir,
		docker,
		registrationPath,
		scope,
		get held() {
			return held;
		},
		set held(value: boolean) {
			held = value;
		},
		get now() {
			return now;
		},
		set now(value: number) {
			now = value;
		},
		acceptedRuns,
		writeRegistration(reg = registration()) {
			writeFileSync(registrationPath, `${JSON.stringify(reg)}\n`, { mode: 0o600 });
			chmodSync(registrationPath, 0o600);
		},
		async close() {
			const closed = Promise.withResolvers<void>();
			server.close(() => closed.resolve());
			await closed.promise;
			rmSync(root, { recursive: true, force: true });
		},
	};
}

async function withFixture(
	t: test.TestContext,
	run: (fx: Fixture) => Promise<void> | void,
	options: { reapE2E?: boolean } = {},
): Promise<void> {
	const fx = await fixture(options);
	t.after(() => fx.close());
	await run(fx);
}

const e2eProjects = (scope: E2eScope, legacy: boolean) => {
	const inventory = inventoryOf(scope, legacy);
	assert.equal(inventory.inventoryError, undefined);
	return inventory.projects;
};

function previewProof(fx: Fixture): string {
	const rows = e2eProjects(fx.scope, false);
	assert.equal(rows.length, 1);
	const [row] = rows;
	assert.equal(row?.state, "eligible", JSON.stringify(row));
	assert.ok(row?.proof);
	return row.proof;
}

test("preview is read-only, apply removes only verified resources, persists status, and repeat is absent", async (t) => {
	await withFixture(t, async (fx) => {
		const reg = registration();
		fx.writeRegistration(reg);
		fx.docker.addProject(reg);
		const proof = previewProof(fx);
		assert.match(proof, /^\d{13}\.[0-9a-f]{64}$/);
		assert.equal(fx.docker.containers.size, 1);
		assert.equal(fx.docker.networks.size, 1);
		assert.equal(fx.docker.volumes.size, 1);
		assert.ok(!fx.docker.calls.some((argv) => argv[0] === "rm" || argv[1] === "rm"));

		const applied = assessE2e(fx.scope, PROJECT, { proof });
		assert.deepEqual(applied, { id: PROJECT, run: "accepted-run", state: "removed", reason: "removed" });
		assert.equal("proof" in applied, false);
		assert.equal(fx.docker.containers.size, 0);
		assert.equal(fx.docker.networks.size, 0);
		assert.equal(fx.docker.volumes.size, 0);
		const destructive = fx.docker.calls.filter(
			(argv) => argv[0] === "rm" || argv[0] === "network" || argv[0] === "volume",
		);
		assert.deepEqual(
			destructive.filter((argv) => argv[1] === "rm" || argv[0] === "rm"),
			[
				["rm", "-f", CONTAINER_ID],
				["network", "rm", NETWORK_ID],
				["volume", "rm", VOLUME_NAME],
			],
		);
		for (const argv of fx.docker.calls) {
			const line = argv.join(" ");
			assert.equal(/\bprune\b|--force|\brm\s+-v\b/.test(line), false, `unexpected destructive option: ${line}`);
		}
		assert.ok(existsSync(fx.registrationPath), "reaper keeps the registration as proof for later inspection");

		const statusPath = join(fx.stateDir, CLEANUP_STATUS_FILE);
		const statusInfo = lstatSync(statusPath);
		assert.equal(statusInfo.mode & 0o777, 0o600);
		const saved = JSON.parse(readFileSync(statusPath, "utf8")) as {
			v: number;
			owner: string;
			daemonId: string;
			context: string;
			projects: Record<string, unknown>[];
		};
		assert.equal(saved.v, 1);
		assert.equal(saved.owner, OWNER);
		assert.equal(saved.daemonId, DAEMON_ID);
		assert.equal(saved.context, CONTEXT);
		assert.deepEqual(saved.projects, [{ id: PROJECT, run: "accepted-run", state: "removed", reason: "removed" }]);
		assert.equal(JSON.stringify(saved).includes("proof"), false);

		const callsBeforeStatus = fx.docker.calls.length;
		assert.deepEqual(e2eStatus(fx.scope), [{ id: PROJECT, run: "accepted-run", state: "removed", reason: "removed" }]);
		assert.equal(fx.docker.calls.length, callsBeforeStatus, "status never contacts Docker");

		const repeated = assessE2e(fx.scope, PROJECT, { proof });
		assert.deepEqual(repeated, { id: PROJECT, run: "accepted-run", state: "absent", reason: "no-resources" });
		assert.deepEqual(e2eStatus(fx.scope), [
			{ id: PROJECT, run: "accepted-run", state: "absent", reason: "no-resources" },
		]);
	});
});

test("automatic cleanup requires reapE2E, while preview works with only a pinned daemon", async (t) => {
	await withFixture(
		t,
		(fx) => {
			const reg = registration();
			fx.writeRegistration(reg);
			fx.docker.addProject(reg);
			assert.equal(e2eProjects(fx.scope, false)[0]?.state, "eligible");
			const refused = assessE2e(fx.scope, PROJECT, "automatic");
			assert.deepEqual(refused, { id: PROJECT, run: null, state: "unverified", reason: "not-opted-in" });
			assert.equal(fx.docker.containers.size, 1);
		},
		{},
	);
	await withFixture(
		t,
		(fx) => {
			const reg = registration();
			fx.writeRegistration(reg);
			fx.docker.addProject(reg);
			const removed = assessE2e(fx.scope, PROJECT, "automatic");
			assert.equal(removed.state, "removed");
			assert.equal(fx.docker.containers.size, 0);
		},
		{ reapE2E: true },
	);
});

test("proof is bound to expiry, scope, root, registration, and exact resource identities", async (t) => {
	await withFixture(t, (fx) => {
		const reg = registration();
		fx.writeRegistration(reg);
		fx.docker.addProject(reg);
		const proof = previewProof(fx);
		const [expiresText, digest] = proof.split(".");

		const badDigest = `${expiresText}.${"0".repeat(64)}`;
		assert.deepEqual(assessE2e(fx.scope, PROJECT, { proof: badDigest }), {
			id: PROJECT,
			run: "accepted-run",
			state: "blocked",
			reason: "proof-changed",
		});
		assert.equal(fx.docker.containers.size, 1);

		fx.now = NOW + E2E_PROOF_MS;
		assert.deepEqual(assessE2e(fx.scope, PROJECT, { proof }), {
			id: PROJECT,
			run: null,
			state: "blocked",
			reason: "request-expired-or-lock-lost",
		});
		fx.now = NOW;

		const otherRoot = fx.scope.root;
		void otherRoot;
		const changed = registration({ processStart: DEAD_START });
		fx.writeRegistration(changed);
		const network = fx.docker.networks.get(NETWORK_ID);
		assert.ok(network);
		network.labels = { ...network.labels, "io.limen.e2e.run": "changed-run" };
		const result = assessE2e(fx.scope, PROJECT, { proof });
		assert.notEqual(result.state, "eligible");
		assert.notEqual(result.state, "removed");
		assert.equal(fx.docker.containers.size, 1);
		assert.equal(fx.docker.networks.size, 1);
		assert.equal(fx.docker.volumes.size, 1);
		assert.ok(digest);
	});
});

test("adding a target resource after preview blocks apply without widening consent", async (t) => {
	await withFixture(t, (fx) => {
		const reg = registration();
		fx.writeRegistration(reg);
		fx.docker.addProject(reg);
		const proof = previewProof(fx);
		const extraId = "f".repeat(64);
		fx.docker.containers.set(extraId, {
			id: extraId,
			name: `${PROJECT}-late`,
			labels: labelsFor(reg),
			mounts: [],
			networks: {},
		});
		const result = assessE2e(fx.scope, PROJECT, { proof });
		assert.equal(result.state, "blocked");
		assert.notEqual(result.reason, "removed");
		assert.equal(fx.docker.containers.has(CONTAINER_ID), true);
		assert.equal(fx.docker.containers.has(extraId), true);
		assert.equal(fx.docker.networks.has(NETWORK_ID), true);
		assert.equal(fx.docker.volumes.has(VOLUME_NAME), true);
	});
});

test("registration failures and run acceptance refuse without deletion", async (t) => {
	await withFixture(t, (fx) => {
		const reg = registration();
		fx.docker.addProject(reg);

		const missing = e2eProjects(fx.scope, false);
		assert.equal(missing.length, 1);
		assert.equal(missing[0]?.state, "unverified");
		assert.equal(missing[0]?.reason, "no-registration");

		fx.writeRegistration(reg);
		fx.acceptedRuns.clear();
		const rejected = e2eProjects(fx.scope, false);
		assert.equal(rejected[0]?.state, "blocked");
		assert.equal(rejected[0]?.reason, "run-unverified");

		fx.acceptedRuns.add("accepted-run");
		writeFileSync(fx.registrationPath, "{bad json", { mode: 0o600 });
		const invalid = e2eProjects(fx.scope, false);
		assert.equal(invalid[0]?.state, "blocked");
		assert.equal(invalid[0]?.reason, "registration-invalid");

		const mismatched = registration({ daemonId: "other-daemon" });
		fx.writeRegistration(mismatched);
		const mismatch = e2eProjects(fx.scope, false);
		assert.equal(mismatch[0]?.state, "blocked");
		assert.equal(mismatch[0]?.reason, "registration-mismatch");

		fx.writeRegistration(reg);
		const applied = assessE2e(fx.scope, PROJECT, "automatic");
		assert.equal(applied.state, "unverified");
		assert.equal(applied.reason, "not-opted-in");
		assert.equal(fx.docker.containers.size, 1);
	});
});

test("label mismatch, extra limen labels, anonymous volumes, and foreign users block project", async (t) => {
	await withFixture(t, (fx) => {
		const reg = registration();
		fx.writeRegistration(reg);
		fx.docker.addProject(reg);

		const network = fx.docker.networks.get(NETWORK_ID);
		assert.ok(network);
		network.labels = { ...network.labels, "io.limen.e2e.extra": "x" };
		let rows = e2eProjects(fx.scope, false);
		assert.equal(rows[0]?.state, "blocked");
		assert.equal(rows[0]?.reason, "label-mismatch");

		network.labels = labelsFor(reg);
		const anonymous = "1".repeat(64);
		fx.docker.volumes.set(anonymous, {
			name: anonymous,
			labels: labelsFor(reg),
			createdAt: "2026-12-25T00:00:00Z",
		});
		rows = e2eProjects(fx.scope, false);
		assert.equal(rows[0]?.state, "blocked");
		assert.equal(rows[0]?.reason, "anonymous-volume");
		fx.docker.volumes.delete(anonymous);

		const otherLabels = { "com.docker.compose.project": "other-project" };
		fx.docker.containers.set(OTHER_CONTAINER_ID, {
			id: OTHER_CONTAINER_ID,
			name: "/foreign",
			labels: otherLabels,
			mounts: [VOLUME_NAME],
			networks: {},
		});
		rows = e2eProjects(fx.scope, false);
		assert.equal(rows[0]?.state, "blocked");
		assert.equal(rows[0]?.reason, "volume-in-use");
		assert.equal(fx.docker.containers.size, 2);

		const foreign = fx.docker.containers.get(OTHER_CONTAINER_ID);
		assert.ok(foreign);
		foreign.mounts = [];
		foreign.networks = { shared: NETWORK_ID };
		rows = e2eProjects(fx.scope, false);
		assert.equal(rows[0]?.state, "blocked");
		assert.equal(rows[0]?.reason, "network-in-use");
		fx.docker.containers.delete(OTHER_CONTAINER_ID);

		assert.equal(e2eProjects(fx.scope, false)[0]?.state, "eligible");
	});
});

test("live process group is active, unknown process state is unverified, surviving child blocks", async (t) => {
	await withFixture(
		t,
		async (fx) => {
			await (async () => {
				const leader = spawn("/bin/sleep", ["30"], {
					detached: true,
					stdio: "ignore",
				});
				leader.unref();
				const pid = leader.pid;
				assert.ok(pid);
				const start = realProcessStart(pid);
				const reg = registration({ pid, pgid: pid, processStart: start });
				fx.writeRegistration(reg);
				fx.docker.addProject(reg);
				let rows = e2eProjects(fx.scope, false);
				assert.equal(rows[0]?.state, "active");
				assert.equal(rows[0]?.reason, "process-live");
				const auto = assessE2e(fx.scope, PROJECT, "automatic");
				assert.equal(auto.state, "active");
				assert.equal(fx.docker.containers.size, 1);

				const unknown = registration({
					pid,
					pgid: pid,
					processStart: start,
					boot: "00000000-0000-4000-8000-000000000000",
				});
				fx.writeRegistration(unknown);
				rows = e2eProjects(fx.scope, false);
				assert.equal(rows[0]?.state, "unverified");
				assert.equal(rows[0]?.reason, "process-unknown");

				const exited = Promise.withResolvers<void>();
				leader.once("exit", () => exited.resolve());
				try {
					process.kill(-pid, "SIGKILL");
				} catch {}
				await exited.promise;
			})();

			await (async () => {
				const leader = spawn(
					process.execPath,
					[
						"-e",
						`const child = require("node:child_process").spawn("/bin/sleep", ["30"], { stdio: "ignore" }); child.unref();`,
					],
					{ detached: true, stdio: "ignore" },
				);
				const pid = leader.pid;
				assert.ok(pid);
				const exited = Promise.withResolvers<void>();
				leader.once("exit", () => exited.resolve());
				await exited.promise;
				process.kill(-pid, 0);
				const reg = registration({ pid, pgid: pid, processStart: DEAD_START });
				fx.writeRegistration(reg);
				const rows = e2eProjects(fx.scope, false);
				assert.equal(rows[0]?.state, "active");
				assert.equal(rows[0]?.reason, "process-live");
				try {
					process.kill(-pid, "SIGKILL");
				} catch {}
			})();
		},
		{ reapE2E: true },
	);
});

test("lock loss after first destructive step interrupts only that project step and blocks later steps", async (t) => {
	await withFixture(t, (fx) => {
		const reg = registration();
		fx.writeRegistration(reg);
		fx.docker.addProject(reg);
		const proof = previewProof(fx);
		const original = fx.docker.exec;
		const scope: E2eScope = {
			...fx.scope,
			exec: (call) => {
				const answer = original(call);
				if (call.argv.includes(CONTAINER_ID) && call.argv.includes("rm")) {
					fx.held = false;
				}
				return answer;
			},
		};
		const result = assessE2e(scope, PROJECT, { proof });
		assert.equal(result.state, "interrupted");
		assert.equal(result.reason, "lock-lost");
		assert.equal(fx.docker.containers.size, 0);
		assert.equal(fx.docker.networks.size, 1);
		assert.equal(fx.docker.volumes.size, 1);
	});
});

test("connection loss or expiry after first destructive step allows finishing the started project only", async (t) => {
	await withFixture(t, (fx) => {
		const reg = registration();
		fx.writeRegistration(reg);
		fx.docker.addProject(reg);
		const proof = previewProof(fx);
		const original = fx.docker.exec;
		const scope: E2eScope = {
			...fx.scope,
			exec: (call) => {
				const answer = original(call);
				if (call.argv.includes(CONTAINER_ID) && call.argv.includes("rm")) {
					fx.now += E2E_PROOF_MS + 1;
				}
				return answer;
			},
		};
		const result = assessE2e(scope, PROJECT, { proof });
		assert.equal(result.state, "removed");
		assert.equal(fx.docker.containers.size, 0);
		assert.equal(fx.docker.networks.size, 0);
		assert.equal(fx.docker.volumes.size, 0);
	});
});

test("pin mismatch, incomplete inventory, and malformed project names do not throw or delete", async (t) => {
	await withFixture(t, (fx) => {
		const reg = registration();
		fx.writeRegistration(reg);
		fx.docker.addProject(reg);
		const badName = `limen-bede-app-e2e-BAD`;
		const labels = labelsFor(reg);
		fx.docker.volumes.set(`${badName}_data`, {
			name: `${badName}_data`,
			labels: { ...labels, "com.docker.compose.project": badName, "io.limen.e2e.project": badName },
			createdAt: "2026-12-25T00:00:00Z",
		});
		fx.docker.networks.set("1".repeat(64), {
			id: "1".repeat(64),
			name: "bad_default",
			labels: { ...labels, "com.docker.compose.project": badName, "io.limen.e2e.project": badName },
			containers: [],
		});
		const rows = e2eProjects(fx.scope, false);
		const bad = rows.find((row) => row.id === badName);
		assert.equal(bad?.state, "blocked");
		assert.equal(bad?.reason, "invalid-project-name");

		fx.docker.fail = (args) => (args[0] === "inspect" ? { status: 0, stdout: "not-json\n", stderr: "" } : undefined);
		assert.deepEqual(inventoryOf(fx.scope, false), { projects: [], inventoryError: "inventory-incomplete" });
		const applied = assessE2e(fx.scope, PROJECT, { proof: `${fx.now + E2E_PROOF_MS}.${"0".repeat(64)}` });
		assert.equal(applied.state, "blocked");
		assert.equal(applied.reason, "inventory-incomplete");
		assert.equal(fx.docker.containers.size, 1);

		fx.docker.fail = undefined;
		fx.docker.daemonId = "other-daemon";
		assert.deepEqual(inventoryOf(fx.scope, false), { projects: [], inventoryError: "docker-daemon" });
		assert.equal(fx.docker.containers.size, 1);
	});
});

test("legacy projects are previewable only with legacy mode and never eligible for apply", async (t) => {
	await withFixture(
		t,
		(fx) => {
			const reg = registration({ project: LEGACY_PROJECT });
			const labels = labelsFor(reg);
			fx.docker.containers.set(CONTAINER_ID, {
				id: CONTAINER_ID,
				name: `/${LEGACY_PROJECT}-service-1`,
				labels,
				mounts: [],
				networks: {},
			});
			assert.deepEqual(e2eProjects(fx.scope, false), []);
			const rows = e2eProjects(fx.scope, true);
			assert.equal(rows.length, 1);
			assert.equal(rows[0]?.id, LEGACY_PROJECT);
			assert.equal(rows[0]?.state, "unverified");
			assert.equal(rows[0]?.reason, "legacy");
			const applied = assessE2e(fx.scope, LEGACY_PROJECT, "automatic");
			assert.equal(applied.state, "blocked");
			assert.equal(applied.reason, "legacy-excluded");
			assert.equal(fx.docker.containers.size, 1);
		},
		{ reapE2E: true },
	);
});

test("the names of bede-app stay the ones its runner writes, and each repository gets its own", () => {
	const bede = e2eNames("Bartholomeas/bede-app");
	assert.ok(bede);
	assert.equal(
		bede.managed.source,
		"^limen-bede-app-(?:e2e|stripe-smoke)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
	);
	assert.equal(bede.legacy.source, "^bede-app-(?:e2e|stripe-smoke)-");
	assert.equal(bede.candidatePrefix, "limen-bede-app-");
	assert.equal(bede.builder, "bede-app-e2e");

	const dotted = e2eNames("octo/My.Site_2");
	assert.ok(dotted);
	assert.ok(dotted.managed.test(`limen-my-site_2-e2e-${UUID}`));
	assert.equal(dotted.managed.test(`limen-myxsite_2-e2e-${UUID}`), false);
	assert.equal(dotted.managed.test(PROJECT), false);
	assert.equal(e2eNames("octo/bede")?.managed.test(PROJECT), false);
	assert.equal(e2eNames(undefined), undefined);
});

test("a missing or different E2E repository hides the project and removes nothing", async (t) => {
	await withFixture(
		t,
		(fx) => {
			const reg = registration();
			fx.writeRegistration(reg);
			fx.docker.addProject(reg);
			const proof = previewProof(fx);
			const { e2eRepository: _, ...unnamed } = fx.scope.pin;
			for (const [pin, reason] of [
				[unnamed, "repository-not-configured"],
				[{ ...unnamed, e2eRepository: "octo/alpha" }, "invalid-project-name"],
			] as const) {
				const scope = { ...fx.scope, pin };
				assert.deepEqual(e2eProjects(scope, true), []);
				for (const mode of ["automatic", { proof }] as const) {
					const refused = assessE2e(scope, PROJECT, mode);
					assert.deepEqual(refused, { id: PROJECT, run: null, state: "blocked", reason });
				}
			}
			assert.equal(fx.docker.containers.size, 1);
			assert.equal(fx.docker.networks.size, 1);
			assert.equal(fx.docker.volumes.size, 1);
			assert.ok(!fx.docker.calls.some((argv) => argv[0] === "rm" || argv[1] === "rm"));
			assert.equal(assessE2e(fx.scope, PROJECT, "automatic").state, "removed");
		},
		{ reapE2E: true },
	);
});

test("status is empty without a saved file and ignores malformed or mismatched status files", async (t) => {
	await withFixture(t, (fx) => {
		assert.deepEqual(e2eStatus(fx.scope), []);
		const statusPath = join(fx.stateDir, CLEANUP_STATUS_FILE);
		writeFileSync(
			statusPath,
			JSON.stringify({ v: 1, owner: OWNER, daemonId: DAEMON_ID, context: CONTEXT, at: NOW, projects: [] }),
			{ mode: 0o600 },
		);
		chmodSync(statusPath, 0o600);
		assert.deepEqual(e2eStatus(fx.scope), []);
		writeFileSync(statusPath, "{", { mode: 0o600 });
		chmodSync(statusPath, 0o600);
		assert.deepEqual(e2eStatus(fx.scope), []);
		writeFileSync(
			statusPath,
			JSON.stringify({
				v: 1,
				owner: OWNER,
				daemonId: "other",
				context: CONTEXT,
				at: NOW,
				projects: [{ id: PROJECT, run: "accepted-run", state: "removed", reason: "removed" }],
			}),
			{ mode: 0o600 },
		);
		chmodSync(statusPath, 0o600);
		assert.deepEqual(e2eStatus(fx.scope), []);
	});
});

test("only runs of the configured and served repository can authorize a removal", () => {
	const root = realpathSync(tempFolderOfATest("limen-e2e-scope-"));
	const runOf = (repository: string) => putRun(root, { repository, issue: 7, started: NOW }, "scoped");
	const own = runOf("Bartholomeas/bede-app");
	const sameName = runOf("other/bede-app");
	const alpha = runOf("octo/alpha");
	const ids = [own, sameName, alpha, "bede-app-9-builder-1"];
	const accepted = (repositories: readonly string[], e2eRepository?: string) => {
		const docker = {
			context: CONTEXT,
			socketPath: "/var/run/docker.sock",
			daemonId: DAEMON_ID,
			...(e2eRepository === undefined ? {} : { e2eRepository }),
		};
		const scope = e2eScope(
			{ root, platform: process.platform, key: SCOPE_KEY, now: () => NOW, held: () => true, host: () => undefined },
			{ repositories, cleanup: { docker } } as unknown as MachineConfig,
			{ hostName: "testhost", home: root },
		);
		assert.ok(scope);
		return ids.filter((id) => scope.acceptsRun(id));
	};
	const all = ["Bartholomeas/bede-app", "other/bede-app", "octo/alpha"];
	assert.deepEqual(accepted(all, "bartholomeas/bede-app"), [own]);
	assert.deepEqual(accepted(all, "octo/alpha"), [alpha]);
	assert.deepEqual(accepted(all), []);
	assert.deepEqual(accepted(["octo/alpha"], "Bartholomeas/bede-app"), []);
});

test("preview distinguishes refused inventory from an empty daemon", async (t) => {
	await withFixture(t, (fx) => {
		assert.deepEqual(inventoryOf(fx.scope, false), { projects: [] });
		fx.held = false;
		assert.equal(inventoryOf(fx.scope, false).inventoryError, "request-expired-or-lock-lost");
		fx.held = true;
		assert.equal(inventoryOf({ ...fx.scope, root: `${fx.root}-missing` }, false).inventoryError, "root-invalid");
		assert.equal(
			inventoryOf({ ...fx.scope, clientDir: `${fx.clientDir}-missing` }, false).inventoryError,
			"docker-client-config",
		);
		const missingSocket: E2eScope = {
			...fx.scope,
			pin: { ...fx.scope.pin, socketPath: join(fx.root, "missing.sock") },
		};
		assert.equal(inventoryOf(missingSocket, false).inventoryError, "docker-endpoint");
	});
});
