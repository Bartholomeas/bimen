import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { mainOfCreate } from "../apps/create.ts";
import { doctorCommand } from "../cli/doctor.ts";
import { dutyAnswerCommand, dutyStatusCommand, dutySwitchCommand, dutyTickCommand } from "../cli/duty.ts";
import { endCommand } from "../cli/end.ts";
import { repoAddCommand } from "../cli/repo-add.ts";
import { paint, say, type Terminal, write, writeHanging } from "../cli/terminal.ts";
import { updateCommand } from "../cli/update.ts";
import { watchPauseCommand } from "../cli/watch-pause.ts";
import { watchSlotsCommand } from "../cli/watch-slots.ts";
import { commitOfTheCopy } from "../host/build.ts";
import { COMMAND_NAME } from "../host/command-name.ts";
import { watchCommand } from "../host/watch.ts";
import { cleanupCommand } from "./cleanup.ts";
import { type LimenParts, machineFactsOf, updateFactsOf } from "./parts.ts";
import { installTui, tuiPath } from "./tui.ts";

export type Command = {
	readonly name: string;
	readonly subcommand?: string;
	readonly arguments?: string;
	readonly summary: string;
	readonly run: (args: readonly string[], parts: LimenParts) => number | Promise<number>;
};

export const wordsOf = ({ name, subcommand }: Command) => (subcommand === undefined ? name : `${name} ${subcommand}`);

const INDENT = "  ";
const GAP = "  ";

const shownOf = (command: Command) => [wordsOf(command), command.arguments].filter(Boolean).join(" ");

export function helpCommand(args: readonly string[], terminal: Terminal, commands: readonly Command[]): number {
	parseArgs({ args: [...args] });
	say(terminal, "Bimen starts short agent runs from labelled GitHub issues.");
	write(terminal);
	write(terminal, `${paint(terminal, "bold", "Usage:")} ${COMMAND_NAME} <command> [flags]`);
	write(terminal);
	write(terminal, paint(terminal, "bold", "Commands:"));
	const widest = Math.max(...commands.map((command) => shownOf(command).length));
	for (const command of commands) {
		const shown = shownOf(command);
		const start = `${INDENT}${paint(terminal, "cyan", shown)}${" ".repeat(widest - shown.length)}${GAP}`;
		writeHanging(terminal, start, INDENT.length + widest + GAP.length, command.summary);
	}
	return 0;
}

function versionCommand(args: readonly string[], parts: LimenParts): number {
	parseArgs({ args: [...args] });
	const commit = commitOfTheCopy(parts.machine.program("git"), parts.package.folder);
	const line = `${COMMAND_NAME} ${parts.package.version}`;
	write(parts.terminal, commit === undefined ? line : `${line} (commit ${commit})`);
	return 0;
}

export const COMMANDS: readonly Command[] = [
	{
		name: "watch",
		summary: "Run the loop of this machine until a signal.",
		run: (args, parts) => watchCommand(args, parts.watch, parts.stopSignal()),
	},
	{
		name: "watch",
		subcommand: "pause",
		arguments: "[--config <file>]",
		summary: "Pause new runs on this machine and let current runs finish.",
		run: (args, parts) => watchPauseCommand("pause", args, parts),
	},
	{
		name: "watch",
		subcommand: "resume",
		arguments: "[--config <file>]",
		summary: "Clear the operator pause without changing a maintenance drain.",
		run: (args, parts) => watchPauseCommand("resume", args, parts),
	},
	{
		name: "watch",
		subcommand: "slots",
		arguments: "<N|default> [--config <file>]",
		summary: "Set or clear the persistent live worker target.",
		run: (args, parts) => watchSlotsCommand(args, parts),
	},
	{
		name: "watch",
		subcommand: "duty-on",
		summary: "Let the duty agent answer owner questions on this Mac.",
		run: (args, parts) => dutySwitchCommand("on", args, parts),
	},
	{
		name: "watch",
		subcommand: "duty-off",
		summary: "Stop the duty agent, including a decision in progress.",
		run: (args, parts) => dutySwitchCommand("off", args, parts),
	},
	{
		name: "watch",
		subcommand: "duty-status",
		arguments: "[--json]",
		summary: "Show the duty agent and its decisions.",
		run: (args, parts) => dutyStatusCommand(args, parts),
	},
	{
		name: "watch",
		subcommand: "duty-answer",
		arguments: "<id> <text>",
		summary: "Answer a question yourself or change a decision of the duty agent.",
		run: (args, parts) => dutyAnswerCommand(args, parts),
	},
	{
		name: "watch",
		subcommand: "duty-tick",
		summary: "Check once for owner questions and decide at most one.",
		run: (args, parts) => dutyTickCommand(args, parts),
	},
	{
		name: "cleanup",
		subcommand: "status",
		arguments: "--json",
		summary: "Read local run cleanup results.",
		run: (args, parts) => cleanupCommand("status", args, parts),
	},
	{
		name: "cleanup",
		subcommand: "preview",
		arguments: "--json [--legacy]",
		summary: "Check workspace cleanup eligibility without removing anything.",
		run: (args, parts) => cleanupCommand("preview", args, parts),
	},
	{
		name: "cleanup",
		subcommand: "apply",
		arguments: "--json [--candidate <id>:<proof>] [--e2e-candidate <project>:<proof>] [--legacy]",
		summary: "Remove only explicitly confirmed, freshly revalidated workspaces or E2E projects.",
		run: (args, parts) => cleanupCommand("apply", args, parts),
	},
	{
		name: "cleanup",
		subcommand: "manual-preview",
		arguments: "--json [--last-run ID | --run ID ...]",
		summary: "Review whole build and dependency directories without proving their contents reproducible.",
		run: (args, parts) => cleanupCommand("manual-preview", args, parts),
	},
	{
		name: "cleanup",
		subcommand: "manual-apply",
		arguments: "--json --candidate <id>:<proof>",
		summary: "Permanently remove selected manual directories, including any unverified custom files.",
		run: (args, parts) => cleanupCommand("manual-apply", args, parts),
	},
	{
		name: "cleanup",
		subcommand: "discard-work",
		arguments: "--json --candidate <run-id>:<owner/repository>",
		summary: "Permanently discard one old run's workspace without requiring publication. Keep the record and session.",
		run: (args, parts) => cleanupCommand("discard-work", args, parts),
	},
	{
		name: "cleanup",
		subcommand: "manual-remove",
		arguments: "--json --candidate <id>:<repository>",
		summary: "Permanently remove selected manual directories without a separate preview.",
		run: (args, parts) => cleanupCommand("manual-remove", args, parts),
	},
	{
		name: "cleanup",
		subcommand: "artifact-preview",
		arguments: "--json [--expanded [--inventory-only]]",
		summary: "Verify Rust incremental caches, pnpm data and node_modules, or measure them with --expanded.",
		run: (args, parts) => cleanupCommand("artifact-preview", args, parts),
	},
	{
		name: "cleanup",
		subcommand: "artifact-apply",
		arguments: "--json --candidate <id>:<proof>",
		summary: "Remove only explicitly confirmed, freshly revalidated artifacts.",
		run: (args, parts) => cleanupCommand("artifact-apply", args, parts),
	},
	{
		name: "apps",
		subcommand: "create",
		arguments: "--owner <login>",
		summary: "Create the two GitHub Apps of Bimen.",
		run: (args, parts) => mainOfCreate(args, parts.apps),
	},
	{
		name: "doctor",
		arguments: "[--repo <owner/name>]",
		summary: "Checks, --setup (offline preview), --inbox, --capacity, --readiness <file>.",
		run: (args, parts) =>
			doctorCommand(args, {
				terminal: parts.terminal,
				local: parts.watch,
				program: parts.machine.program,
				facts: () => machineFactsOf(parts),
			}),
	},
	{
		name: "repo",
		subcommand: "add",
		arguments: "<owner/name>",
		summary: "Add a repository, and create its labels.",
		run: (args, parts) => repoAddCommand(args, { terminal: parts.terminal, facts: machineFactsOf(parts) }),
	},
	{
		name: "update",
		arguments: "[--pin REF] [--yes]",
		summary:
			"Show update or --rollback PAIR; --yes applies. --drain waits for idle. --public uses a pin without credentials.",
		run: (args, parts) =>
			updateCommand(args, { terminal: parts.terminal, facts: updateFactsOf(parts), interrupt: parts.stopSignal }),
	},
	{
		name: "tui",
		arguments: "[flags]",
		summary: "Open the terminal dashboard.",
		run: (args, { watch }) => {
			const monitor = tuiPath(watch.home);
			const { error, status } = spawnSync(monitor, args, { stdio: "inherit" });
			if (error && "code" in error && error.code === "ENOENT") {
				throw endCommand(`Terminal dashboard not installed. Run ${COMMAND_NAME} tui install.`, 1);
			}
			if (error) {
				throw endCommand(error.message, 1);
			}
			return status ?? 1;
		},
	},
	{
		name: "tui",
		subcommand: "install",
		summary: "Build and install the terminal dashboard from Maestro Primo.",
		run: installTui,
	},
	{
		name: "tui",
		subcommand: "update",
		summary: "Rebuild the dashboard from the latest main branch.",
		run: installTui,
	},
	{ name: "version", summary: "Print the version, and the commit of a checkout.", run: versionCommand },
	{ name: "help", summary: "Print this help.", run: (args, parts) => helpCommand(args, parts.terminal, COMMANDS) },
];
