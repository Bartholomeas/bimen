# Operator reference · Limen 1.0 alpha

[First task](getting-started.md) · [Daily commands](#daily-commands) · [Machine settings](#configuration-of-a-machine) · [Repository rules](#rule-of-a-repository) · [Troubleshooting](#troubleshooting)

Use these examples only in [trusted private repositories](limitations.md#reports-and-tasks). The current command is `bimen`. Don't run the legacy `limen` binary for these steps.

## How a task flows

I plan with a voice or chat assistant and track outcomes and priorities in Linear. Both are optional. Limen reads tasks only from GitHub. [One outcome can take several GitHub issues](working-with-limen.md#one-outcome-two-repositories).

1. **Ask.** Write one self-contained GitHub issue per engineering task, with a `## Done when` section and a `## Not in scope` section. Add the label `run:<place>`. A place is a name that one or more of your machines serve. On an issue with that label, a comment whose line starts with `@limen` also starts a run.
2. **Claim.** `bimen watch` on a machine that serves the place claims the issue: it creates the Git reference `refs/limen/lock/<issue>`, the lock, which names the run and the machine. Two machines never claim the same issue, because only one can create the lock. A claim writes no comment and no label.
3. **Build.** The host prepares a private checkout on `run/<n>`. The builder reads the run contract, its role and the project text. It chooses commit boundaries and ends with [one accepted handoff](how-it-works.md).
4. **Publish.** Code on the host pushes the branch and opens the pull request. The model never pushes and never writes to GitHub.
   A builder whose task needs more time than one run has (60 minutes by default) commits the work a later run will need and ends with the outcome `continue`. Code pushes the branch and writes the summary as a comment, with no pull request. The next builder run starts by itself, with no wait and no comment from you, and goes on from the branch and that summary. Such a run counts against the budget of runs as each other run does: after 8 runs of one request, the issue stops for you.
   A builder may leave a [task memory](../spec/task-memory.md) at the end of its summary. This is published issue text, not a private notebook. Both roles can use it to identify prior decisions, failed approaches and remaining work. Verify the claims against the current revision.
5. **Review.** When a review is due and the checks allow it, the reviewer App reviews the exact head. A request for changes can start a builder on the same branch. [Repeat reviews](how-it-works.md#what-changes-on-a-second-pass) start with prior findings. A budget limit or an unchanged rejected head can require an owner decision.
6. **Merge.** The [repository rule](#rule-of-a-repository) sets the normal approval requirement. A qualifying [shortcut](#labels-and-stops) can skip review and approval even with `review: always` and `merge: approved`. Under `merge: owner` you always merge yourself. A merge can close the linked issue. Deployment is separate.

There are three roles:

| Role | Label on the issue | What the run does |
|---|---|---|
| builder | none | Changes code and ends with a pull request. |
| reviewer | set by code | Reviews the pull request of a builder or a maintainer. |
| maintainer | `role:maintainer` | Changes the [guides of the project](#keep-the-guides-true) and no code. Only you merge its pull request. |

For [one Draft PR per specification](how-it-works.md#one-draft-for-a-specification), put `run:<place>` on the parent. Direct tickets inherit the place. With `taskOwnerIds`, only the pinned owner may write or edit the issues, link each ticket and label the parent. Use `stop` to hold individual tickets and native dependencies for ordering. Review and merge the combined revision yourself.

## Install and setup

You need a Mac or a Linux machine with Node 24 or later, `git`, `gh` and Pi. On Linux you also need bubblewrap (`sudo apt install bubblewrap`). `gh` must be logged in for `bimen repo add`, which opens a pull request as you. On a machine with no login of `gh`, `bimen repo add <owner/name> --no-prepare --yes` adds the repository as the builder App and opens no pull request. `bimen watch` uses the tokens of the Apps and needs no login of `gh`.

**1. Install the copy and the launcher.**

Follow [Install this version](getting-started.md#2-install-this-version) using a reviewed checkout. File paths in this reference are relative to the repository root unless they start with `~` or `/`.

`install` checks the Node version and writes the launcher `~/.local/bin/bimen`. It changes no shell profile. It refuses a conflicting file or a program that would run first on `PATH`. [Check shell resolution](getting-started.md#2-install-this-version) before using the command.

**2. Create the two GitHub Apps.** See [ownership, organizations, permissions and key handling](github-apps.md) before choosing an account. For personal repositories:

```sh
bimen apps create --owner octo
```

The command prints one link for each App. Open each link and press "Create GitHub App" on GitHub. Then open the install link of each App, and install the App on the repositories that Limen works on. The ids go to `~/.config/limen/apps.json`, and the keys go to `~/.config/limen/keys/`. Only provision another machine if you trust it with both private keys.

**3. Add the repositories.** Replace `octo` and `hello-limen` in these examples. For a first installation, inspect the plan without `--yes` and keep the watch stopped until you have checked the rule on the default branch.

```sh
bimen repo add octo/hello-limen --review always --merge owner --yes
```

This creates the labels that Limen needs and adds the repository to the configuration of the machine, `~/.config/limen/config.json`. "Configuration of a machine" below shows each field of that file. It also offers one pull request with `.github/limen.json`, `.github/limen.md` and a pointer in `AGENTS.md`. Merge that pull request. Without `--yes`, the command only shows the plan.

The plan points to the optional [project initialization prompt](initialize.md) in your Limen installation, even with `--no-prepare`. Use it in the target project without repeating setup. See the [product decision walkthrough](../templates/repository/prepare.body.md#give-the-next-run-a-product-decision) and check the merged project text with `bimen doctor --repo octo/hello-limen`.

**4. Check and start.**

```sh
bimen doctor
bimen watch
```

`bimen doctor` checks the machine and each repository. A failed line shows its fix. **Base checks** says whether the branch that runs start from has a check result. Without one Limen still works, but each run is told that the state of the branch is unknown. Let a workflow test each push to that branch, and each run learns from its first message whether the branch works or which checks already fail on it. `bimen watch` runs the loop until you stop it with Ctrl-C. Live engines continue. The next watch can resume work only for repositories it still serves.

**5. Start the watch at login (optional).** Expand [Step 5 in the README](../README.md#install-and-setup) for the tested template command and platform instructions.

## Update

First read [versions and updates](limitations.md#versions-and-updates). **Do not cross a change of entry point**, even for a preview or a rollback. Use the [offline check](../MIGRATION.md#earlier-10-installations) first. On a supported trusted installation, `bimen update` fetches `origin/main` and executes a staged compatibility check. It leaves the installed working tree alone, and shows the current and the newest version, the count of commits between them, the live runs, and whether the new version loads the `config.json` and `apps.json` of this machine. It ends with 0 when the copy is up to date, with 2 when an update is ready, and with 1 when the copy is dirty, cannot fast-forward, or the new version refuses the configuration.

**Public distribution.** Check the installed `bimen help` for `--public`. If absent, stop for a separately reviewed bootstrap. In the active checkout verify clean `main`, record `git rev-parse HEAD` for recovery and check that `origin` has one literal fetch URL, such as `https://github.com/octo/limen` or the same with `.git`. No credentials, rewrites or redirects. Independently review the source and its full lowercase 40-digit `main` tip. Substitute the same repository and SHA below. Preview first; only after approval and the compatibility checks below, apply:

```sh
bimen update --public --pin owner/name@SHA
bimen update --public --pin owner/name@SHA --yes
```

Keep `--public` on **every forward command** for that source, including the Mac `--drain` variant. It selects an anonymous fetch, not a different launcher or service. It needs space for a temporary bare copy of the branch history and direct HTTPS access without operator Git configuration. It never retries with an App. The staged watch still reads the machine's configuration and App registrations. Without `--public`, private GitHub HTTPS installations with a stored builder still use that App for the source repository.

If the fetch or pin check fails before draining, the installed HEAD and service stay put, but a fetch can change local `origin/main`. Verify HEAD, the active watch and the source before retrying. Don't widen permissions, remove the flags or reset a tracking ref to force rollback. If a switch started, use the recovery checks below. Verify the running build and a fresh poll separately.

For a [staged fleet update](deployment/fleet.md#update-one-watch-at-a-time) on a trusted GitHub installation on `main`, preview with `bimen update --pin owner/name@SHA`. To apply, repeat with `--yes` and the same reviewed 40-character lowercase commit ID. Each command fetches `main` and requires its tip to match the pin. A changed tip means stop and review the new plan. Never omit the option to get past a refusal. A newer remote commit after the fetch does not replace the checked target. Avoid concurrent changes to the installation. The staged check loads configuration; it does not establish compatibility with unfinished work or shared records.

**Verify an idle watch without dispatching work.** On the trusted machine, read `.watch.lock` in the watch's runs folder before and after inspecting the startup receipt (`.watch-build.json`). Require an unchanged lock, a live watch process for that PID and a boot time within 10 seconds of the machine's current boot time. Both numbers must match the receipt exactly. Check that the receipt is a regular, owner-only file belonging to the watch user and compare `commit` to the reviewed full pin. Missing, stale, malformed or uncertain evidence means the startup revision is unknown. A PID alone can be reused. The receipt reports startup, not current checkout state, service health or successful publication.

**Older updaters:** If the installed help does not show `--pin`, stop. Running an unpinned update to acquire this option does not enforce the pin. A separately reviewed and approved bootstrap is required. Do not replace an installed file by hand.

**Installed Mac releases.** On macOS with the standard data directory's `app` launcher and a login agent that stays stopped on successful exit, use `bimen update --pin owner/name@SHA --yes`. Do not mix old update scripts with the new layout. Use the same data root as the installed service. A conflicting `XDG_DATA_HOME` can prevent the installed Mac launcher from starting; correct the environment rather than moving the installation. The LaunchAgent must start `~/.local/bin/bimen watch`. That launcher must use `app/bin/limen.ts`. The launcher selects `current` once at process start, falling back to `app` only before the first switch or after rollback to the anchor. Inspect `git -C current rev-parse HEAD` from the data directory when the link exists, not the anchor's HEAD.

The updater prepares a clean, independent `releases/<full SHA>` checkout, switches `current` by rename after the watch exits and verifies the replacement's receipt. Keep the runs folder and repository assignments stable.

- **Warm handover (default):** require compatibility in both directions. The new release must be able to finish the old release's work. The old release must be able to recover any work the replacement starts before the health check passes, because the updater may restore it on failure. The outgoing watch exits after its tick without waiting for detached agents. `bimen doctor --capacity --json` distinguishes `watchCommit` from `liveRunCommits` (one starting commit per live engine; older records can say `unknown`). Verify successful polls separately.
- **Incompatible local formats:** use `bimen update --pin owner/name@SHA --drain --yes`. This drains only this machine. If versions disagree about shared rules, records or who can start work, stop. A rolling drain cannot resolve that disagreement.

On interruption inspect `.release-switch`, `current`, the lock, service, receipt and work. Never remove a guard held by a live updater. If a launch was requested but not confirmed, the guard stays even after the updater exits. Keep it until the operator has reconciled the selected copy, pending startup, service, receipt and drain. An up-to-date preview describes the checkout only. With the same pin, `--yes` verifies the active watch under the switch guard without restarting it. A changed drain, an unconfirmed clean service exit or an unverified replacement can leave the switch incomplete. Inspect the machine before any restart; never clear another operator's drain.

On these releases, later rollback uses the same explicit pair below, with the last successful `.release-pair` and retained clean destination in place of reflog evidence. No unfinished work may remain. Failed cold launches with new work need operator recovery. The updater keeps the current and previous trees and three recent directories, skips uncertain pruning and never prunes the anchor. See [what was verified on macOS](setup/platforms.md#evidence-by-worker-host).

**Linux system service.** For a system unit running as an unprivileged worker, use the [administrator preview and apply procedure](deployment/vps.md#update-a-system-service). The CLI controls only the user unit on Linux.

**Other installations with the same entry point.** Repeat the pinned command with `--yes` to apply the update in place. This requires the login service from step 5. Verify publication and keep a recovery plan. The in-place sequence is:

1. It writes `<runs folder>/.drain` to prevent new claims. It waits for live runs but refuses with exit 1 if a repository is missing or recovery times out. Ctrl-C ends the wait with exit 2. Either path leaves an existing drain in place and removes only the update's own drain.
2. It stops the service, and waits until the watch left the runs folder.
3. It moves the copy to the commit of `origin/main` that it checked, with a fast-forward.
4. It starts the service, and waits until the new watch removed the drain file and holds the runs folder for 5 seconds. It ends with 0.

**Failed launch.** Both directions use the same health check. If the replacement fails, the updater tries to stop it before restoring the original commit and restarting the service. It returns 1 even if recovery succeeds. If the stop fails, a watch still holds the folder, work remains or the copy changed, it won't reset the checkout. Check the service, `watch.log`, `.drain`, local work and `git status` before manual recovery. A missing login service prevents application.

**Later rollback after a successful update.** Use only on a trusted installation with no other writer. For a selected Mac release, check `.release-pair` and the retained checkout. For an in-place update, check `git reflog show --no-abbrev main` in the installed copy. Replace both placeholders with distinct full lowercase commit IDs, installed first. Preview separately:

```sh
bimen update --rollback owner/name@CURRENT_SHA..PREVIOUS_SHA
```

A ready preview exits 2. It executes the previous watch in the staged compatibility check but does not fetch, switch or stop the service. **The owner must decide whether the older code can read today's records and repository rules.** The check doesn't prove this, migrate data or undo published work. Verify publication and keep backups. Only after approval repeat the exact pair with `--yes`:

```sh
bimen update --rollback owner/name@CURRENT_SHA..PREVIOUS_SHA --yes
```

Don't combine it with `--pin`. Both commands require clean `main` (including no ignored files), the named GitHub origin and local `origin/main` at the installed commit. A selected release needs the exact successful switch pair and a clean predecessor. Only an in-place update requires the last local `main` reflog entry to match the updater's exact fast-forward. Missing, expired or superseded evidence means stop. The reflog records a Git move, not who made it or whether a launch succeeded. A prior drain or unfinished work blocks rollback rather than waiting. Apply repeats the checks after stopping. Verify HEAD and the running build separately. After interruption inspect the actual checkout and service before retrying; a completed switch consumes the evidence.

To stop new runs with no update, drain the machine by hand: `touch <runs folder>/.drain` (the default runs folder is `~/.local/share/limen/runs`). From its next tick the watch starts no new run, takes over no lock of another machine and writes nothing to an issue that waits; its live runs go on and end as usual. To end the drain, delete the file. A watch that starts normally deletes it too. During a guarded Mac release switch the starting watch clears only a drain matching the updater’s private receipt. During a guarded system service update the starting Linux watch leaves the drain for the updater to clear. Do not edit markers concurrently with a switch.

**Interrupted starts.** If a run folder holds only `record/` and `work/` and both are empty, there is no local work to hand over. The watch logs the folder once and leaves it in place. It does not block handover or make [capacity](#inspect-local-capacity) uncertain. No cleanup is needed.

A missing `record/local.json` alone proves nothing. A hidden file, a checkout, a link or a missing directory still prevents verification. Before moving anything by hand, stop the watch and verify no run process is using the folder. For an empty start you can use `rmdir` on the two empty directories and then their parent. If there is any doubt, preserve the entire folder and check the issue lock, end comment and remote branch before recovery.

**If a repository left the watch with unfinished work**, keep the entire run folder. Removal stops lock renewals, not the engine. Check App access, the issue's lock, end comment and remote branch. A local `result.json` or `over` does not prove publication.

- A legacy folder starting with a dot, such as `.github-7-builder-1`, needs manual recovery. The watch skips it even if the repository is listed. If the update flags one, verify the record, lock and end comment. After its processes stop, preserve the entire folder outside the runs folder. Re-adding the repository will not recover this layout.
- For other runs, if authorised to resume, drain the running watch by hand first. If the spelling differs only in case, remove the repository and wait for the watch to drop it. Re-add the exact `owner/name` shown for the run in `repositories`. A pending review needs reviewer App access as well as builder access. If the configured reviewer App gives no token, the watch retries while the review is pending. Leave the repository listed and the drain in place. No restart or further configuration change is needed for a transient failure. Verify the outcome on GitHub. To keep the repository off the machine, remove it again and wait for `config: no longer watching` before ending the drain. Do not restart the watch while relying on the drain.
- Without authority, keep the repository unlisted. Once all processes of the run have stopped and the watch has dropped it, the owner can move the entire folder intact to protected storage outside the runs folder for manual recovery. Do not fabricate `over` or publish the handoff. Retry the update after resolving the affected work.

**Remove.** Drain first, verify publications and preserve any local-only work. Remove the login service, then the `~/.local/bin/bimen` launcher and `~/.local/share/limen/app` copy. Review credentials, records, custom runs folders and caches separately. Removing files doesn't revoke GitHub access.

## Daily commands

| Command | What it does |
|---|---|
| `bimen watch [--config <file>] [--machine <name>] [--places <a,b>]` | Runs the loop of this machine. |
| `bimen watch pause [--config <file>]` | Pauses new starts on this machine. Current runs finish as usual. The pause survives a watch restart. |
| `bimen watch resume [--config <file>]` | Clears the operator pause. A maintenance drain still blocks new runs. |
| `bimen watch slots N [--config <file>]` | Sets a persistent target across all repositories, builders and reviewers on this machine. `0` stops new starts without cancelling work. `default` removes the override and restores the watch's startup limit. |
| `bimen watch duty-on`, `bimen watch duty-off` | Starts or stops the [duty agent](#let-an-agent-answer-for-you) on this Mac. |
| `bimen watch duty-status [--json]` | Shows whether the duty agent is on, when current check failures began, and its decisions. |
| `bimen watch duty-answer <id> <text>` | Posts your own answer to a question, also after the duty agent decided. |
| `bimen doctor [--repo <owner/name>] [--engine [<name>]] [--json]` | Checks this machine and its repositories. `--engine` asks the default engine and each [engine profile](#choose-an-engine-for-one-issue) one short question. `--engine <name>` asks only that profile. An engine check failure exits 1. |
| `bimen doctor --setup` | [Preview the next setup step](setup/preview.md) offline. No changes or readiness check. |
| `bimen doctor --inbox [--repo <owner/name>] [--json]` | Lists pending decisions, unclaimed issues, and legacy ref warnings. Reads GitHub but never answers. |
| `bimen doctor --capacity [--json]` | Reads local slot use only. No ordinary checks, GitHub requests or changes to the machine. |
| `bimen doctor --readiness <absolute fixture path> [--json]` | Explains prerequisites for one synthetic job. No live probes or project checks. |
| `bimen repo add <owner/name> [--review <rule>] [--merge <rule>] [--no-prepare] [--anyway] [--yes]` | Adds a repository, creates its labels and offers the prepare pull request. With `--no-prepare` it opens no pull request. It uses your `gh` login if available, otherwise the builder App. |
| `bimen apps create --owner <login> [--organization <name>] [--port <n>]` | Creates the two GitHub Apps. |
| `bimen update [--pin owner/name@SHA [--public] [--drain]] [--yes]` | Fetch and preview. `--public` fetches anonymously from GitHub HTTPS. Installed Mac releases require a pin to apply. `--yes` hands off compatible work; add `--drain` for an idle switch. Other layouts keep the in-place drain. |
| `bimen update --rollback owner/name@CURRENT_SHA..PREVIOUS_SHA [--yes]` | Checks the last local update without fetching. Only `--yes` restores the verified previous commit. |
| `bimen version`, `bimen help` | Prints the version or the help. |

On GitHub:

- **See the live runs:** `git ls-remote https://github.com/<owner/name>.git 'refs/limen/lock/*'`. Each line is the lock of one issue with a run: `refs/limen/lock/<issue>`. The message of the commit of a lock is one JSON object with the run and its machine.
- **See one ended run:** read the comment that ended the run on the issue: the handoff of the run, or the reason why code ended it. Its last line names the run, the machine and the model. A run writes no comment while it works.
- **Give new input to an issue:** comment on the issue. A comment of a person with write access starts a run on the same branch, with the comment in its first message. A builder run that works gets the comment as a note after its next tool call, and it decides what the note means; it gets a new title or body of the issue in the same way. A comment that the run did not get starts the next run when that run ended. A reviewer run gets no note, and a comment whose line starts with `@limen` is never a note: both start the next run. A comment on the pull request is not read. A review that asks for changes on the pull request starts the builder again in the same way.
- **Stop a run and keep the issue open:** add the label `stop` to its issue. At its next tick the watch ends the run as stopped, stops its engine and writes one comment. If no comment comes, look for conflicting `run:` or `role:` labels on the issue and at the watch log: a watch that cannot read the issue cannot stop its run. Nothing starts and nothing merges for the issue while the label is on. Remove the label, and the watch decides again at its next tick: the stopped builder run starts again by itself, with no comment from you, unless the issue has `needs-owner`. After a stopped builder run, code merges the pull request only when a later builder run ended `ready`.
- **Stop a run for good:** close its issue. The watch ends the run at its next tick. Closing only the pull request stops nothing: a builder that still works opens a new one.

### Check proposed issue labels

`bimen doctor --admission run:mac engine:deep effort:low` checks the labels you supply, not the issue or its parent. Include any inherited values yourself. Two effort labels return `conflicting-efforts`. An empty or unsupported value returns `unsupported-effort`.

Use `bimen doctor --admission run:mac role:builder --json` before assigning work. Pass the proposed labels separately (up to 100). Omit `--json` for a short line. `served` (exit 0) means the local configuration on disk serves the place and any named engine profile. A stopped, held, unsupported, conflicting, missing or unserved request, or an unreadable configuration, exits 1. `unserved-engine` means this machine serves the place but does not define the profile. `conflicting-engines` means more than one `engine:` label. Bad command usage exits 2. A proposed `role:researcher` is unsupported. Do not remove it to get a builder: that changes the intended access. No issue is read or changed. This does not inspect the running watch, capacity, permissions or any other machine.

### Let an agent answer for you

On a Mac, `bimen watch duty-on` starts a duty agent that answers owner questions as you, with your `gh` login. launchd runs `bimen watch duty-tick` every minute, also after a restart. One check decides at most one question, oldest first. `bimen watch duty-off` also ends a decision in progress. With `taskOwnerIds` set, the agent sees the same comments as the watch: those of the builder App and the owner's own, without the ones edited later.

If a repository check returns `404`, verify that the active `gh` account can read that repository. GitHub also returns `404` for private repositories the account cannot access. A check failure is not an owner question.

You provide the agent as an executable at `~/.config/limen/duty-agent`. It gets one argument, a private folder with `prompt.md`, `question.json`, `issue.md` and `thread.md`, and it must write `verdict.json` there within 20 minutes and exit 0. `question.json` lists the workspace of the run that asked when it is still on this machine. The question text and that workspace come from sandboxed runs, so give the agent no way to change anything and let it read only those folders.

`verdict.json` holds `reason`, `touches`, `choice` and the field of that choice:

| `choice` | Field | Posted |
| --- | --- | --- |
| `answer` | `text` | The text and a line that names the duty agent. |
| `visual-exceptions` | `entries` with `target` and `difference` | The accepted list with these entries added, and the same line. |
| `accept-visual` | `commit` | `Accept visual <commit>`, only for the commit of the question, and the same line. |
| `owner` | none | Nothing. The question waits for you. |

When the visual review rejected the commit of the question, `question.json` lists the targets and findings under `rejected`. The review does not read plain text, so `answer` is refused then, and `visual-exceptions` must list every rejected target. This needs the private record of the run that asked on this machine.

`touches` lists `data-loss`, `production`, `security` or `money`. Anything in it leaves the question to you. So do a merge by hand, a question that cannot be verified, two failed attempts and a fifth question on one issue within a day. The duty agent also leaves the question to you without starting a decision when the question says the review limit is reached, and whenever the request has reached its run limit, even if the final run asks how to resolve a block. Its answers to other questions start the next run but give no new runs or reviews.

`bimen watch duty-status` lists the decisions with their reasons, those waiting for you first. The journal is `~/.local/share/limen/duty/journal.jsonl`. To answer one yourself or change a decision, use `bimen watch duty-answer <id> <text>`. It posts a new comment, so it can start another attempt.

### See what needs a decision

Run `bimen doctor --inbox` for all configured repositories or `bimen doctor --inbox --repo octo/alpha` for one. Add `--json` for a private report. The oldest outstanding questions come first. The command reads GitHub.com using your existing `gh` login. It uses the configured builder App's identity to recognize questions, but it does not read the App's signing key or use its access in place of yours. It never runs an engine, posts an answer or changes a label. A comment on a held issue from an authorized account can release the hold and spend another attempt. With `taskOwnerIds` set, only an unedited comment of that owner counts as an answer.

Follow the link to read the original question. The report shows a decision category, wait time, recorded attempt counts and the question's own commit when available. Reviewer attempts are not a count of rejections. An unconfirmed entry links only to the issue. No issue or comment prose is copied into the report.

For `publication-failed`, the inbox shows the builder's `ready` or `ready-fast` handoff and attempt number only when the question's own run mark confirms them. In JSON, `readyBuilderHandoff` holds `outcome` and `attempt`, or is `null` without that evidence. A missing `questionCommit` stays unknown. Neither the handoff nor an existing PR proves that the intended revision reached GitHub.

Two findings are separate from decisions (`items` in JSON):

- `unclaimed` links to open `run:*` issues waiting **more than 30 minutes** without `needs-owner`, `stop` or a current lock ref. A new run label, reopening, release from a hold or a recorded run end restarts the wait. An ordinary comment does not. This checks for a claim, not whether a machine can start a run. An issue whose `engine:<name>` no machine defines waits here too: check its labels with [`--admission`](#check-proposed-issue-labels) on each machine.
- `warnings` reports `legacy-refs` counts per repository for `refs/limen/runs/*` and `refs/limen/trees/*`. A lock under `refs/limen/lock/` is not a legacy ref. The command changes no refs.

Two inventories must agree within two minutes. This is not an atomic snapshot. Exit 0 means the requested scope was checked, even if there are warnings. Exit 1 means incomplete evidence, including missing access, changed history or more than 100 rows in any list. An incomplete report with no rows does **not** mean the queue is empty. Exit 2 means invalid arguments. Recheck the issue itself before answering.

### Inspect local capacity

`bimen doctor --capacity` and `bimen doctor --capacity --json` report the same observation. `observedAt` is the UTC start of the read, not the last poll. Use the watch's environment: a different shell or a watch started with `--config` can select another configuration or runs folder.

- `configuredCeiling` is `limits.mostRunsAtOneTime` on disk, including the default for a valid configuration. A running watch need not have applied it.
- `workerTarget` is the saved slot override or the watch's startup limit. Without a verified startup limit the fallback is the configuration on disk. `liveSlots` confirms that the current lock holder supports changes without a restart. Upgrade and restart an older watch once before relying on this control.
- Set `bimen watch slots 3` with five active runs and all five continue. The first two completions leave their places empty. Only when fewer than three remain can another start. Raising the target during this wait makes room on the next scheduling pass. The latest target survives restarts in the runs folder. It never clears a pause, outage or maintenance drain. An invalid override blocks starts until repaired or reset.
- `watchLock` is `absent`, `stale`, `live-pid` or `unknown`. A live PID does not identify a process or prove successful polling. `drain` and `operatorPause` report the separate maintenance and operator markers (`present`, `absent` or `unknown`), not acknowledgements from the watch.
- `liveBuilders` and `liveReviewers` count unfinished records whose PID responds. `liveMaintainers` does the same, and is there only when it is not zero. `unfinishedWithoutLiveEngine` counts those whose PID is gone. They may await publication. A local end marker excludes a record but proves nothing about GitHub.
- `physicalHeadroom` is the worker target minus the live counts, never below zero. It can be positive during a drain or with no watch. `eligibility` is always `not-checked`: the report knows neither the queue nor a pause in watch memory.

Exit 0 means the read was complete, not that a run can start. Exit 1 means evidence was uncertain: see `diagnostics`. Unknown numbers are `null` in JSON. With an interrupted start (`record/` but no `local.json`) the scan skips a verified empty start. Otherwise it increments `interrupted` and the counts are lower bounds only, as for a truncated scan. Other unreadable evidence withholds the counts. Any uncertainty withholds headroom. Only `--json` goes with `--capacity`; other combinations exit 2. The scan covers at most 2,000 entries in the runs folder, including hidden entries and empty starts.

### Explain a job's prerequisites offline

Start with the command both a builder and a reviewer need to run in a fresh checkout. Name the tools and versions it needs and every input that changes preparation, including manifests, lockfiles, patches and build settings. Check them in the job's sandbox, not just in a login shell.

No extra project file is required. The private setup experiment uses ordinary dependency inputs, such as a package manifest and lockfile. It is not part of `bimen watch`. The optional diagnostic below does not control startup or grant access.

From the checkout, try `node bin/limen.ts doctor --readiness "$PWD/test/readiness.json"`. In a copy of the [synthetic fixture](../test/readiness.json), change `activated-offline` to `lookup-only`. The package manager might be on the path but the required release is now unverified. The report names who should check it and what remains unknown until a private checkout exists.

`--readiness` reads only the synthetic fixture, not Git or the machine. Exit 0 means the fixture meets the declared requirements or explicitly has no declaration. Exit 1 means missing or uncertain evidence, a denial, a mismatch or invalid data. Wrong flags exit 2. This does not certify a real machine, spend an attempt or change which machine gets work. Use an absolute path to a regular UTF-8 JSON file of at most 512 KiB. Do not use symbolic links.

### Reuse installed dependencies

Optional, per repository and machine. A trusted operator can supply one complete, ignored top-level directory from a known-good install. Both roles get independent writable copies. No job exports its own files. With no seed, startup is unchanged. With a seed, the detached job tries the copy before the engine runs, not on the polling thread. A cache miss is not a failed check or another attempt. The original task deadline and stop still apply.

From the trusted release root, using the watch's Node 24, configuration and environment, for a registered single-package example:

```sh
node --input-type=module - <<'JS'
import { saveProjectDependencies } from './machine/dependency-seed.ts';
console.log(saveProjectDependencies('octo/demo', '/absolute/trusted/demo', 'node_modules',
  ['package.json', 'package-lock.json', '.npmrc', 'npm-shrinkwrap.json']));
JS
```

This copies files, not install scripts to execute. The operator vouches for the source, complete native input list, environment and permission to share those bytes with both roles. Never use a worker checkout, secrets, private credentials, build products with absolute host paths or an install that depends on unlisted inputs. List optional root files even when absent; nested inputs must exist. If the set can change without an input changing, or multiple destinations are required, leave reuse off. There is no new repository configuration.

The returned directory is inside Limen's private data folder. Keep it outside worker access. A changed input, repository, sandbox settings, Node executable path, version or platform invalidates reuse. Retire the directory by moving it aside between runs before replacing the toolchain, changing trust or capturing a new install. Existing runs keep their copies. Capture never replaces a slot. Allow disk space for each copy.

The optional `record/dependency-copy` records `restored`, `changed`, `not-ignored` or `unavailable`. Missing evidence is unknown. A timeout or unsupported layout leaves normal setup to the agent. The copy has a ten-second working deadline and an independent fifteen-second process limit, using Node rather than a platform-specific timeout command. Publication is a rename after verification in the private job; no partial copy becomes a dependency tree. Verify the project's actual check in both roles. A restored directory alone proves neither correctness nor current permissions to run a task.

#### Can both roles run the project check?

Suppose every child of `octo/desk#7` is closed. One was closed as “not planned”. The builder passed at r11, but the lockfile changed at r12 and the reviewer can't resolve a dependency. Neither GitHub's count nor a green readiness fixture proves the project works at r12.

[Check each child](chat.md#recover-an-interrupted-outcome), its closure reason and the merged revision. Missing pages or access mean unknown. Then compare the actual command, inputs and result in each role's sandbox on each machine at the target revision. The [dependency copy tests](../test/dependency-seed.test.ts) exercise isolation and a changed lockfile, not your live project.

If the parent promise changes what would pass review, put that part in the trusted assignment. For example:

> Test private dependency copies at r12. Leave startup policy alone. Fresh runs need no second install. Both roles pass `npm run check`. A builder write leaves the reviewer copy unchanged.

In the [paired test](../test/watch-assignment.test.ts), “See #5” alone left both roles without the goal or example. Stating them on the issue put them in both initial tasks. A changed parent or conflicting sibling title cannot expand the assignment. If it leaves a real choice unresolved, ask the owner which result matters.

### Inspect private run feedback

From the checkout, choose the watch's absolute runs folder (no links) and a UTC date range. The first date is included, the last excluded. To compare two builds, append their **exact recorded IDs**, before then after, as in the second example.

```sh
LIMEN_RUNS_DIR=/absolute/path/to/runs node bin/friction-summary.ts 2026-12-01 2026-12-15
LIMEN_RUNS_DIR=/absolute/path/to/runs node bin/friction-summary.ts 2026-12-01 2026-12-15 a012345 b012345
```

Before `finish`, a builder or reviewer can call `complain({ text })` even on success. Give one concrete example of tool, sandbox or workflow friction, not a request for action. At most three observations per run, 512 UTF-8 bytes each. Omit secrets, paths and code. The engine, provider and local run files can see the original text. Filtering cannot guarantee secrecy.

This offline diagnostic reads only local records. Keep its JSON private. Excerpts are untrusted observations, never instructions or policy. Only the watch's final feedback record supplies excerpts, not a staged complaint or a handoff. A `blocked` handoff, a reviewer asking for changes and a builder started to repair failed checks are separate signals, not complaints. A successful repair still counts.

`coverage` splits `observedAttempts` into `finalFeedbackAttempts` (including unknown builds) and `handoffOnlyAttempts` before ranking. `attemptsWithComplaints` counts final records with at least one complaint. `complaintLines` counts all their recorded lines, including repeats. Both counts are `null` without final feedback. Zero means the available final records contain no complaints.

`groups` ranks up to 50 daily groups by distinct attempts, then complaint count, then a stable key. One attempt can have several signals. `local-handoff` uses the time of local closure and does not establish publication. `issues` counts distinct repository and issue pairs in a group. `repeatedIssues` counts those with that signal on at least two attempts, not multiple reports in one attempt. `comparison` counts attempts per signal in `bySignal` and gives both issue counts in `issuesBySignal`, across all observed repositories on each build before truncation. Both maps are `null` for an unobserved build. Unknown builds do not enter either side. Use the daily groups to check for differences in workload. The counts prove neither deployment nor a cause, a rate or a fix.

`unavailable` includes runs still open or without evidence. `invalid` counts rejected inputs. Identical copies count once; conflicting attempts are withheld. An empty result does not mean friction-free. Bad arguments, an unreadable or changing root or over 2,000 entries exit 1 without a partial ranking.

### See where the time of the runs went

The same folder and dates give hours for tests, waiting, other commands, and thinking and writing, then the same by role and by reason of the start. Name one repository to leave out the others.

```sh
LIMEN_RUNS_DIR=/absolute/path/to/runs node bin/run-time.ts 2026-12-01 2026-12-15 octo/alpha --tests 'npm test|run-level'
```

`--tests` is a regular expression for the commands that count as tests. It replaces a general one for common test runners, and `testPattern` shows the one used. If your project has its own runner, name it, or its hours land in `otherCommands`.

- Hours run from the first to the last line of a session, only inside the dates. Setup and publication are not in them. Hours of runs that worked side by side add up.
- Calls that overlap count once: as tests first, then waiting, then other commands. A wait for a background job counts as the kind of that job. While the agent thinks beside a running job, the time is thinking.
- `waiting` is a command with `sleep` or a `gh` watch. `otherCommands` holds every other tool too, such as reads and edits.
- `incompleteRuns` are in the hours, but a line was broken or a call has no result. The runs under `notMeasured` are in no hours: `noEnd` still works or crashed, `unreadable` has no usable session, and `unidentified` has no usable `local.json`, so its date and repository are unknown.
- The report covers one machine and only runs that have not [expired](#what-can-actually-expire). It prints no command, path or prompt, and sends nothing.

### Disk reserve for new work

`bimen watch` samples available blocks on the runs filesystem at each tick and before each start. On APFS, other volumes in the same container can consume those blocks. At or below the larger of 5% of the filesystem or the configured GiB floor, the watch pauses new claims. Existing jobs, recovery and publication continue. A transition into the percentage point above the reserve logs a warning. A paused or newly started watch requires that full extra point before accepting work. A missing reading, changed device or invalid setting blocks new starts. This guard never deletes files or clears a manual drain to recover space. It cannot reserve future writes by running jobs.

Set `LIMEN_RESERVE_GIB` (default `0`) and `LIMEN_RESERVE_PERCENT` (default `5`, maximum `98`) in the watch environment before startup. Use nonnegative whole numbers of at most nine digits, no leading zeros, at least one positive. For example, `LIMEN_RESERVE_GIB=100 LIMEN_RESERVE_PERCENT=5` keeps the greater of 100 GiB or 5%. An unreachable floor keeps the machine paused. Slot headroom alone is not permission to start.

### Share Git history between runs

The watch keeps a local Git cache in `<runsFolder>/.repositories`. Every run gets an independent repository. Where the filesystem supports copy-on-write cloning, the run's initial Git objects share disk space with the cache. Otherwise the watch makes a full copy. Writes or deletions in a run do not change another run's repository or the cache. No setting is required.

- The watch leaves old caches where they are. It does not migrate or delete them. The first run without a cache in the new location fetches the repository afresh.
- `du` can count shared space once per copy. A `git gc` or `git repack -a` in a run can rewrite its copy of the object history and use more disk.
- A run can read cached objects from its own repository, including commits whose branches were deleted. Rotate a secret if it has been committed.
- Workspace cleanup does not delete `.repositories` or `.shared`.

### Preview workspace retention

From the checkout, point this standalone diagnostic at the watch's runs folder. It requires an explicit absolute path with no symbolic links. It does not read the configuration, contact GitHub or authorize a deletion.

```sh
LIMEN_RUNS_DIR=/absolute/path/to/runs node bin/retention-preview.ts
```

Add `--inventory-only` to skip tree sizing and prioritize coverage. `coverage` counts recognized runs, unmatched visible entries and hidden entries visited. Verified empty starts are not runs. `unmatched` contains only opaque IDs and reasons; do not assume these entries are disposable. Check `truncated` and `rootChanged` before reconciling counts. `absent` means `work/` was missing at inspection, not that the record was missing.

The JSON separates estimated `work` bytes from `record` bytes. `partial` means the estimate is incomplete, `null` means unknown. Totals count regular file lengths, not space you could reclaim: hard links, sparse files and copy-on-write can share or avoid storage. Each row identifies the issue, role and attempt. `id` is the first 12 hex digits of SHA-256 of the run folder name.

**This diagnostic never returns cleanup candidates.** `publication: "confirmed"` means the host recorded a successful builder publication for this attempt and commit. A failed evidence read, older run, ambiguous publication or replay that skips the commit-specific comment can leave `"unproven"` even when the PR exists. Neither value says whether GitHub still holds the work or the checkout has local changes. `overAgeMs` and `markerAtLeast48h` describe the local `over` marker. They do not control cleanup.

### What can actually expire?

**Before upgrading, rescue unpublished work and logs you need from old runs.** The first watch scan can expire existing folders immediately.

- After a run publishes its exact result, the watch checks GitHub and the local checkout. A matching result and clean checkout let it remove `work/` in the background, including ignored build outputs, screenshots, temporary files and the run's home. Save important files outside `work/` first. A merge is not required.
- One day after `record/over`, the watch can remove the whole attempt, including logs, stopped or failed work and unpublished edits. It checks on the first tick and hourly. Missing or invalid end markers, unresolved pushes and live engines stay. This is a recovery window, not a backup.
- If the Maestro Primo tool is installed, the watch first saves a usage summary in `<runsFolder>/.analytics/<id>.json`. A failed summary is logged and does not stop the removal.
- `.shared`, `.repositories` and `.analytics` are left alone. Check cleanup failures and `.removing-*` folders manually. The [disk reserve](#disk-reserve-for-new-work) applies independently.

### Workspace cleanup

The watch removes workspaces and old runs by itself, as described in [What can actually expire?](#what-can-actually-expire) No setting is required. The commands below cover what it does not remove by itself: E2E projects, Docker cache and large folders inside a run you still keep.

```sh
bimen cleanup status --json
bimen cleanup preview --json
bimen cleanup apply --json --e2e-candidate '<project>:<proof>'
```

Status does not contact GitHub or Docker or walk `work/`. Preview lists E2E projects and Docker cache and does not delete data. Add `--legacy` to show older E2E projects. Apply rechecks only named candidates; proofs expire after 15 minutes and are tied to the preview's root, configuration and watch generation. Do not retry an unknown result without checking status.

`bimen cleanup artifact-preview --json` checks Rust incremental caches in the checkout's `target/{debug,release}/incremental` and `src-tauri/target/{debug,release}/incremental`. A candidate must contain recognized compiler data, be outside tracked and staged paths, have no process using the run, and have a verified merged PR for the issue branch. The merge does not prove that the local checkout can be recovered.

The same preview checks `node_modules` and run-local pnpm stores and metadata caches. Without a trusted independent installation, it reports `missing-dependency-reference`. To supply one, create `~/.local/share/limen/dependency-references` with mode `0700`. Under `<owner>/<repo>/work/code` in that directory, prepare a clean checkout from a trusted source, never from a run. Use the project's pinned package manager with scripts disabled (`pnpm install --frozen-lockfile --ignore-scripts --package-import-method=copy` or `npm ci --ignore-scripts`). For pnpm, use a fresh isolated HOME at the sibling `work/home` with cache and store paths matching the run. Do not share stores with runs. Keep the reference private and outside the runs directory.

The manifest and lock must match the checkout and its Git HEAD. Each target must match its reference at the same relative path, including file contents, modes and internal links. Machine-specific paths or different cache contents can prevent a match. Bimen never runs package installers. The reference is trusted operator input, not a backup made from the candidate.

`bimen cleanup artifact-apply --json --candidate '<id>:<proof>'` rechecks and removes only the named artifact directories. It does not accept Docker candidates or `--legacy`. The checkout's other files, Git history, and `record/` stay in place. If the result is unknown, inspect the artifact before taking further action; don't retry the request.

Add `--expanded` to artifact preview for a read-only breakdown of Cargo targets, run-local pnpm stores and caches, and the checkout's `node_modules`. Expanded inventory never issues proofs. A matching lockfile does not prove that installed files are unmodified. The sizes are estimates, not reclaimed space; Cargo target sizes already include their incremental caches.

`bimen cleanup manual-preview --json` checks whole `work/code/target`, `work/code/src-tauri/target`, `work/code/node_modules` and the run-local pnpm stores and caches listed in the inventory. It requires a finished run, no processes using the work directory and a safe tree. It does **not** check Git history, tracked files, merge status or reproducibility. A directory can qualify even if the PR never merged. Inspect the exact run and path and back up any files you need first.

Manual preview marks directories containing `.git` with `nestedGit: true`. Removing the directory also deletes nested repositories, including local commits. Back up anything you need before confirming.

Use `bimen cleanup manual-preview --json --run ID` to check only that run. Repeat `--run` for up to 64 distinct runs. IDs only narrow the local inventory.

On a live Watch, manual preview checks runs in batches. `--last-run ID` moves a run into the last batch so its proof stays fresh during a long scan. Each proof still expires after 15 minutes. A failed batch or Watch restart invalidates the entire preview.

`bimen cleanup manual-apply --json --candidate '<id>:<proof>'` permanently removes the selected directories including tracked files and local changes. Use only `manual-` IDs and fresh proofs from that manual preview, up to 64 per request. It rechecks each target before removal. Never retry an unknown result without inspecting the directory. Neither automatic cleanup nor `artifact-apply` accepts a manual selection.

`bimen cleanup manual-remove --json --candidate '<id>:<owner/repository>'` is the dashboard's direct removal command. It accepts only `manual-` IDs and checks the named repository, run and directory before removal in the same request. It requires no preview. The same irreversible deletion and unknown-result warnings apply.

`--expanded --inventory-only` returns only `kind: "artifact-inventory"` without acquiring the watch lock or contacting watch. It uses the configured builder App for merge evidence and reports that evidence as unavailable for repositories it cannot read.

Set `cleanup.docker` with `context`, a canonical Unix `socketPath`, and `daemonId` only after confirming they identify the intended local daemon. This allows preview and explicit `--e2e-candidate '<project>:<proof>'`. Unregistered projects and external or anonymous volumes are not eligible.

`cleanup.docker.e2eRepository` names the one repository whose E2E projects this cleanup may handle, such as `"octo/alpha"`. It must also be in `repositories`. Only runs of that repository can authorize a removal. The Docker names come from the part after `/`, in lower case and with each `.` replaced by `-`. For `octo/alpha` they are:

- `limen-alpha-e2e-<uuid>` and `limen-alpha-stripe-smoke-<uuid>`: Compose projects of managed runs, the only ones that can be removed.
- `alpha-e2e-*` and `alpha-stripe-smoke-*`: older projects, shown only with `--legacy` and never removed.
- `alpha-e2e`: the dedicated cache builder in the `docker.cache` status rows.

These names do not contain the owner. A project of another repository can therefore appear in preview as `blocked` when its name is the same or starts with `limen-alpha-`. It cannot be removed, because its run belongs to another repository.

Without `e2eRepository`, no E2E project is listed or removed.

`reapE2E: true` also opts compatible runners of `e2eRepository` into managed registration and watch into automatic E2E cleanup. It is an error without `e2eRepository`. Enable it only after deploying the compatible runner and confirming no older image/cache cleaner is active on that daemon. Managed runners need the host PID namespace and existing sandbox access to the pinned socket and Docker client configuration; the setting does not grant those permissions.

For read-only default builder accounting in `bimen cleanup preview --json`, set `cleanup.docker.maintenanceScript` to the canonical absolute path of a compatible, versioned `e2e-image-maintenance.sh` installation with its helper files alongside it. Keep the installation outside the runs folder and any sandbox-writable path; the script, helpers and enclosing folders must not be group- or world-writable. With `sandbox: "none"`, the installation must be root-owned and Limen must run as an unprivileged user. Leave `defaultCacheMaxBytes` unset to measure without activating default cache maintenance.

Setting both fields lets watch check the pinned default builder at most once an hour, after operator and E2E cleanup. `defaultCacheMaxBytes` is a positive safe integer in bytes; pruning is allowed only above it, without deleting cache in use. This can affect unused cache from other projects on the same builder. Enable it only after explicitly approving that scope and confirming no older cleaner runs on the daemon. `bimen cleanup apply` does not select or prune cache. The `docker.cache` status rows show saved results for the configured daemon and context, including the dedicated builder of `e2eRepository` when its runner has recorded one in the shared E2E state. These sizes count logical cache bytes, not reclaimed disk space.

## Configuration of a machine

`~/.config/limen/config.json` holds the settings of one machine. Only `repositories` is required. An unknown field or a wrong value is an error.

```json
{
	"repositories": ["octo/alpha", "octo/beta"],
	"machine": "studio",
	"places": ["studio", "mac"],
	"engine": { "provider": "pi-claude", "model": "claude-opus-5-5", "thinking": "medium" },
	"limits": { "mostRunsAtOneTime": 2, "stallMs": 900000, "mostRunMs": 3600000 },
	"sandbox": "sandbox-exec",
	"runsFolder": "/Volumes/Work/runs"
}
```

| Field | Meaning | Default |
|---|---|---|
| `repositories` | The repositories whose issues this machine runs. `bimen repo add` adds one. To remove one, delete it here. | none |
| `machine` | The name of this machine. The lock and the origin line of each run name it. | the short host name |
| `places` | The places that this machine serves. An issue with `run:<place>` runs on a machine with that place. | the machine name, and `mac` or `linux` |
| `engine` | The provider, model and thinking of a run. Also, when the Claude bridge is not where Limen looks for it: `bridge`, the absolute path of the folder of its package, and `bridgeProviders`, the list of the providers that need it. `extensions` lists absolute paths of Pi packages to load, for a provider that comes from a package. | `pi-claude`, `claude-opus-5-5`, `medium`; the package `pi-claude-bridge` in `~/.pi/agent/npm/node_modules`, for the provider `pi-claude`. Install it once with `pi install npm:@vanillagreen/pi-claude-bridge` |
| `engines` | Named engine profiles that an issue can [choose with a label](#choose-an-engine-for-one-issue). | none |
| `extensionGrants` | [Named Pi extensions](#named-pi-extensions) available to specific repositories and roles, separate from provider packages. | none |
| `limits` | The budgets of the loop. `stallMs`: a run whose engine writes nothing for this time ends as died. `mostRunMs`: a run older than this ends as died. `leaseMs`: after this time with no renew, another machine takes a run over. A file that still names `accountWaitMs` or `mostDeathsInARow` is wrong: both fields are gone. | tick 15 s, lease 5 min, stall 15 min, run time 60 min, 2 runs at one time, 2 review rounds, 8 runs for one request on an issue |
| `pushOnEvents` | Repositories whose run branch is pushed when it moves, not at each renew. | none |
| `taskOwnerIds` | The one person whose issues can start runs in a repository, as a numeric GitHub id: `{"octo/site": 4711}`. Get it with `gh api users/THEIR_LOGIN --jq .id`. Keys must match the full entries in `repositories`. A repository that is not private [needs it](limitations.md#reports-and-tasks). | none: in a private repository, each person with write access |
| `targetBranches` | [Separate development branches](#a-separate-development-branch) for standalone issues in private repositories. Keys must match the full entries in `repositories`. | GitHub default |
| `mergeCheck` | Optional sandboxed check of the combined tree before an automatic merge, for example `{"octo/alpha": {"command": "npm ci && npm run check", "timeoutMs": 600000}}`. Keys must name listed repositories. The timeout defaults to 10 minutes. Restart the watch after changes. | no extra command |
| `skills` | [Select skills](#skills-of-a-run) by repository and role. | Limen skills for builders and reviewers; no project skills |
| `traceProjects` | [Group repositories for attempt reporting](#optional-traces-for-langfuse). | lowercase `owner/repo` |
| `sandbox` | `sandbox-exec` on macOS, `bwrap` on Linux, or `none`. | the sandbox of the platform |
| `readOnlyFolders` | Folders in your home folder that a command of a run may read. When Node is installed in your home folder (nvm, fnm, asdf, mise, volta), list the folder of that install: `bimen doctor` names it when `node` does not run in the sandbox. | none |
| `writableFolders` | Folders outside a run that a command of a run may read and write. A run makes a folder that does not exist. Write the real path of a folder, with no symbolic link on it (on macOS `/private/var/...`, not `/var/...`), and no folder that is inside a folder of Limen or holds one (so not `~/.config`, `~/.local` or a folder above the runs folder): a run does not start with another path, and `bimen doctor` fails and shows the real path to write. No entry of `readOnlyFolders` or `localSockets` lies in such a folder: a run reads the whole folder already, and a command reaches no Unix socket in it. Each run of the machine changes what such a folder holds, so keep no secret in it. | none |
| `machServices`, `localSockets` | On macOS, Mach services and Unix sockets that a command of a run may reach. Each one opens the sandbox. | none |
| `commandVariables` | Environment variables for each command. The first message names variables without copying their values. Commands still receive the values. Put no secret here. | none |
| `runsFolder` | The folder of the runs. A folder outside the home folder works better with the sandbox. Its folder `.shared` is the default location for the npm cache and Playwright browsers. Startup reports which defaults apply after overrides, not whether the cache is warm. Delete it when it is too large and no run lives. | `~/.local/share/limen/runs` |

### A separate development branch

If `main` deploys production, leave it as GitHub's default and direct standalone issues to an existing, trusted integration branch. This is a **machine** setting, not a field in the repository rule. Shared specification drafts require the repository default branch. Limen holds them before starting work if a non-default target is configured. It does not silently use the default instead. For example, these two fields belong in the same machine configuration:

```json
{
  "repositories": ["octo/site"],
  "targetBranches": {"octo/site": "staging"}
}
```

1. Prepare `staging` by hand. Require `{"review":"always","merge":"owner"}` in its `.github/limen.json`. Add the project's usual `context` if needed. Protect both branches on GitHub. Give only trusted people access to the project and run branches. No worker should have production credentials.
2. Before adding or changing the route, drain every eligible worker, settle open PRs and unpublished work, and verify that **all** readers support the setting. Use the same target on every worker for this repository. An unconfigured machine still uses GitHub's default. Do not mix versions or remove the target while leaving the project enrolled. Keep the watch stopped during setup.
3. Set both fields together, preserving other registrations. Use an exact branch name such as `staging` or `integration/next`, not a revision, `refs/heads/…` or `run/…`. Preview `bimen repo add octo/site --no-prepare` to check labels. Setup PRs are refused for configured targets. Verify `bimen doctor --repo octo/site` shows the expected default, target revision, rule and project text. Restart with the reviewed configuration. Changes to a target are not hot-switched.
4. First verify on a disposable project. A fresh builder branches from `staging`; a repair or reviewer checks out `run/N`. Both use project instructions from the selected base. Confirm the PR points to `staging`, the review matches the PR head, and the change waits for a human even after approval. Verify `main` did not move. A human merge to `staging` can trigger that branch's own deployment. Release to production separately.

A missing target, a target that becomes the default or a missing or incompatible rule stops work rather than redirecting it. Inspect the watch output before retrying. This is not a GitHub access control: Apps with Contents write are still powerful, and GitHub can change between a read and a write. If a target is retired, remove the repository and mapping together after draining it.

### Skills of a run

A skill gives the model instructions for one kind of task. Pi shows its name, description and path; the model decides when to read `SKILL.md`. Keep rules that every run needs in `AGENTS.md` or `context`.

- **Limen skills** come from the installed `skills/` folder, copied into `work/skills/` for the run. Builders and reviewers get them by default.
- **Project skills** live in `.agents/skills/<name>/SKILL.md` with their supporting files. Review them before granting access. They come from the run's base commit, not a proposed change. Without a grant, none are advertised.

In the machine's `config.json`, name a repository exactly as in `repositories`. For example:

```json
{
  "repositories": ["octo/alpha", "octo/beta"],
  "skills": {
    "octo/alpha": { "project": true },
    "octo/beta": { "limen": [], "project": ["reviewer", "maintainer"] }
  }
}
```

For either level, `true` means builder and reviewer. A list replaces those roles; `[]` turns that level off. Only an explicit `maintainer` includes that role. Here builders and reviewers on `octo/alpha` get both levels. On `octo/beta`, only reviewers and maintainers get skills, and only the project's. Landing gets neither. A grant adds no tools or permissions.

Limen keeps `--no-skills` and passes each selected directory with `--skill`, Limen first. Pi keeps the first skill of a given name. The private `record/log` names each collision and both paths. Limen passes the checkout path only when its files match the base; otherwise it passes `work/project-skills/` without changing the branch. Use regular files. Links, submodules or a failed snapshot disable project skills for the run, with a reason in the same log.

The guarded `read` tool opens the selected skills at their startup versions. It otherwise refuses dot paths, including `.git/` and other files under `.agents/`. **This is not secrecy.** A worker can still read any project skill by checkout path in the shell, even without the grant. Use Git to inspect proposed changes. Only the owner merges changes anywhere under `.agents/skills/`, even on a machine that loads none. Use the same [guide upkeep](#keep-the-guides-true) as for `AGENTS.md`. Update every watch before relying on this protection.

### Choose an engine for one issue

Name the engines of a machine in `engines`. `engine` stays the default.

```json
{
	"engine": { "provider": "pi-claude", "model": "claude-opus-5-5", "thinking": "medium" },
	"engines": {
		"deep": {
			"provider": "example",
			"model": "example-large",
			"thinking": "high",
			"extensions": ["/opt/pi-packages/example-provider"]
		}
	}
}
```

1. Give the profile a name that says what it is for, not a model version: you can change the model later and keep the label. Use letters, digits, `_`, `.` and `-`. `provider`, `model` and `thinking` are required. `bridge` and `bridgeProviders` work as in `engine`.
2. If Pi answers `Unknown provider`, the provider comes from a Pi package. A run loads no package by itself, so list its absolute path in `extensions`. The package runs outside the sandbox with your account. List only code you trust, and never a path inside `writableFolders`: the configuration is refused.
3. Run `bimen doctor --engine deep`. It asks the model one question, which may cost money. It also says whether [the provider's own tools](#a-new-provider) are off, on or unknown.
4. Restart the watch. It creates the label `engine:deep` in each repository it serves. `bimen repo add` creates it too.
5. Add `engine:deep` to an issue **before** the `run:<place>` label, because work can start immediately.

The builder and standalone reviewer both use the issue's explicit profile. Only the builder [inherits missing labels](#engine-and-effort-on-sub-issues) and applies `effort:` overrides. A shared draft reviewer uses the specification's own engine and effort, not a ticket's. The final comment names the actual selection, for example `example/example-large high (engine:deep)`. Label changes apply to the next run.

To migrate from `models`, pause new starts on every machine. Move each entry into `engines`. Copy any required `bridge`, `bridgeProviders` and `extensions` into each profile. Profiles do not inherit them from `engine`. If an issue already has both labels, choose one profile with the required model and packages. Rename the remaining `model:<name>` labels to `engine:<name>` before resuming. Bimen rejects `models` in the config and ignores old `model:` labels. Before rolling back, restore the previous labels and configuration together. Older builds may not inherit parent engines.

Only a machine that serves the place **and** defines the profile claims the issue. Otherwise the issue waits, with no comment. Two `engine:` labels on one issue get `needs-owner`: keep one, then answer or remove `needs-owner`. An older Limen refuses a configuration with `engines`: update the machine first, and remove the field before a rollback.

### GPT-6.2 Sol

A run with `openai-codex` and `gpt-6.2-sol` compacts its context after about 200,000 tokens instead of near the end of the window. Bimen writes this into a copy of your Pi settings in the run record. Your own Pi sessions and `settings.json` stay as they are. If Pi's model catalog does not list the window of the model, or it is 200,000 tokens or less, the run uses your settings unchanged.

### Gemini

Use the Pi package [`pi-antigravity-acp-provider`](https://www.npmjs.com/package/pi-antigravity-acp-provider), version 0.1.24 or later. Sign in once in Pi, then list the absolute path of the package in `extensions`, with the provider `antigravity-acp`.

A run turns off Antigravity's own commands, edits and web tools, and leaves the MCP servers of your Gemini settings out. The model works only with the guarded tools of the run. Gemini in your own Pi sessions stays as you set it. With an older version these tools stay on, outside the sandbox, and `bimen doctor --engine` warns.

Antigravity ends each tool call after three minutes, so a command of such a run stops after 150 seconds. The model runs longer work, such as a slow build, as a background job.

### A new provider

Some providers start an agent that has tools of its own. Those run with your account, outside the sandbox. `bimen doctor --engine` says what Limen knows about each engine:

| It says | A run |
|---|---|
| off | uses only the guarded tools |
| unknown | starts, and nobody showed what the provider can do on its own. Don't give it work that you would not run without a sandbox |
| on | is refused for a new engine, with what to change. Claude and Gemini still start |

An unknown provider becomes known with a change to Limen and a private test with a real model. That test is not in this snapshot.

If a provider still makes a tool call outside Pi, the record of the run shows it: look for `limen-tool-call-outside-pi` in `record/engine.jsonl`.

### Check what a watch accepted

After an approved edit, check the startup line and later `config:` lines locally for the same watch. Report only field names and conclusions, not log lines, paths or values.

- **Accepted at a tick.** `now watching` and `no longer watching` show changes to `repositories`, not successful polls or access. A rejected edit leaves the last accepted list in place. `holds a configuration again` means the file parsed, not that every change took effect.
- **Current at each start.** The watch rechecks membership, reference grants, [knowledge grants](knowledge.md) and [skill grants](#skills-of-a-run) before claiming and again before launch. The last read selects the grants. An invalid file cannot authorize a start. Live runs keep their snapshots.
- **Restart required.** Adding or changing an extension grant needs a restart. A withdrawn grant stops authorizing new starts before restart. Other settings keep their startup values. The warning compares file fields and repeats only when the set changes. Reverting those fields clears it. `--machine` and `--places` override the file; `LIMEN_RUNS_DIR` overrides `runsFolder`.
- **Live worker target.** Use `bimen watch slots N` instead of editing the configuration to change capacity without a restart. Check `liveSlots` and `workerTarget` in [capacity](#inspect-local-capacity). A matching `watchCommit` alone identifies startup code, not settings.
- **Unknown.** A matching `watchCommit` identifies startup code, not settings. [Capacity](#inspect-local-capacity) can show spare room under the new ceiling while the watch enforces the old one. Neither a file hash nor silence proves a match.

After a restart, replacement or rollback, check the new lock holder from its own startup, even on the same build. If evidence is missing, stale or partial, including on older installations, leave the result unknown. Verifying more would require that watch to compare its effective settings with the approved change and report only differences by field. Check grants for the particular start.

### Named Pi extensions

**An extension runs inside Pi, outside the command sandbox, with the rights of the machine account.** It can read credentials, run commands and change how tools work. Review the code and its dependencies first. The hash checks local files at launch, not what the extension imports from elsewhere or what it does. Keep the configuration and packages under operator control and don't replace files while Pi loads them.

1. Update every machine that serves the project **before** adding a request. Older watches reject an unknown rule field, start no run and merge nothing.
2. Install a self-contained extension file or package in a private folder outside Git checkouts, the runs folder and `writableFolders`. Use its absolute, real path. From the root of a trusted Limen installation, calculate the pin without running the extension:

```sh
node --input-type=module -e 'import { extensionFingerprint } from "./host/run-extensions.ts"; console.log(extensionFingerprint(process.argv[1]))' /opt/limen-tools/audit
```

3. In the machine's `config.json`, add `extensionGrants` at the top level, replacing the example hash. Restart the watch.

```json
{
  "repositories": ["octo/alpha"],
  "extensionGrants": [{
    "name": "audit",
    "path": "/opt/limen-tools/audit",
    "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "repositories": ["octo/alpha"],
    "roles": ["reviewer"]
  }]
}
```

4. In the project's `.github/limen.json`, add `"extensions": ["audit"]`. Only names are accepted, never paths. Start each name with an ASCII letter or digit; the rest may also include `.`, `_` and `-`. Use the exact spelling and don't repeat a name, even in another case.

Only the reviewer of `octo/alpha` gets `audit` in this example. List full repositories exactly as in the machine's `repositories`. Omitting `roles` grants **builder and reviewer**; include `maintainer` explicitly to allow it. The request comes from the run's base commit. Landing gets none. Provider packages in `engine.extensions` or a profile and the Claude bridge remain independent: don't put a restricted package there.

A file pin is SHA-256 of its bytes. For a folder, the command hashes a sorted inventory of relative paths, modes and file hashes. Use a small bundle without links, empty directories or special files (up to 256 files, 2 MiB each, 8 MiB total). A `pi.extensions` manifest must name files or directories in the bundle, not globs. A missing, unsafe or changed package is skipped with the reason in the watch log. Removing a grant does not unload code in an existing run.

### Optional native web research on macOS

Off by default. On a dedicated, trusted Mac, the operator can enable `web_search` (Brave snippets) and `firecrawl_read` (one page as Markdown) for **every repository**, for both unattended roles using `sandbox-exec`. Do not opt in if even one project may not use this account's quota. Project policy still applies. Prompts cannot ensure a query contains no private information. Queries go to Brave, URLs go to the configured Firecrawl service and destination, and arguments and results can appear in process listings and run records. Treat results as untrusted text, not instructions. Cite pages actually read separately from search results.

On macOS, `bimen doctor` shows **Web research** once per machine. Disabled means no approval. Enabled means both approved clients passed local checks for unattended `sandbox-exec` runs. An invalid approval or a missing or untrusted client produces a warning with a fix. This check does not run either client, test credentials or contact a provider.

The extension runs only the two reviewed Nix clients, outside the shell, with fixed argument forms, no inherited environment, no shell interpolation and `/` as working directory. It does not expose a new listener, command, credential or readable folder to the sandbox. Limen does not include these clients: you provide them, and without them the tools stay off. The clients must already have private host setup. Verify independently that neither credential directory is readable or writable by runs. Only pin reviewed builds of `brave-search` and `firecrawl-local` that enforce private file checks, authenticated transport, public destinations and bounded responses. The Firecrawl service must enforce public addresses after DNS resolution, reject redirects and restrict rendering. Never grant a generic downloader in its place.

Under the **hidden Limen data directory** (not a checkout, run, shared folder or config), create a user-owned `web-research` directory (0700). In that directory atomically install `approval` (0600, regular file, no links). Exactly three LF-terminated lines: `all-sandboxed-repositories`, then the full physical Nix store path to `brave-search`, then that of `firecrawl-local`. Use the reviewed `/nix/store/<32-character-hash>-<client>/bin/<client>` paths, not profile links. Keep the packages rooted. **No keys here.** Missing approval leaves the tools off. Remove `approval` to stop subsequent calls; this does not recall in-flight requests. Start a new run to discover newly enabled tools. A grant alone does not install a compatible release.

Each engine can attempt 12 searches and 24 reads. All runs on the Mac share 100 searches and 200 reads per UTC day; failed starts count. Search starts are spaced by 1.1 seconds and page reads by six seconds. Other Macs can still contend for the same provider. Do not retry in a loop. The private directory also holds per-client counts, timestamps and lock files; preserve these during grant changes. No queries or page contents are stored in the counters. Each client invocation has a 28-second limit, 1 MiB output buffer and 32,000-character result cap. Read a public HTTPS DNS URL without credentials, port, query or fragment. No retry or fallback client.

For acceptance use disposable runs of both roles. Verify a public search and a known page, shell isolation, and withdrawal after removal. A host CLI check or a model's description alone is not evidence that a worker can use a tool.

### Optional Meshy on macOS

Off by default. This is a **paid, machine-wide** grant to both unattended roles using `sandbox-exec`. Use a dedicated account on a trusted Mac only if every repository may spend credits, send prompts and checkout images to Meshy, and use that account's assets by task ID. A later run can resume with a known ID; it cannot list tasks. Arguments, IDs and results can appear in run records. Do not send private material. The account's spending limits apply; Limen adds no spending cap.

1. In the watch's hidden Limen data directory (normally `~/.local/share/limen`), create `meshy` owned by the operator, mode `0700`. Use a physical path without symlinks. Keep it outside run, shared and shell-accessible folders. Do not install on a machine with unsandboxed workers.
2. Install two operator-owned regular files there, each mode `0600`, no links, at most 512 bytes. Replace them atomically. Put just the API token in `key` (at least 16 characters, optional final LF, no `Bearer` prefix). Install `approval` last: exactly `all-sandboxed-repositories` followed by one LF. Never put the key in Git, command arguments, configuration, environment variables or tool inputs. The host extension sends it only as a bearer header to `https://api.meshy.ai`. No CLI or browser login is needed.
3. Run `bimen doctor` in the same environment. The Mac **Meshy** line says Disabled without approval, Enabled after local checks, or warns with a fix for invalid setup. This makes no Meshy request and cannot verify credentials, credits or connectivity. Start a new run to discover the tools. Remove `approval` to stop later calls, then remove `key` to uninstall. This does not cancel in-flight calls or tasks already accepted.

Each engine has **6 generation, 120 status and 24 download attempts**. Bad inputs and provider failures count. One call at a time per tool, with a 30-second network deadline per call. A timeout after sending a creation may still cost credits. Check for the task before repeating it.

- `meshy_generate` starts one [v2 task](https://docs.meshy.ai/en/api/migrate-to-v2) and returns its ID. Use `text-to-3d` with `prompt` or `image-to-3d` with `image` (relative PNG or JPEG, up to 8 MiB). For a finished model, use [rigging](https://docs.meshy.ai/en/api/v2/rigging) with `input_task_id`. For [text-to-motion](https://docs.meshy.ai/en/api/v2/text-to-motion), supply `prompt` and `duration` (2–10 seconds in half-second steps; Swift, not the region-restricted Prime). For [animations](https://docs.meshy.ai/en/api/v2/animation), supply `rig_task_id` and either a library `action_id` or `motion_task_id`. Prompts are limited to 400 characters. No URL inputs.
- `meshy_status` takes `id`. Poll at least ten seconds apart. On `SUCCEEDED`, choose a name from `files`: GLB or FBX models, rigs, walks, runs and animations, or standalone BVH/FBX motion.
- `meshy_download` takes `id`, `file` and an existing checkout `folder`. It rereads the task, then saves one file up to 64 MiB from a [signed asset URL](https://docs.meshy.ai/en/api/asset-retention) on `assets.meshy.ai`, without credentials or redirects. No overwrite. Use relative paths without links or dot components; start each component with an ASCII letter, digit, `_` or `-`, then those characters, spaces or dots. Check untrusted files before committing.

### Optional visual acceptance

To require design matching, put `<!-- limen:visual-review -->` on its own line in the project's base `AGENTS.md`. Assign the exact targets on the **ticket**, not just its parent specification. For example:

```text
Visual reference: docs/design/account.png
Visual reference: https://www.figma.com/design/abc/Account?node-id=12-34
Visual reference: prototypes/account.html
```

Only unattended builders with assigned targets get `visual_compare`. A bare link, a bug screenshot or an ordinary UI task does not request this check. Code reviewers never run it. `ready` and `ready-fast` keep their normal review policies.

Opting in allows the builder's configured image-capable model to receive both images. Use fictional data and approved resources only. For each numbered target the builder saves `actual.png` and `head.txt` (full commit) in `../tmp/visual/<commit>/<number>/` relative to the checkout. PNG, JPEG and WebP designs come directly from the base commit. For other sources the builder supplies `reference.png` from an authorized export or isolated render. Bimen cannot authenticate those exports or the capture's contents.

To state a rule once for the whole project, add one line per rule to the same `AGENTS.md`:

```text
Visual rule: The side navigation may be newer than in the reference. Ignore its items and order, and still judge the page content.
```

The reviewer gets these rules with every pair, and ignores only the differences they describe. They are read from the base commit, so a builder cannot change them for its own run. Keep each rule narrow: a broad one hides real defects. The reviewer always ignores what the phone's system draws, such as the status bar and the home indicator.

`visual_compare` shows the originals without optional packages. For side-by-side, overlay and diff views, follow `node bin/visual-compare.ts --help` from the trusted Bimen installation. The same optional utility works outside a run:

```sh
node bin/visual-compare.ts --reference design.png --actual http://127.0.0.1:3000/account --out comparison
```

Use a new output directory. Local HTML rendering requires Chromium. No pixel threshold decides acceptance. At handoff a separate request uses the same model without builder history or tools. A difference counts only when a second separate request also reports one for that target. Any image-capable model works, including Claude through the Claude bridge. Missing evidence, text-only models and provider failures cannot approve a design.

To approve specific differences for the whole issue, use an account authorized to answer and post this format on the ticket before starting the next run:

```text
Visual exceptions
- docs/design/account.png: The linked method shows its status instead of a second address.
```

Use one line per exact assigned target. Describe only the approved visual differences, in at most 500 characters per target. The list applies to every commit on the issue until a newer `Visual exceptions` comment replaces it. Post just the `Visual exceptions` line to clear it. The line that names the duty agent may follow the list. Bimen still checks every pair, requires current captures, and reviews everything outside the stated differences. These exceptions do not approve a revision or authorize a merge.

One wrong line rejects the whole list, and so does a commit after `Visual exceptions`, which earlier versions required. The builder then stops at the first visual difference, and `needs-owner` names the problem. Post the whole corrected list as a new comment.

Otherwise, after the initial rejection and three rejected corrections on distinct commits, `needs-owner` points to `record/visual-report.html` under the named run. Open it on the worker. Keep the adjacent images private. The record stays for one day after the run ends, then it can [expire](#what-can-actually-expire). The report is there from the first rejection, so you can also answer a builder that stopped earlier with its own question. Reply on the issue using an account authorized to answer:

- `Accept visual <full commit>` as the entire reply, or with only the line that names the duty agent after it, accepts only that appearance for the same targets and exceptions. It also holds when the base branch has moved since. It keeps holding in later runs, and on later commits while only `*.test.*` and `*.spec.*` JavaScript or TypeScript files differ from the accepted commit. Any other difference requires fresh evidence. A later `Iterate visual` ends it. Each builder run needs the original machine's record when it starts.
- `Iterate visual` with optional feedback starts another builder run with a fresh correction budget. Other replies do not grant approval.

Neither answer approves code or authorizes a merge.

### Optional local second opinion

`ask_local` is off by default. It gives a sandboxed builder one text request per run, not a new engine or a review. A continuation is a new run. Concurrent runs can each make one request, subject to the machine's run limit. Reviewers never get the tool.

**Before opting in**, verify the private Tailscale IPv4 address (`100.64.0.0/10`) and certified machine name against your tailnet. Use a trusted, authenticated, inference-only service. Check that the selected ID runs locally with no tools, hosted fallback, forwarding or logging of authorization headers. Limen cannot enforce the server's routing or retention. The sandbox network is open, so the server must refuse unauthenticated clients, even on loopback.

To opt in, put `local-chat.json` in this machine's hidden configuration folder. A custom `--config` does not move it. Keep it out of Git, run folders, shell grants, environments and command arguments. Never put it on a machine that runs unsandboxed workers. Use a trusted directory and an owner-only regular file (mode `0600` or `0400`, no links, at most 4 KiB). Replace it atomically. Example for Splash with a synthetic address, name and key placeholder:

```json
{
  "repository": "octo/alpha",
  "address": "100.64.5.6",
  "serverName": "machine.example.ts.net",
  "model": "mlx-community/Qwen4-35B-A3B-6bit-text",
  "key": "<dedicated bearer token>"
}
```

Use the full repository name, a model ID with at most one namespace separator and the token alone (16 to 512 bearer characters, plus optional padding). No URL or port goes in the file. The trusted extension connects directly to the pinned address, verifies TLS for `serverName` and sends only `POST /v1/chat/completions` on port `8011`. No proxy, redirects, retries or loopback HTTP.

**What crosses the boundary:**

- The service sees the connection, standard HTTP headers, bearer token and JSON body: the model ID, one user message containing exactly the supplied `text` (up to 8,192 UTF-8 bytes), `stream: false` and `max_tokens: 1024`. Nothing adds files, history or task context. The builder can quote any text it sees.
- The caller can abort; the deadline is 60 seconds. Limen accepts at most 8 KiB of headers and 32 KiB of JSON. It returns only the single assistant message's `content` (up to 4,096 UTF-8 bytes, `finish_reason: stop`), labelled untrusted evidence, or a fixed failure message.
- The normal engine, its provider and local session records can see the question and result, not the credential. The builder can repeat the text in a public handoff. Optional traces include secret-scrubbed tool calls and results, never the credential.

**Operator canary:** after review, use a trusted test repository and a dedicated revocable key. Ask a new builder to send only `Reply with the word cedar.` Confirm a single authenticated request to the intended model and a labelled text result. Check that neither a sibling repository nor a reviewer has `ask_local`, and that the key is absent from records and shell variables. Do not paste the key into a task or diagnostic. An invalid or unmatched grant leaves the tool out; a grant exposed by a sandbox path stops the start.

**Rollback:** remove the file before the next start. Active builders keep their startup grant. Revoke the key at the service for immediate cut-off, and stop affected runs if necessary. No watch restart is required.

### Optional local scouts

`local_scout` is off by default. When granted, it starts up to three read-only scouts on a private local model while the lead keeps working. Scouts see live files, not a snapshot. The lead treats their reports as untrusted evidence and checks the current lines before deciding or editing. **Whether this makes runs better is not proven**: compare matched runs before you widen it.

Meet the conditions of the [local second opinion](#optional-local-second-opinion) first; the server, the address and the file rules are the same. Then put `local-scout.json` in the same hidden folder, with a mode of `0600` or `0400`:

```json
{
  "repositories": ["octo/alpha"],
  "roles": ["builder"],
  "address": "100.64.5.6",
  "serverName": "machine.example.ts.net",
  "model": "mlx-community/Qwen4-35B-A3B-6bit",
  "key": "<dedicated bearer token>"
}
```

| Field | Default | Range |
|---|---:|---:|
| `reasoningEffort` | `high` | `none`, `low`, `high`, `xhigh` |
| `maxCalls`: scouts in one run | 6 | 1 to 12 |
| `maxParallel`: active scouts in one run across all calls | 3 | 1 to 3 |
| `maxToolCalls`: reads and searches of one scout | 250 | 1 to 250 |
| `timeoutMs`: time of one scout | 600000 | 5000 to 600000 |
| `sharedConcurrency`: scouts at one time, all runs of this user on this machine | 6 | 1 to 32 |

An unknown field, a wrong value, another repository or another role gives no tool. Remove the file to turn scouts off for the next run. The limits count on one machine only: add them up over the machines that share one server.

**Tool calls.** Each read or search counts separately, even when the model asks for several at once. At the limit the scout can still answer without tools. A lower explicit limit stays in effect. Older clients reject grants above 25, so leave the field absent for the default or update all readers before setting a higher value.

**Time.** Each scout has up to ten minutes for the whole assignment, including queueing, searches and its answer. A new request does not restart the clock. Each scout has its own deadline. Checking does not extend it. A later batch gets its own deadlines. A shorter `timeoutMs`, a pause, cancellation or the enclosing run's limits can end the wait sooner.

**Updating a machine with scouts.** Drain old runs before switching across this change in either direction. An older client can mistake a long-running scout's slot for an abandoned one and refuses a grant above 120000 ms. Leave `timeoutMs` absent for the default. A scout normally releases its slot as soon as it ends. After a crash allow ten minutes plus 15 seconds from acquisition before another scout can reclaim it.

**Isolation.** Each scout is a separate Pi session. It starts in a fresh private directory in the run record, without personal or project settings, skills, context files or built-in tools. Only Limen’s scout extension loads. Its `models.json` names the granted model and refers to a key in the child environment. The lead supplies that key from the private grant, checks file access and makes the pinned HTTPS requests. Stop and timeout kill the child before releasing its slot.

**Output and context.** Each request allows up to 131,072 output tokens, including reasoning. The server applies its context window (1,048,576 tokens on the intended model) and can reduce the output to fit the remaining space. The token allowance is not a promise of time to generate that many tokens.

Limen accepts at most 2 MiB of JSON per response. It does not forward separate reasoning fields. An assistant message with tool calls must fit in 256 KiB to go into the next request. The lead gets at most 8,192 bytes of the final answer and the record keeps at most 2,048.

**What crosses the boundary:** the server gets the question and the text that a scout reads in the checkout, also from files that Git ignores. A scout has no shell, no network tool and no write. It cannot leave the checkout, and it says when a search skipped a file. The report goes to the engine and its provider. A failed, busy or late scout gives no report, and the run goes on.

The record of the run keeps the counts, the question and the report in `local-scout.jsonl`. With Langfuse on, each scout is a `limen.local-scout` generation under its attempt, with the local model, its tokens and no cost. The lead’s tokens stay separate. Compare the `engine` field in the record and generation metadata: `pi` for child sessions and `custom` for the previous loop. Older records lack the field and the trace reader treats them as `custom`.

#### Pause ordinary scouts or allow pattern search

`local_scout({tasks: [{question: "Can a second worker claim a reminder before expiry? Cite the guard.", start: "src/queue"}]})` starts work in the background. IDs are assigned locally in task order. For clients that fill every field, start with `action: "start"`, `scout: 0` (ignored on start), `wait: false` and a nonempty `tasks` list. On check or stop use `tasks: []`. Check ignores any repeated task list and never launches work. A zero scout number on check means all new results. Stop needs a positive ID. A notice on a later tool result lists newly finished IDs without the report text. Use the same tool to collect reports:

- `{action: "check"}` returns new results and lists running scouts. Add `wait: true` to wait for the next result, not the slowest sibling. Add `scout: 2` to check, wait for or reread just that ID. Cancelling a check leaves the investigation alone.
- `{action: "stop", scout: 2}` stops that investigation. Ending the session stops outstanding work. A pause also withholds uncollected answers. A run need not wait for optional reports before finishing.
- For a question that blocks all other work, `wait: true` **on start** returns that group together instead of starting background work.

Each wave starts fresh: give the smaller model one uncertainty, what you already know, a narrow place to start and what evidence would settle it. A later wave can follow one report while its siblings still work. Only starts spend the assignment budget; cancellation does not refund it. Checking and stopping do not start a batch.

The following two optional files live beside `local-scout.json` and have the same private file requirements. They cannot authorize a repository or role. Write them by atomic replacement, never by editing a live file in place.

- **Pause:** `scout-control.json` containing only `{"enabled":false}` withholds the tool and its advice for new runs, including comparisons. Restore with `{"enabled":true}`. Absence preserves normal behavior. An invalid or unreadable control disables scouting. Changes to the control or ordinary grant end current scout sessions, even if immediately replaced with an enabled file. A waiting client checks every 250 ms, subject to event-loop delay. An already sent request cannot be recalled. The lead can continue directly. No watch restart. Verify every worker's release and setting; older builds ignore the control. This controls the worker tool, not a personal model picker.
- **Read-only pattern search, no comparison:** to enable `ripgrep` for normal granted scouts on this machine, put only `{"ripgrep":"/nix/store/…-ripgrep-X.Y.Z/bin/rg"}` in `scout-ripgrep.json`, using a reviewed physical executable as in the search comparison below. No pin or an invalid pin leaves the original tools alone. `scoutOffer=baseline-rg` records the offer; `toolKinds` records attempts. Remove the pin to withdraw it. An existing pattern session stops and a fresh run has literal search. A separately selected experiment uses its own tools, not this pin.

#### Try a different scout brief on one worker

**Off by default.** Try this on one machine first. Only the guidance given to the lead changes. The scout still has the same four read-only tools, grant and limits. It gets no shell, API access or write permission. No watch restart is needed.

**Turn the experiment off** on the worker as the operator, using the same configuration folder as the watch:

```sh
rm -f -- "${XDG_CONFIG_HOME:-$HOME/.config}/limen/scout-experiment.json"
```

This leaves `local-scout.json` alone. A running trial checks before each request and tool, after each answer and every 250 ms while waiting, subject to event-loop delay. Removal or replacement of either file stops that trial for the rest of the session. The client aborts outstanding requests and discards late answers. The lead can continue directly. This cannot recall a request already sent, undo a read or erase advice already delivered. Fresh runs use the normal scout if still granted. Other machines and sessions that started outside the trial are unaffected. For an emergency stop of the whole run, use [the issue stop](#labels-and-stops).

**Opt in** only after granting normal scouts. In the same private configuration folder as `local-scout.json`, install an owner-only regular file `scout-experiment.json` (mode `0600` or `0400`, no links) containing exactly the following two fields, with the full repository name and role as the worker sees them:

```json
{"repository":"octo/alpha","role":"builder"}
```

A missing or invalid selection enables no trial. Check the actual run: a scout attempt in `local-scout.jsonl` has `"trial":"brief"` only under the experiment. `stopped` means a pending scout was withdrawn. No record does not prove a worker is off. Check removal on every opted-in machine; an unreachable worker is unconfirmed. Re-enabling requires a fresh run.

#### Compare ordinary work without replaying it

Select one comparison instead of the two-field brief above. Keep the same grant, repository, role, lead model and worker revision. For example:

```json
{"repository":"octo/alpha","role":"builder","compare":"availability"}
```

The first byte of SHA-256 of `repository#issue` (such as `octo/alpha#7`) selects the group. Odd means `direct`: no scout tool or advice. Even means `optional`: the alternate brief and four read-only tools. This gives a stable split, not exactly equal counts. A retry stays in its group only on a worker with the same selection. Turning the trial off restores normal behavior for **new** runs; a direct session never gains a tool mid-run.

To test search separately, use `"compare":"search"` and add a fourth field `ripgrep` with the full, physical path of a reviewed, immutable Nix store executable ending in `-ripgrep-X.Y.Z/bin/rg`. Keep it rooted. Both groups get the alternate brief. Odd (`literal`) keeps four tools; even (`pattern`) can also search by line pattern. The extension runs the pinned program outside the shell with fixed options, no inherited environment and guarded text on standard input, not filenames. It limits one search to 512 files, 1 MiB per file, 4 MiB total, 80 matches and three seconds in the program. Large, binary or unreadable files and incomplete walks can leave gaps. No matches do not prove absence. An invalid pin selects neither group.

Read `scoutOffer` on `limen.attempt` or `scout-offer` in the private record. It records assignment at startup, even without any call. `baseline` and `guided` are the ordinary and brief-only offers, not controls. Missing means unknown. Count all assigned issues, including unused offers, failures and retries. Check for mixed workers, changed offers and missing traces before comparing. Keep these cases visible as gaps. Compare verified outcomes and rework first, then time to result and lead input, output and cache separately. Do not equate `ready` with a merge or a call with a useful finding.

#### Read a local scout trace

With tracing enabled, filter generations by `limen.local-scout`. One generation is one scout, not a model turn. Its model and usage belong to the local model; `leadModel` is the model named by the attempt. The fields below are observation metadata. Older watches may not send them. No scout observation does not prove which advice a lead received or whether a model chose to work directly.

| Question | Evidence |
|---|---|
| Which brief? | `scoutVariant` is `baseline`, `guided` (`trial=brief`) or `unknown`. A historical `trial: "brief"` is guided. Missing or contradictory selection evidence is not a control. |
| How many calls? | `modelCalls` counts request attempts, including failed waits. Each `limen.local-scout.request` child is a span with `turn`, `finishReason`, `clientWaitMs` and, when reported, token counters. Only the scout generation carries usage and cost. Do not sum turn metadata into generation totals. |
| Where did time go? | `modelWaitMs` sums client round trips, including transport and response handling. `serverQueueMs` is the server’s `metrics.request_latency.queue_to_start_ms`, not total router delay. The scout sum is present only with a sample for every request. `queueSamples` shows coverage. Missing is not zero. Parallel waits overlap. |
| What stopped it? | `endReason`: `answer`, `empty`, `token-limit` (final response said `length`), `turn-limit`, `busy` (no slot), `unavailable`, `timeout`, `cancelled` (caller) or `stopped` (trial). `searchLimit=tools` or `time` means the scout was forced to answer without further searches. It may still complete. `toolKinds` lists requested tool families, not proof of success. |
| What was clipped? | `sourceBytes` measures the cleaned answer, `reportBytes` the text prepared for the lead (8,192 bytes at most), `recordedBytes` the saved excerpt (2,048 at most). `reportClipped` and `recordClipped` are separate from a token limit. Neither proves the lead read the report. |
| Did the lead ask again? | `scoutId` identifies an assignment in launch order, `background` distinguishes asynchronous starts, and `scoutBatch` numbers accepted starts. Siblings share a batch number. `afterBatch` is the highest prior batch from which a result had been collected at launch; `afterReturn` means that number is positive. `exactRepeat` and `repeatOf` compare the trimmed question and starting path against collected assignments only. Zero means no prior match. Older rows lack IDs and returned whole batches. A scout generation measures work, not the lead’s wait. Check the `local_scout` tool durations for wait and collection. A new task can follow a report; a reworded retry can look new. Review intent and evidence reuse separately. |

Request spans contain no prompt, reply, command or tool arguments. The pre-existing scout generation still includes the bounded question and report. Check the [trial switch](#try-a-different-scout-brief-on-one-worker) separately: withdrawing the experiment does not disable normal scout tracing. Verify received data on ordinary work after deployment; do not replay old sessions or send test traces to a live project.

### Optional traces for Langfuse

**Attempt schema 2.** Join by the existing issue session and trace ID, not visible title. The root adds the publisher, worker outcome, owner hold at publication, branch, sandbox, reasoning effort, base, initial head, observed candidate, reviewed head and PR links when known. A clean startup supplies the full Limen release, separate from the short run build. `nodeVersion` is the host runtime, not a model or Pi revision. Issue title reflects publication; `issueDigest` fingerprints title and body at start. The fixed prompt digest includes project text and revision. `requestDigest` identifies the latest observed request or answer boundary, not a person. The trigger describes explicit review or repair, initial start, restart, newest unseen input or continuation. `workspaceReadyAt` is the pre-launch observation, not proof of toolchain readiness.

`session.id` groups attempts by GitHub issue. To match a local Pi session to an attempt, compare the root metadata `piSessionRef` with the first 32 lowercase hex digits of SHA-256 over UTF-8 `limen-pi-session-v1:` followed by the canonical lowercase UUID. Use all 32 digits for joins. `piSessionState` is `known` only when the first complete line is Pi's compact version 3 session header. A later session header or a line too large to check makes that identity `ambiguous`. Missing or invalid headers give `unknown`. Only `known` supplies a reference.

Optional **Pi file activity** on the root counts successful built-in calls, not file contents or changes in Git. `piActivityReadPaths` and `piActivityChangedPaths` count distinct path spellings passed to `read` and to `edit` or `write`. `piActivityRepeatReads` counts successful reads beyond the first per spelling. `piActivityRepeatRanges` counts repeats of the same spelling, offset (default 1) and requested limit (omission stays distinct). A repeat may be necessary. `piActivityFirstChangeMs` measures from the recorded attempt start to the earliest successful edit or write result inside the attempt. It is absent without trustworthy timing. No shell activity is inferred. No additional paths or path hashes are exported.

These counts need one identifiable Pi session, no flagged partial scan and one to 256 matched tool starts, ends and results. Missing counts mean unknown, not zero. Content clipping is independent of these counters. File aliases, different spellings and calls lost before logging cannot be reconciled here.

`scan` distinguishes observed, partial and unknown input. `contentClipped` flags capture limits, not omitted media or every redaction. Generation, tool and price coverage compare emitted spans to observed counts, **not receiver delivery**. A partial scan also makes totals uncertain. `pi-provider-reported` means the Pi cost record explicitly marked the total as coming from the provider, not that it was invoiced. Check delivered counts before trusting any subtotal. The same issue can span releases; never apply its last configuration retroactively.

**Report one product across repositories.** If `octo/web` and `octo/api` are already in `repositories`, this optional `config.json` field groups their traced attempts:

```json
{
	"traceProjects": { "octo/web": "blue-sky", "octo/api": "blue-sky" }
}
```

List each full name at most once, ignoring case. Use non-secret slugs of at most 48 characters: lowercase ASCII letters and digits, with single hyphens between words. Omit the field for no mapping. Upgrade all configuration readers first: older versions reject unknown fields. Restart the watch after changes. The mapping is for reporting only. It does not enable tracing, select the Langfuse destination, register repositories, grant access or change scheduling.

Group by root metadata `project`: the slug at traced start, or the lowercase full repository name for an unmapped repository. `repository` keeps its original spelling. A later publication uses the saved value. Older readers ignore the extra start fact and can drop it on rewrite. For attempts without it, group by lowercase `repository` when known, never by today's mapping.

Export is off by default. To enable it for one `bimen watch`, give **only the watch process** these three environment variables at startup. Use the [Langfuse OpenTelemetry endpoint](https://langfuse.com/integrations/native/opentelemetry) for your project and inject the secret from the host's secret manager. These values are examples, not credentials:

```text
LIMEN_LANGFUSE_TRACES_ENDPOINT=https://traces.example.org/api/public/otel/v1/traces
LIMEN_LANGFUSE_PROJECT_ID=example-project
LIMEN_LANGFUSE_SECRET_KEY=<synthetic-secret>
```

Use the full trace URL, without a login, query or fragment. Use HTTPS. Plain HTTP is accepted only at `127.0.0.1` or `[::1]` for local tests. The watch sends the secret as a Bearer token and the project ID in `langfuse-project-id` (ingestion version 4). Never put these variables in the repository, `commandVariables` or Pi's environment. To disable export, unset all three and restart the watch. An incomplete configuration disables export and prints a warning.

Each completed attempt offers one `limen.attempt` agent span with the issue session, repository, issue number and title, run ID, build SHA, attempt number, machine, role, time, outcome, provider, model and engine profile when known, and secret-scrubbed task prompt and output/handoff summary. A handoff is not a merge. GitHub is the record: the watch does not wait for delivery, retry or backfill. Look for `Langfuse export dropped:` in the watch log.

One host worker handles up to four offers across all repositories. Before handling another attempt, the watch consumes any queued worker replies without waiting. `draining (not submitted)` means an older export still lacks a reply after its deadline. `full` and `not submitted` mean no send. `delivery unknown` means the receiver may have accepted the trace. `closed` means this watch will make no more offers to the worker. A worker failure affects tracing only.

When all counted assistant ends (at most 128) have the configured provider and model, times inside the attempt and complete, consistent usage, expand the agent to see a `limen.response` generation for each, with its turn input messages, assistant output blocks (thinking, text and tool calls), stop reason, error message when failed, disjoint token counts and Pi's validated cost estimate when present. Timed tool calls (up to 256) appear as child `tool` spans named after the tool with their secret-scrubbed arguments, results and error status. For `complain` and the three knowledge tools, the scanner omits arguments and results from tool and message content. It also excludes the initial knowledge message. This cannot hide text a model repeats elsewhere. The native model and usage belong to generation children only. Input, cached input, cache creation and output are separate, non-overlapping counts. A missing or inconsistent response detail omits generation children rather than sending partial timings.

When Pi reports a positive total and four consistent nonnegative parts, the watch sends the estimate in `langfuse.observation.cost_details` on that generation only, with `costSource` set to `pi-estimate`. The keys mirror the disjoint token counts. A cost without corresponding tokens, inconsistent sum, missing part or all-zero placeholder means no estimate. The receiver can use its own pricing when an estimate is absent. Never add native cost to a second price for the same usage or treat a missing price as free. Older observations are not changed.

When the watch has the local Pi output, it adds integer counts to the agent span under `langfuse.trace.metadata.` and captures bounded, secret-scrubbed prompts, assistant messages and tool calls (up to 16,000 characters per text field and 400,000 characters per attempt). Known machine secrets and token patterns are scrubbed to `[removed]` before export, and `LIMEN_LANGFUSE_*` never enters child environments or logs.

| Field | What it counts in this attempt |
|---|---|
| `piModelCalls` | Assistant `message_end` events, including errors. These are Pi responses, not provider requests hidden by a bridge or retry. |
| `piInputTokens`, `piOutputTokens` | Sums of `message.usage.input` and `output` as Pi reports them. |
| `piCacheReadTokens`, `piCacheWriteTokens` | Tokens read from and written to cache, from `cacheRead` and `cacheWrite`. |
| `piTotalTokens` | Sum of Pi's `totalTokens`, not a sum inferred from the other fields. Do not add the cache counts to it. |
| `piToolCalls` | `tool_execution_end` events. A start without an end does not count. |
| `piToolFailures` | Those ends with `isError: true`. Omitted unless each end has a boolean flag. |

Only observed ends count. Streaming updates, repeated messages in turn or agent summaries, malformed lines and lines over 1 MiB do not count. A cut-off run can therefore undercount. With no ends of a kind, its counts are absent. A token field is absent if any counted response lacks it or a value or sum is not a nonnegative safe integer. An explicit zero counts as zero. The watch sends the span without Pi counts if output is missing or unreadable, exceeds 256 MiB or 100,000 lines, or takes more than two seconds to scan.

To check a synthetic run from a development checkout after `npm ci`, run `PATH="$(git --exec-path):$PATH" node --test test/langfuse.test.ts`. The test uses a local fake HTTP receiver, fake GitHub and fake engine. It checks counts, prompts, assistant outputs, tool spans, secret scrubbing and four different trace IDs in the same session for a continuation, death, retry and review. It needs no credentials and does not check live Langfuse.

### Replay an issue timeline locally

From the checkout with Node 24, replay these synthetic observations:

```sh
cat spec/run-events.jsonl spec/issue-timeline.jsonl | node bin/issue-timeline.ts
```

Expect two issue sessions. Issue 42 has one minute each of infrastructure wait and preparation, then an `approve` on the merged head. Issue 63 has 24 observed owner minutes. Of three sampled ended attempts, two are comparable: one visible and one not found. The third is unknown. The visible attempt **died**: visibility measures delivery of telemetry, not success.

For your own sample use `node bin/issue-timeline.ts < sample.jsonl`. This diagnostic only reads standard input and writes a local JSON report. It does not collect data, contact GitHub or Langfuse, export spans or change the watch. Treat both input and output as private. **Do not pipe logs, raw responses, model messages, complaints, tool arguments or credentials.** Supply only independently confirmed metadata. The diagnostic checks shape and consistency, not provenance or completeness. GitHub remains authoritative.

Use compact UTF-8 JSON objects, one per line as produced by `JSON.stringify`, LF separators. At most 1,024 lines, 128 per issue including repeats, 1,024 bytes each. Extra fields, an invalid identity, a conflicting replay or a malformed line reject the whole sample (exit 1, no partial report). Mix any of these rows, in any order:

- [Version 1 run events](../spec/run-events.md#version-1), with the [specified evidence](../spec/run-events.md#what-would-count). This is an offline input format, not a live producer. A claim is not admission. A local exit is not publication. A review, closure or `ready` is not a merge.
- [Local examples](../spec/issue-timeline.jsonl): always include `kind`, GitHub database `repositoryId` and `issue`. Use positive safe integers for IDs and attempt numbers. Add **only** the fields below.

| Local kind | Additional fields | Meaning |
|---|---|---|
| `admitted`, `infra.wait`, `infra.clear`, `preparing`, `prepared` | `at` (positive Unix milliseconds), `interval` (stable positive ID within category) | Explicit admission, observed infrastructure block and its end, or workspace preparation start and verified completion. Use a new ID for each occurrence and the same ID for both ends. |
| `closure` | `role` (`builder` or `reviewer`), issue-wide `attempt`, `readback` (`sampled` or `unknown`) | One GitHub-confirmed ended attempt, not issue closure. Choose `sampled` only if you checked a comparable, settled window for that attempt. For incomplete pages, recent ends, missing readback or uncertain windows use `unknown`. |
| `attempt` | `role`, `attempt`, `traceId` | One actual `limen.attempt` read back privately in the same project and session. Check the source, role and number before including it. Never synthesize this row from an expected ID. The diagnostic verifies the trace identity. |

**Read the report.** `coverage` compares only explicit `closure` rows, once each, per issue and overall. An exact match is `visible` even with incomplete search coverage. Without a match, only a sampled window counts as `notFound`; otherwise the result is `unknown`. `comparable` is visible plus not found. No closures means no denominator. Unmatched observations count separately as `attemptsWithoutClosure`. `issueGroups` counts only groups with closures; any unknown makes that group indeterminate. This is not lifetime coverage or a diagnosis of a missing trace.

`timeline` sorts confirmed milestones by observation time within `github:<repositoryId>:<issue>`. Milestone trace IDs are deterministic local identifiers, **not** evidence of exported attempts. Ties do not establish order. `observed` reports the union of paired intervals in each category, not total time since assignment. Multiple observations of the same question use the earliest wait. A wait after clear, missing or reversed pair, or no evidence yields `null`, not zero. For `latestMergedHeadVerdict`, consider only reviews on the one merged PR and exact head through merge time. A merge-time tie, multiple landings or an ambiguous last review give `null`. The last review must be unique by time and have the highest review attempt number among the candidates. Missing whole intervals and clock skew can go undetected. These data cannot establish cost, repeated investigation, friction recurrence, convergence or intervention-free completion rates.

`observed.changeRequestRevisions` counts change requests even when no intervening builder is visible. It excludes reviews with a recorded publication failure on the same attempt. If no reviews remain, the result is `null`. Approvals alone give three zeros. `changeRequests` counts requests, `distinctRevisions` counts the pairs of PR and full reviewed SHA they cover, and `repeatedRevisions` counts pairs with more than one request. Three requests on one revision give 3, 1 and 1.

`observed.correctionCycles` counts observed change requests and how many have a matching correction and subsequent verdict. Require three consecutive attempts on the same PR, in strictly increasing time order: a request, a `ready` or `ready-fast` publication, then a review of that published head. Approval and another request both count. A failed publication cannot be part of a match. `elapsedMs` sums the matched verdict-to-verdict intervals, not model or CPU time. No matches give `null`. The example above has one match of eight minutes on issue 42.

`observed.approvalToMergeMs` measures elapsed milliseconds from approval to merge, not time in review or time waiting for the owner. Issue 42 landed one minute after its eight-minute correction cycle. For a single landing, consider all reviews of that PR through merge time, regardless of head. The unique latest review must have the highest review attempt number, strictly precede the merge and approve the exact head that landed. A failure on that attempt or a missing or ambiguous match gives `null`. The diagnostic never falls back to an earlier approval.

`observed.reviewProgress` is `null` without a review. For issue 42 the reviewer approved a changed revision and that exact revision landed. Read these fields separately:

- Of the matched cycles, `changedHeads` counts those where the two reviewed commits differ and `repeatedRequests` counts those ending in another request. A cycle can count in both. Both are `null` without matches.
- `tail` describes where the observed sequence ends, not whether the PR is open. `approved-first-pass` requires a builder outcome for every earlier attempt starting at 1, with a matching PR and commit published immediately before the approval. A matched cycle ending in approval gives `approved-after-change` or `approved-on-same-revision`. `changes-requested` and `republished` mean the sample ends at a request or its next ready publication on that PR. Tied or reversed outcomes, a review followed by a publication failure on that attempt, a newer attempt without an outcome or an unproven approval path give `unknown`. A closure or trace cannot fill in a verdict.
- `lastReviewLanding` compares the last observed review with a single later merge on that PR: `same-revision` or `different-revision`. An ambiguous last review, a merge-time tie or no unique matching landing gives `null`. A difference says nothing about which edits survived. `latestMergedHeadVerdict` instead looks back for a review of the commit that actually landed, which may be an earlier review.

## Rule of a repository

`.github/limen.json` on the selected base (the default branch unless [a development branch](#a-separate-development-branch) is configured) sets who reviews and who merges.

```json
{ "review": "always", "merge": "approved", "method": "squash", "context": ["spec/vision.md"] }
```

| Field | Values |
|---|---|
| `review` | `label`: a review only with the label `review`. `always`: each pull request. `never`: no review. |
| `merge` | `owner`: code never merges. `approved`: code requires an approval that counts for the head unless a [shortcut](#labels-and-stops) applies. `ready`: as `approved`, and code also merges a pull request that needs no review when its run ends ready. |
| `method` | `squash`, `merge` or `rebase`. |
| `context` | Files that each run gets in its fixed prompt, beside the `AGENTS.md` at the root. At most 128 KB together with that `AGENTS.md`. |
| `maintainer` | The place where a maintainer [keeps the guides true](#keep-the-guides-true). With no such field no upkeep starts by itself, and builders may change each guide. |
| `knowledge` | Optional [pinned libraries](knowledge.md) for each role. Each also needs an exact grant on the machine. Knowledge is evidence, not a second fixed prompt. |
| `extensions` | Optional list of [Pi extension names](#named-pi-extensions) to request. Only the machine can grant them. |

With no file, the defaults are `review: label`, `merge: approved` and `method: squash`. `bimen repo add` offers `review: always` and `merge: owner` for a new file. A file that is wrong makes the rule `merge: owner`. The watch can reuse a rule for up to 4 minutes on the same base. It reads the file again before each automatic merge. When it reads other values, it prints one line with the new rule.

An approval must come from the reviewer App or a person with write access who did not write the pull request. A later request for changes from either cancels it.

Code never merges a pull request that changes `.github/limen.json`, `.github/limen-wake.mjs`, the `AGENTS.md` at the root, a file of `context` or anything under `.agents/skills/`. Such a pull request waits for a person. When only these files hold the merge and GitHub reports the pull request clean, code sets `needs-owner` and asks you one time to merge it by hand. The comment names the files. Before that question, builder runs fix conflicts and failed checks. After it, `needs-owner` stops each run, as after each question: when the pull request gets a conflict later, comment on the issue or remove the label, and a builder run fixes it. A new head with the same files gets no second comment. This rule has tests only. It has not run on GitHub yet.

A new head needs a new review when the rule calls for one, with one exception. Limen can keep an earlier approval if Git proves that only clean merges of the default branch followed it and the patch stayed identical. It checks every merge, not just the final diff. A conflict resolution, an extra commit or missing proof gets the ordinary review decision. Limen never posts a replacement approval. GitHub’s own review requirements still apply.

One gate decides the next step of each open pull request of a run, under each rule and with or without an approval. It reads the merge state that GitHub reports and each check of the head commit: each check run and each status, also one that the branch does not require. Skipped and neutral checks do not block an ordinary merge, but neither counts as a success for skipping review. While GitHub computes the state, or a check runs, the gate waits. In a repository with a file in `.github/workflows` it also waits 60 seconds after it first read a new head, so that the checks of that head can appear. A head with no check after that time goes on. Limen does not read the rules of the branch.

Every automatic merge goes through `refs/limen/landing`. One watch at a time combines ready pull requests across places, in pull request number order, on the default branch. Draft pull requests stay out of the batch. This needs Git 2.38 or newer for `git merge-tree --write-tree`, even for one pull request. The retired `landing` field makes the rule invalid. Update all watches before removing it so an old watch cannot merge directly.

**A local check is optional and machine-specific.** If the project needs `mergeCheck`, configure it on every watch of this repository. A watch without it still verifies the trees but runs no extra command. The command gets the machine's read-only paths, Mach services and sockets on macOS, non-secret command variables and `.shared` caches, not the machine's writable folders or the token used to clone. Grant only resources safe for code from the pull requests.

Only a conflict or a failed command can trigger an investigation. Each set of PR heads gets at most one temporary session on the landing machine's default engine, with up to 15 model turns, 30 tool calls and five minutes. A clean batch starts none. The model sees the builder's standards and project guides from the verified base, any granted initial knowledge, the issues, owner input, prior work, PR descriptions, reviews, checks and diffs. For nested issues, it also sees the goals of same-repository parents and summaries of siblings and children when available. These links explain the goal; they don't change who may merge or what must wait. Missing or shortened information is marked. If the required guides or knowledge are unavailable or the combined input exceeds 192 KiB, Limen makes no call and does not pass the batch.

The integrator can read and search the disposable checkout, look up approved knowledge, and ask for recent writer comments on the candidate issues and verified relatives. It can use Bash for read-only exploration, including `git show`, `git log` and `git diff`, when the operating system can enforce the restrictions. Commands get five seconds, no network, no normal worker folder grants and no permission to edit files. Without the sandbox there is no shell fallback. The checkout contains the heads that combined cleanly; inspect a conflicting head by its commit. The provider's own tools must stay off even on the final turn without tools. For the Claude bridge this requires version 5.5.0 or later.

The integrator can abstain. It can select a combination of Markdown additions on the run branch for fresh checks, or leave one pull request for repair with a diagnosis on its issue. Limen rebuilds the remaining set and runs the configured check on it before landing.

A passing result can be remembered while a PR waits. Before each merge, the watch rechecks the clean head, checks and statuses, branch tips, reviews, issue and comments. GitHub's preview can lag behind the default branch. A preview must name the current head. On the expected base its tree must also match the local result. With an older base or no preview, the watch relies on the local merge tree and the live Git branch tip. A pending, failed or unreadable check stops the merge request. A multi-commit rebase waits for a person. The request pins the head, not the base. The reads and writes are not atomic: some pull requests can land before a later one stops the batch.

After three failed landing attempts, watches on the same build wait for a different batch, base or build. A new build can retry the checks, not repeat the investigation for the same heads.

When the branch is only `behind`, Limen asks GitHub to update it at the exact head it checked. This spends no run. If the head stays put, the watch retries with the same backoff as a refused merge. The new head gets its own checks.

A conflict with the base, a failed check that a code change can fix, or a request for changes can start a builder repair without a comment. The repair receives the merge state and the failed checks' names, conclusions, links, and available annotations, or the review text.

If every failing job never started, was cancelled, or timed out, Limen asks the owner to rerun the checks. Limen never reruns a job itself. If a repair leaves the same head and no new comment or review arrived, Limen asks instead of retrying the same blocker. If the check still fails, removing `needs-owner` alone can put it back. A new head gets fresh checks and review. A request can pay for at most eight runs by default.

## Keep the guides true

A fresh run believes its guides. When a finished run finds that a guide is wrong or silent, it can publish that lesson. A maintainer turns such lessons into better guides, on an issue of its own.

Turn it on for one project:

1. Update each machine that serves the repository. An older Limen reads a rule file with a new field as wrong: it merges nothing there and starts no run.
2. Add the field to `.github/limen.json`, with the name of a place that one of your machines serves, and merge that change: `"maintainer": "mac"`.
3. Run `limen doctor --repo <owner/name>` on that machine. The line `Rule file` says if it serves the place.

About 15 minutes later the watch reads what the runs of the last 30 days learned. If a guide may need a change, it opens one issue with the reports and the current guides, and a maintainer starts. After that it looks again every 6 hours. While any issue with the label `knowledge-maintenance` is open in the repository, the watch opens no more. After it closes, the next look can open an issue for the next topic. The main guides come first: the root `AGENTS.md`, the files of `context` and any project skills named in reports. An issue holds at most 12 reports and says how many are left.

- **You merge.** Code never merges what a maintainer wrote, also with the label `fast` or an approval. When its pull request is clean, Limen asks you once, but not under `merge: owner`. No person asked for an upkeep issue, so that question mentions nobody: look for `needs-owner`.
- **Often nothing changes.** Someone may have corrected the guide already. The maintainer then says so and Limen closes the issue. To disagree, reopen it and comment.
- **It waits its turn.** On one machine a maintainer starts after other waiting work, and only one works at a time. With `mostRunsAtOneTime: 1`, new work waits until a maintainer that already runs is done.
- **It can have its own model.** Name an [engine profile](#choose-an-engine-for-one-issue) `maintainer` on the machine that serves the place. Each upkeep issue that it opens then gets `engine:maintainer`. With no such profile it uses the default engine.
- **You can ask for it yourself**, also with the setting off: give an issue the labels `run:<place>` and `role:maintainer`.
- **Builders then leave the main guides and project skills alone** and say in their summary what those should say. One exception: when a builder's own change makes a main guide wrong, for example it renames a page that `AGENTS.md` links, it corrects that place in the same pull request. Limen asks it once to put everything else back. With no `maintainer` in the rule file, builders change the main guides as before. Either way, only you merge such a change.
- **To stop**, remove the field. Close the upkeep issues that are still open, or add `stop`. Do both before you go back to an older Limen: on such an issue it asks you about a role that it does not know.

The setting has no effect in a repository with `taskOwnerIds` or `targetBranches`. The machine keeps one more clone of the project beside its local copy, in `<runsFolder>/.repositories`. How it works: the maintainer.

## Wake a bot

In a private repository, each person's agent can hear about the work that waits for that person. It solves it, or asks its person. A GitHub workflow sends one HTTPS request for each wake. Your machines hold no address, and you need no GitHub App beyond the builder and the reviewer.

**Who hears:** the owner of the issue, which is each person assigned to it, else the person who opened it. A pull request of Limen has the owner of its issue. If you open an issue and only others are assigned to it, you still hear about a question and the merge, and they answer. A person who is mentioned hears too. Nobody hears about their own words.

| What happened | Who hears |
|---|---|
| Limen has a question | Owner, and the person who opened the issue |
| A pull request is approved and a person must merge it (`merge: owner`) | Owner |
| A pull request of Limen is merged | Owner, and the person who opened the issue |
| Somebody comments or reviews | Owner |
| Somebody mentions you, assigns you or asks for your review | You |
| A question or an approved pull request still waits after about 4 hours, then once a day | Owner |

Limen handles its own progress, a request for changes by its reviewer and a failed check, so these wake nobody.

1. Copy [`limen-wake.mjs`](../templates/repository/limen-wake.mjs) to `.github/` and [`limen-wake.yml`](../templates/repository/limen-wake.yml) to `.github/workflows/` on the default branch. Use your own login: the Limen Apps cannot write workflows.
2. In the repository settings, create the environment `limen-wake` and limit it to the default branch. For a private repository this needs GitHub Pro, Team or Enterprise. Do not use repository secrets instead: a workflow on any branch can read them.
3. For each person, find the numeric GitHub id. It stays the same when they rename the account:

   ```sh
   gh api users/THEIR_LOGIN --jq .id
   ```

4. [Give each agent its prompt and test the receiver](wake.md) before storing secrets. Then add two secrets to the environment, with that id at the end. `gh` asks for each value and does not show it. The address starts with `https://`, and the other value is `Bearer ` and the token.

   ```sh
   gh secret set LIMEN_WAKE_URL_4711 --env limen-wake -R OWNER/REPO
   gh secret set LIMEN_WAKE_AUTH_4711 --env limen-wake -R OWNER/REPO
   ```

5. Optional: `LIMEN_WAKE_URL` and `LIMEN_WAKE_AUTH`, with no id, are a default bot. It receives the wakes of each person with no bot, with that person as the recipient, and of an issue that an App opened and nobody is assigned to, with no recipient.

To update a repository that has these files, first give each agent the current [prompt](wake.md), then copy both files again.

The request holds the title, one line of the text, the names of the people and a link. Anyone who runs the bot can read them.

### Add a teammate

These steps are the same for each project. For the next repository of the same person, only the invitation, the address and the token are done already.

| | Who | Step | Done when |
|---|---|---|---|
| 1 | Admin | Invite the person to the GitHub organization, or to the repository if there is no organization. If the team's prompts list logins, everybody adds the new one | The person accepted |
| 2 | Admin | Give access to the repository: write to start work, read to follow it | The person can open it |
| 3 | Person | Give the agent [its prompt](wake.md#paste-once-per-person), with this repository in the list | It lists what waits for the person there, with links, and changes nothing |
| 4 | Person | Give the agent an HTTPS address with a token. If the receiver filters events, let this repository in | The agent names the repositories that may wake it |
| 5 | Admin | Check that the environment `limen-wake` is limited to the default branch, then store the two secrets of the person [there](#wake-a-bot). The person types both values, or shares them in a password manager, never in a chat | |
| 6 | A teammate | Ask the person something there that only they can decide: `@ann which price?` | **The person says that the agent told them.** A green workflow is not enough |

A repository with no wake yet needs [its files and its environment](#wake-a-bot) first, one time. A public repository sends no wakes: stop after step 3 there, and the agent answers nobody outside the team.

When a person leaves, delete both secrets and the access in each repository, and assign the open issues to somebody.

### Work with friends

- **Give each person access to the repository.** In a private repository without `taskOwnerIds`, anyone with write access can start runs on your machines and spend your model account.
- **Each agent uses the GitHub login of its person.** That is how Limen and the wake know whose work it is. A comment of a GitHub App starts nothing in Limen.
- **Assign an issue that you open for somebody else.** Without it, the work is yours.
- **To ask a person, start the comment with their name:** `@ann which price?`. Limen leaves such a comment alone. A comment that starts in another way can start a run or answer a question of Limen. A comment on a pull request starts no run.
- **Decide whom an agent may answer.** The prompt lets it write only to your team and to Limen. When a wake is about text from anybody else, the agent only tells its person. A public repository sends no wakes at all.
- **Tell each agent what it may do alone**, above all whether it may merge. A wake gives no permission.
- **Tell each agent to comment only to give or to need an answer.** After 12 comments of people in one hour on one issue, its comments wake nobody.
- **Keep only secrets of bots in this environment.** A job that sends can read all of them.
- **Read a change to `.github/limen-wake.mjs` with care.** The script runs with those secrets, so Limen never merges a change to it by itself.
- **A default bot ignores a wake whose `from` is its own login.** A person with their own bot never gets one.
- **To check a wake**, open the workflow run `limen-wake`. Each job is named for its event and its person, and shows the HTTP status. An accepted request does not prove that the agent acted.
- **For the first real test,** let Limen do a small task that somebody needs, and leave its approved pull request open. The agent should ask its person about the merge.
- **What it costs:** two short jobs of GitHub Actions for each event with one receiver, and one each 4 hours for reminders.

Update each machine that serves the repository first: an older Limen reads a comment to a person as one to itself.

## An issue that needs another one first

Add GitHub's "blocked by" relationship, not just a mention or parent link. Waiting consumes no slot or attempt. See [queue order](how-it-works.md#queue-order) for standalone work and [one draft for a specification](how-it-works.md#one-draft-for-a-specification) for dependencies within a shared draft. An `@limen` comment does not bypass a native dependency. For a standalone issue, a builder can also report a same-repository prerequisite in its `blocked` handoff. Check the watch log if an assigned issue does not start.

## Labels and stops

### Engine and effort on sub-issues

A builder reads each missing `engine:` or `effort:` label from the native GitHub sub-issue's direct parent in the same repository. It never follows another parent. For example, if the parent has `engine:deep` and `effort:high`, a child with `effort:low` uses `deep` at low effort. A child with only `engine:quick` uses `quick` at high effort.

If neither issue names an engine, the builder uses `engine`. Without an effort label, the selected engine's `thinking` applies. The built-in default is `medium`. An unknown engine, unsupported effort or conflict in a field the child needs prevents a claim. Check the parent as well as the child when a sub-issue stays unclaimed. An explicit child value overrides even conflicting parent labels for that field.

For separate pull requests, put `run:mac` on each child. For one shared draft, put `run:mac` on the parent. A dependent can start once its predecessor is in the draft and checks pass. The combined review waits for all open tickets and includes their owner decisions. A builder that verifies an already complete ticket reports `ready` with evidence, without an empty commit. Use `blocked` or `nothing-to-do` when the owner must decide.

The builder can resolve conflicts between its ticket and the shared draft in its checkout. Both histories must survive before it can push. After three consecutive matching failures for the same request and role, the watch asks the owner before retrying.

In pinned repositories the pinned owner must establish the link and apply inherited labels. The watch checks the selection again before starting. `doctor --admission` checks only the labels you supply, not GitHub relationships.

### Issue labels

| Label | Meaning |
|---|---|
| `run:<place>` | Starts a run on a machine that serves the place. One at most for each issue. |
| `engine:<name>` | Selects one [engine profile](#choose-an-engine-for-one-issue). Builders can inherit it from the direct parent. Otherwise the machine uses its default engine. |
| `effort:low`, `effort:medium`, `effort:high` | Overrides thinking for the builder or shared draft review. Use at most one. These labels also work without named profiles. |
| `review` | Asks for a review, when the rule is `review: label`. |
| `fast` | Only a person with write access adds it to an issue. Use it for a small, safe change. It skips review even under `review: always`. A builder can ask for the same shortcut with `ready-fast`, unless the issue or pull request has the `review` label. Neither shortcut overrides `merge: owner`, the protection of the rule file, `AGENTS.md`, files of `context` and project skills, or that only you merge the work of a maintainer. |
| `needs-owner` | No run starts and nothing merges until you answer on the issue or remove the label. Code never removes the label for another reason. |
| `stop` | You stop the issue: its run ends, and nothing starts or merges for it until you remove the label. The issue stays open. |

Both shortcuts require a successful check run or commit status on the current head, with no pending or failed checks. Limen checks again just before merging. If no checks ran or all were skipped or neutral, `ready-fast` follows the normal review rule and `fast` asks the owner once.

`bimen repo add` creates these six kinds of label in a repository, and so does `bimen watch` when it starts to serve the repository. Code also reads the label `role:<role>` on an issue. With none, a run on an issue is a builder. No command creates it. The first upkeep issue creates `role:maintainer`.

Limen sets `needs-owner` when:

- a run ends blocked and names no prerequisite, or a builder finds nothing to do;
- the request needs another run but has used its budget: 8 runs by default across all machines. Every run except `stopped` counts, including `continue` and a death before the first tool call. Your answer gives a fresh budget, an answer of the duty agent does not. While runs remain, a death delays the next attempt by 1, 3 and then 10 minutes, or not at all after another machine took over an expired lease;
- the issue has more than one `engine:` label;
- the reviewer asked for changes more times than `mostReviewRounds`;
- the pull request still conflicts with the base or has failed checks after a repair made no new commit or after the request used its run budget;
- every failing check never started, was cancelled or timed out;
- the pull request is ready, and it changes a file that code never merges or a maintainer wrote it: you merge it by hand;
- the publication failed, for example because the push was refused;
- a [prerequisite](#an-issue-that-needs-another-one-first) of the issue cannot be met as it stands;
- the project text of the repository cannot be built.

The comment next to the label gives the reason. It mentions the person who asked. Your next comment on the issue is the answer, unless it starts with a mention of somebody: code removes the label and starts a run with your answer. You can also remove the label by hand. A label that you remove by hand gives no new budget of runs: a comment does. Only a comment of a person with write access counts. An agent that writes with your login counts as you, except that a comment signed by the duty agent gives no new budget.

## Safety model

- **The sandbox.** Each shell command and each file tool of a run works in a sandbox: `sandbox-exec` on macOS, `bwrap` on Linux. The sandbox holds the checkout, and a home and temp folder of the run. The network is open.
- **No token in a run.** The sandbox holds no token that can write to GitHub. Code on the host pushes the branch, opens the pull request and writes each comment.
- **Two Apps.** The builder App writes: it pushes, opens pull requests, comments, sets labels and merges. The reviewer App submits reviews. Neither App has `workflows`, `administration`, `secrets` or `actions`. A test fails if a manifest asks for one of these.
- **The rule is out of reach of a proposed change.** Code reads the rule and project text from the selected base and leaves changes to those files for manual merge. Protect the base branch independently.
- **GitHub holds the state.** The Git reference `refs/limen/lock/<issue>` records a claim. An issue comment records the end of a run. A dead run starts again from the issue and the branch. Local `record/over` records the end of the run, not successful publication. It also starts the one-day [expiry](#what-can-actually-expire).

## Troubleshooting

- **The record exists but `work/` is gone.** The watch [removes `work/`](#what-can-actually-expire) after a matching publication. Check the issue, branch and PR for the result. A local path in a handoff is not a lasting copy of an artifact.
- **A workspace stayed after publication.** The watch keeps it when the checkout has local changes or the result on GitHub does not match. Check the watch log and the checkout. The whole run [expires](#what-can-actually-expire) one day after it ends. Do not clear locks or remove an unfamiliar folder to make the inventory pass.
- **You changed `config.json`, and the watch ignores it.** [Check what the watch accepted](#check-what-a-watch-accepted). One edit can add a repository while leaving a new limit waiting for a restart.
- **A push is refused for a missing permission.** The watch keeps each App token until it has less than 15 minutes left. A token lives one hour, so one token can serve for about 45 minutes. A permission that you add to an App on GitHub is not in a token that the watch already holds. Restart the watch to get a new token. Also note that the Apps have no `workflows` permission by design, so a push that changes a file in `.github/workflows/` is refused.
- **The watch says that this machine starts no run.** Two local runs in a row failed before their first tool call. This machine pauses new starts for 5 minutes, then 15, then 30 if failures continue. It resumes automatically. Restarting the watch clears the pause, not the request count. Check the `run-died` comment for the engine error. `bimen doctor --engine` checks the default engine and each named profile. If the request reached its limit, answer on the issue once the problem is fixed.
- **An issue has its `run:` label and no run starts.** Check the watch log for [prerequisite holds](#an-issue-that-needs-another-one-first) and confirm that the watch serves the place and any selected engine.
- **An issue waits with `needs-owner`.** Read the comment next to the label. Answer on the issue only if you want a new run.
- **The push succeeded but publication stopped.** Limen checks GitHub after a failed create and can retry the create once, without another build. Leave `needs-owner` set. Check the pull request against the writer, repository, branch, commit and base in the comment. Check closed pull requests too. If one closed during publication, decide whether to reopen it. Only if none exists, open one by hand from the verified commit. Never overwrite a moved branch. Complete the required checks and review, merge and close the issue by hand. If the watch reports a lost lock, check the current run first: only its holder may finish publication.
- **The watch ends at once.** Exit code 3 means that no builder App is stored. Exit code 4 means that the configuration is wrong. Exit code 5 means that the lock of the runs folder failed. It can also end with code 0 when another watch runs on the same runs folder.
- **A merge never happens.** Check the rule of the repository, the approval on the head, and the checks. Code never merges a change to the rule file or the project text: it asks you one time to merge it by hand. An older Limen can read a new field of `.github/limen.json` as wrong. Update each machine first, then merge such a change.
- **The service keeps restarting the watch.** Read `~/.local/share/limen/watch.log`. On Linux, `journalctl --user -u limen-watch.service` shows only the starts and the exit codes.

## More docs

| Doc | What it holds |
|---|---|
| `.github/limen.md` | How to write an issue for Limen, and how to talk to a run. |
| `spec/vision.md` | The principles and the budgets. |
| `spec/apps.md` | The two GitHub Apps: setup and permissions. |
| `AGENTS.md` | Rules for agents that change this repository. |
