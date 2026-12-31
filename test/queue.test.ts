import assert from "node:assert/strict";
import { test } from "node:test";
import { queueRounds } from "../host/watch-queue.ts";
import { claimsWithinRoom, type WantsAStart } from "../loop/start.ts";

const want = (issue: number, attempt = 1): WantsAStart => ({
	kind: "wants-a-start",
	issue,
	attempt,
	oldestUnseen: 200 - issue,
});
const row = (order: number, issue: number, attempt = 1) => ({
	order,
	oldestUnseen: 200 - issue,
	action: { kind: "claim-and-start" as const, issue, attempt },
});
test("new work follows issue numbers after ongoing work", () => {
	assert.deepEqual(
		claimsWithinRoom([want(152), want(140), want(139), want(155, 2)], 3).map((x) => x.issue),
		[155, 139, 140],
	);
});
test("rotate repositories across slots, preserving each local order and skipping empty projects", () => {
	const tasks = [row(0, 136), row(0, 137), row(2, 7), row(2, 8)];
	assert.deepEqual(
		queueRounds(tasks, 0).map((x) => x.action.issue),
		[7, 136, 8, 137],
	);
	assert.equal(queueRounds(tasks, 2)[0]?.action.issue, 136);
	assert.equal(queueRounds([row(0, 1), row(2, 7, 2)], 2)[0]?.action.issue, 7);
});

test("review and repair beat first builds even when their issue numbers are higher", () => {
	const review = { ...want(201), review: { pullRequest: 250 } };
	const repair = { ...want(202), fix: { pullRequest: 251, blocker: "checks-failed" as const } };
	assert.deepEqual(
		claimsWithinRoom([want(1), review, repair], 2).map((a) => a.issue),
		[202, 201],
	);
});
