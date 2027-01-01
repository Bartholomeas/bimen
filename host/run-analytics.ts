import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { inPrivateRecord, saveOnce } from "../extension/record.ts";
import type { RunInTheFolder } from "./machine.ts";

const run = promisify(execFile);

export const tuiPath = (home: string) => join(home, ".local", "libexec", "bimen", "tui");

export const saveAnalytics =
	(home: string) =>
	async ({ folder, facts }: Pick<RunInTheFolder, "folder" | "facts">) => {
		const tui = tuiPath(home);
		if (!existsSync(tui)) {
			return;
		}
		const { stdout } = await run(tui, ["--analytics-run", folder.root], {
			env: {},
			timeout: 10_000,
			maxBuffer: 1024 * 1024,
		});
		const report = JSON.parse(stdout);
		const row = report.runs?.[0];
		if (
			report.version !== 2 ||
			report.complete !== true ||
			report.runs?.length !== 1 ||
			row.repo !== facts.repository ||
			row.run !== facts.run ||
			row.attempt !== facts.attempt
		) {
			throw Error("Analytics do not match the run");
		}
		const saved = join(dirname(folder.root), ".analytics");
		mkdirSync(saved, { recursive: true, mode: 0o700 });
		inPrivateRecord(saved, (dir) => saveOnce(dir, [`${basename(folder.root)}.json`], stdout, true));
	};
