import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { MOST_MS_OF_A_FULL_CLONE } from "../host/workspace.ts";
import { commandWorld } from "./command-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const RUN = "alpha-7-builder-1";
const TOKEN = `ghp_${"a1B2".repeat(9)}`;

test(
	"a start that fails at the checkout names the cause in the log without secrets, keeps it off GitHub and leaves no run folder; the checkout has the time limit of a clone",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, lines, run, parts } = commandWorld();
		const limits: (number | undefined)[] = [];
		const git: typeof parts.git = (call) => {
			if (!call.argv.includes("switch")) {
				return parts.git(call);
			}
			limits.push(call.timeoutMs);
			return { status: 1, stdout: "", stderr: `fatal: index not written ${TOKEN}` };
		};
		assert.equal(await run({ git }), 0);
		assert.deepEqual(limits, [MOST_MS_OF_A_FULL_CLONE]);
		const line = lines.find((each) => each.startsWith(`ended ${RUN}`)) ?? "";
		assert.match(
			line,
			/the workspace or engine could not start.*git switch failed \(exit 1\): fatal: index not written/,
		);
		assert.ok(!line.includes(TOKEN), line);
		assert.ok(world.github.comments.every((comment) => !comment.body.includes("index not written")));
		assert.equal(existsSync(world.folderOf(RUN).root), false);
	},
);
