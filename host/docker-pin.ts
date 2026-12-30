import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { type Exec, execOf } from "./exec.ts";

export type DockerPin = {
	readonly context: string;
	readonly socketPath: string;
	readonly daemonId: string;
	readonly e2eRepository?: string;
	readonly reapE2E?: boolean;
	readonly defaultCacheMaxBytes?: number;
	readonly maintenanceScript?: string;
};

const COMMAND_TIMEOUT = 10_000;

export function pinnedDocker(pin: DockerPin, clientDir: string, exec: Exec = execOf("docker")): Exec {
	const socket = lstatSync(pin.socketPath, { bigint: true, throwIfNoEntry: false });
	if (!socket?.isSocket() || realpathSync(pin.socketPath) !== pin.socketPath) {
		throw Error("docker-endpoint");
	}
	if (
		!isAbsolute(clientDir) ||
		!lstatSync(clientDir, { throwIfNoEntry: false })?.isDirectory() ||
		realpathSync(clientDir) !== clientDir
	) {
		throw Error("docker-client-config");
	}
	const run: Exec = ({ argv, timeoutMs }) => {
		const current = lstatSync(pin.socketPath, { bigint: true, throwIfNoEntry: false });
		if (
			!current?.isSocket() ||
			current.dev !== socket.dev ||
			current.ino !== socket.ino ||
			current.birthtimeNs !== socket.birthtimeNs ||
			realpathSync(pin.socketPath) !== pin.socketPath
		) {
			throw Error("docker-endpoint-changed");
		}
		return exec({
			argv: ["--config", clientDir, "--context", pin.context, ...argv],
			inheritEnvironment: false,
			environment: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" },
			timeoutMs: Math.min(timeoutMs ?? COMMAND_TIMEOUT, COMMAND_TIMEOUT),
			onTimeout: { signal: "SIGKILL", name: "Pinned Docker command" },
		});
	};
	const endpoint = run({ argv: ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}", pin.context] });
	if (endpoint.status !== 0 || endpoint.stderr || endpoint.stdout.trim() !== `unix://${pin.socketPath}`) {
		throw Error("docker-endpoint");
	}
	const daemon = run({ argv: ["info", "--format", "{{.ID}}"] });
	if (daemon.status !== 0 || daemon.stderr || daemon.stdout.trim() !== pin.daemonId) {
		throw Error("docker-daemon");
	}
	return run;
}
