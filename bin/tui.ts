import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { endCommand } from "../cli/end.ts";
import { write } from "../cli/terminal.ts";
import { COMMAND_NAME } from "../host/command-name.ts";
import { messageOf } from "../host/error-facts.ts";
import { succeeded } from "../host/exec.ts";
import type { LimenParts } from "./parts.ts";

const repository = "https://github.com/Bartholomeas/maestro-primo.git";

export const tuiPath = (home: string) => join(home, ".local", "libexec", "bimen", "tui");

export function installTui(args: readonly string[], { watch, machine, terminal }: LimenParts): number {
	parseArgs({ args: [...args] });
	const target = tuiPath(watch.home);
	const folder = dirname(target);
	write(terminal, "Fetching Maestro Primo (main)…");
	try {
		mkdirSync(folder, { recursive: true });
		const stage = mkdtempSync(join(folder, ".tui-"));
		try {
			const source = join(stage, "source");
			const binary = join(stage, "tui");
			succeeded(
				machine.program("git")({
					cwd: stage,
					argv: [
						"-c",
						"credential.helper=",
						"-c",
						"credential.https://github.com.helper=!gh auth git-credential",
						"clone",
						"--quiet",
						"--depth=1",
						"--branch=main",
						repository,
						source,
					],
					environment: { GIT_TERMINAL_PROMPT: "0" },
				}),
				"Fetching Maestro Primo (check gh auth status and repository access)",
			);
			write(terminal, "Building the terminal dashboard…");
			succeeded(
				machine.program("go")({
					cwd: source,
					argv: ["build", "-o", binary, "./cmd/limen-tui"],
					environment: { GOWORK: "off" },
					timeoutMs: 300_000,
				}),
				"Building the dashboard with Go",
			);
			renameSync(binary, target);
		} finally {
			rmSync(stage, { recursive: true, force: true });
		}
	} catch (error) {
		throw endCommand(messageOf(error), 1);
	}
	write(terminal, `Dashboard installed. Run ${COMMAND_NAME} tui to open it.`);
	return 0;
}
