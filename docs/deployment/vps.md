# A Linux VPS

A small dedicated Linux host makes sense when you want work to continue with your laptop closed. Check the [worker host evidence and acceptance checklist](../setup/platforms.md) before choosing an image. Try the [first task](../getting-started.md) before turning the watch into a service.

1. Use a dedicated, unprivileged user with a persistent home and room for separate checkouts and build output. Don't colocate deployment credentials, a Docker socket or unrelated services under that account. The watch polls GitHub; it doesn't need a public web port.
2. Install Node 24+, Git, [GitHub CLI](https://cli.github.com/), Pi and bubblewrap. As the worker, check that `gh api --help` lists both `--paginate` and `--slurp`. `bimen repo add` and `bimen doctor` use them together to read all pages of labels. If either is missing, update `gh` before continuing.
3. On Debian or Ubuntu the package is `bubblewrap`. Run the [doctor probe](../../machine/check-sandbox.ts) as the worker, without `sudo`:

   ```sh
   /usr/bin/bwrap --unshare-user --unshare-pid --ro-bind / / --proc /proc /usr/bin/true
   ```

   Expect exit zero. This tests namespace creation and the `/proc` mount, not the [full sandbox](../../extension/sandbox-bwrap.ts). If it fails, [diagnose the failure](#where-did-the-probe-fail) before continuing.
4. [Install Bimen](../getting-started.md#2-install-this-version) from a trusted checkout. Set up Pi authentication for the worker. Use a Pi version that accepts `--no-context-files` and `--append-system-prompt`. [A run](../../host/engine.ts) uses both, but the [engine probe](../../machine/check-engine.ts) does not. Don't depend on an SSH agent or a laptop keychain after logout.
5. Create a private test repository with an initial commit and Issues enabled. Substitute your login, repository and SSH destination below. For a fresh pair of Apps, run `bimen apps create --owner octo --port 8765` on the VPS. For organization ownership include `--organization example-org`. On the computer with the browser, forward that same loopback port:

   ```sh
   ssh -N -L 127.0.0.1:8765:127.0.0.1:8765 worker@example.org
   ```

   Open the printed links in that browser. Close the tunnel after both callbacks. [Install both Apps](../github-apps.md) on just the test repository. For an existing pair, provision `apps.json` and the keys through a trusted channel instead of creating duplicates.
6. On your laptop, prepare and merge a setup PR with `{"review":"always","merge":"owner"}` in `.github/limen.json`. Verify the rule on the default branch. Once both Apps are installed, preview the plan on the VPS. With `--no-prepare`, no personal `gh` login is needed there.

   ```sh
   bimen repo add octo/hello-limen --no-prepare
   ```

   If the plan asks for confirmation, read it and repeat with `--yes`. Use the [configuration example](../getting-started.md#4-choose-one-slot-and-check-the-engine) with a unique place like `vps` and one slot. Preview the plan again after changing `places` and apply it if `run:vps` is missing.
7. Run `bimen doctor --repo octo/hello-limen --engine --json`. A model call may cost money. Check the [acceptance checklist](../setup/platforms.md#common-acceptance-checklist), including the rule, both App identities, and labels for `run:vps`. Start `bimen watch` in the foreground. Give the [test issue](../getting-started.md#5-run-in-the-foreground) the `review` label, then `run:vps`. Leave `fast` off. Verify the review is on the PR head and the PR waits for you to merge it.

Stop the idle foreground watch before enabling the [systemd user service in step 5](../../README.md#install-and-setup). Check `systemctl --user status limen-watch.service` and `~/.local/share/limen/watch.log`. Verify the service has the intended `PATH` and the user manager survives logout. Send a fresh test task while logged out. A running service isn't proof of a successful GitHub poll or model call.

## Where did the probe fail?

**In the worker's shell:** check that `/usr/bin/bwrap` exists. If it cannot create a user namespace on Ubuntu 24.04, ask the administrator to look for an AppArmor denial for that executable in the kernel log. If confirmed, ask for a policy exception scoped to `/usr/bin/bwrap`, not to every program on the host. Keep the system-wide restriction enabled. A failed probe alone doesn't identify AppArmor as the cause.

**Only under systemd:** compare `systemctl --user cat limen-watch.service` with the [supplied unit](../../templates/service/limen-watch.service). Repeat the probe as the same user in a test unit with the same restrictions. If bubblewrap reports `Operation not permitted` mounting `/proc`, check whether the unit or a drop-in masks or locks mounts under `/proc`. Review `ProtectKernelTunables` and `ProtectKernelLogs` with the administrator. The supplied unit sets neither. Don't turn off hardening on the strength of that error alone.

If the worker can't run the sandbox under the host's policy, choose another host. Don't run without isolation.
