# Node installer

`install.sh` installs and hardens a [Remnawave](https://github.com/remnawave) node on Debian or Ubuntu. It is the [artifact](../README.md) that Swellwright ships to a server, and it is a plain POSIX `sh` script you can also read and run yourself. The decisions behind it are in [ADR 0036](../../docs/adr/0036-node-installer-artifact.md).

```
Internet -> HAProxy (SNI routing, public IP:443)
              |- the node's domain ----> remnanode container (Xray on 127.0.0.1:443)
              |                             \-> nginx "SelfSNI" site (unix socket, PROXY protocol)
              \- any other SNI, or none -> nginx default site (404) on 127.0.0.1:8444
```

A foreign or missing SNI is answered with an ordinary 404, not a dropped connection. Docker publishes ports around UFW, so guarded startup applies and verifies the IPv4 `DOCKER-USER` rules before publishing the node API port. Certificates are delivered to `/opt/certs` by whatever you use (a restricted `rrsync` key is prepared for it); until the real one arrives a temporary self-signed one keeps nginx up.

## Requirements

- Debian 12, Ubuntu 22.04 or 24.04, `root`, an IPv4 address on the server, internet access to the package repositories, `download.docker.com` and `nginx.org` (and the HAProxy PPA on Ubuntu). The steps are derived from an installer that has run on Ubuntu servers in production; this script itself is verified by tests with stubbed commands (every step) and, since 1.0.1, by every step (twice each, and `full` on the finished node) on a reset Ubuntu 24.04 server; the rules of the `ssh` step (1.0.2) were also checked against the real sshd there. The changes of 1.1.0 (the keyring of only the pinned keys, the switch of the node API port rules in one transaction, the named administrator and the automatic rollback of the `ssh` step) are covered by the stubbed tests only and have not run on a real server yet. The changes of 1.2.0 (reruns that leave unchanged services and the node running, the installer state directory, the node replacement with its way back and the readiness of the node API port, the repair of an interrupted dpkg run or installation of Docker itself, reloads that are checked) answer what reruns and interruptions did on a real Ubuntu 24.04 server; a draft before its last review passed there (clean install, reboot, upgrade, a rerun without changes, an unreachable registry, `kill -9` with a rerun and with a reboot, interrupted dpkg and Docker installations, a crashing image with rollback). The fixes of that last review (staging on a separate `/opt` or `/var`, a Docker start after a repair that a killed run did not make, an unknown Docker data root, the helper of 1.0.x, the receiver's home) are covered by the stubbed tests only. The uninstall of 1.3.0 (the record of the server before the installation, `uninstall --plan` and `uninstall --apply`, and the refusals that keep it possible) is covered by the stubbed tests only and has not run on a real server yet. Debian is supported by the code and covered by stubs only.
- A domain name for the node whose A record points at the server, and the node's `SECRET_KEY` from the panel.
- The address of the panel, as the node sees it (`PANEL_ALLOW_IP`).

## Run it by hand

Check the file against the manifest first (the same check Swellwright makes before and after uploading it):

```sh
grep '"sha256"' manifest.json
sha256sum install.sh
```

Then, as root:

```sh
sh install.sh help                 # actions, options, parameters
sh install.sh preflight            # read-only checks of the server
sh install.sh                      # the menu (needs a terminal)
sh install.sh full                 # all steps in order; asks for what is missing
```

Without a terminal give everything as parameters, in the environment or in a file (`NAME=value` lines, mode 600, owned by the user running the installer; it is read, never executed):

```sh
cat >/root/node.env <<'EOF'
NODE_DOMAIN=node1.example.com
NODE_IP=192.0.2.10
PANEL_ALLOW_IP=192.0.2.20
SECRET_KEY=...the key from the panel...
CERTSYNC_PUBKEY=ssh-ed25519 AAAA... sender@example
EOF
chmod 600 /root/node.env
sh install.sh --non-interactive --env-file /root/node.env full
sh install.sh --non-interactive --env-file /root/node.env verify
```

Priority of a parameter: the environment, then the env file, then the configuration the installer saved (`/etc/swellwright-node-installer.conf`, never a secret), then the default. Every value is validated, whether it was typed or given, before the first step runs. The steps are idempotent: after a failure fix the cause and run the step (or `full`) again. A rerun that changes nothing restarts nothing (see [Reruns, interruptions and reboots](#reruns-interruptions-and-reboots)).

`ssh` is not part of `full`: it needs an administrator and keys. Run the account phase (`SSH_PHASE=user`), then run `SSH_PHASE=root` from a terminal with `NEW_USER` and `NEW_USER_PUBKEY`. The installer asks you to confirm a fresh login and root access before and after the change; it cannot verify those connections itself. A non-interactive invocation cannot close either login method.

### Secrets from files

A secret parameter (`SECRET_KEY`, `NEW_USER_PASSWORD`; the manifest marks them `secret: true`) can be given as a file instead of a value: `SECRET_KEY_FILE=/path`, `NEW_USER_PASSWORD_FILE=/path`, in the environment or in the env file, or as the option `--secret-file NAME=PATH`. A program that drives the installer should use this, so that no secret is ever an environment variable or an argument. The file must be a regular file (a symbolic link is refused), owned by root or by the user running the installer, with mode 600 or 400, hold one line (one final line break is removed) and be at most 16 KiB. The value is validated like a typed one. Giving the value as well as the file is refused as ambiguous, whichever of the two is in the environment and which in the env file. The value is never printed; the journal says only `SECRET_KEY is read from SECRET_KEY_FILE (path)`. `preflight` and `verify` do not read the files.

```sh
install -m 600 /dev/null /root/node-secret
printf '%s' "$KEY_FROM_THE_PANEL" >/root/node-secret
SECRET_KEY_FILE=/root/node-secret sh install.sh --non-interactive --env-file /root/node.env node
sh install.sh --non-interactive --env-file /root/node.env --secret-file SECRET_KEY=/root/node-secret node
```

## Steps

<!-- manifest:steps:begin -->
| Step | What it does | Changes the server | In `full` | Parameters |
| --- | --- | --- | --- | --- |
| `preflight` | Preflight checks | no (read-only) | no | - |
| `base` | Base packages and system upgrade | yes | yes | BASE_UPGRADE |
| `system` | System tuning: BBR, journald, NTP | yes | yes | - |
| `hostname` | Host name and /etc/hosts | yes | yes | **NODE_DOMAIN**, **NODE_IP** |
| `firewall` | Firewall (UFW) | yes | yes | SSH_PORT, NODE_PORT, **PANEL_ALLOW_IP** |
| `fail2ban` | fail2ban for SSH | yes | yes | SSH_PORT, PANEL_ALLOW_IP, FAIL2BAN_IGNORE_EXTRA |
| `docker` | Docker | yes | yes | DOCKER_SOURCE |
| `apiacl` | Node API port open to the panel only (DOCKER-USER and UFW) | yes | yes | NODE_PORT, **PANEL_ALLOW_IP** |
| `certsync` | Certificate receiver (restricted rsync key) | yes | yes | **CERTSYNC_PUBKEY**, **NODE_DOMAIN** |
| `nginx` | nginx: SelfSNI site and default site | yes | yes | **NODE_DOMAIN** |
| `haproxy` | HAProxy: SNI routing with a default backend | yes | yes | **NODE_DOMAIN**, **NODE_IP**, HAPROXY_SOURCE, HAPROXY_VERSION |
| `node` | Remnawave node container (guarded systemd startup; run apiacl first) | yes | yes | NODE_PORT, **SECRET_KEY**, SECRET_KEY_FILE, NODE_IMAGE_TAG |
| `verify` | Verify the node | no (read-only) | yes | NODE_DOMAIN, NODE_IP, NODE_PORT, NODE_IMAGE_TAG, PANEL_ALLOW_IP |
| `ssh` | SSH: administrator account, keys, root and password login | yes | no | SSH_PHASE, **NEW_USER**, **NEW_USER_PUBKEY**, NEW_USER_PUBKEY2, NEW_USER_PASSWORD, NEW_USER_PASSWORD_FILE, SSH_DISABLE_ROOT, SSH_DISABLE_PASSWORD |
| `rename` | Rename the node on this server | yes | no | **NODE_DOMAIN**, RENAME_FROM, RENAME_ALIAS, NODE_IP |
| `uninstall` | Uninstall: the server as before this installation (--plan reads only, --apply changes) | yes | no | - |
<!-- manifest:steps:end -->

`full` runs the steps marked "In `full`" in the order of the table; `certsync` is skipped when `CERTSYNC_PUBKEY` is empty. **Bold** parameters stop a step that cannot ask for them.

## Parameters

Read from the environment, an env file or the saved configuration:

<!-- manifest:nodeParams:begin -->
| Parameter | Required by a step | Default | Format or values | Secret | Meaning |
| --- | --- | --- | --- | --- | --- |
| `NODE_DOMAIN` | yes | - | `node1.example.com` | no | Public domain name of the node: SNI, host name and SelfSNI site. Upper case is converted to lower case. |
| `NODE_IP` | yes | - | `192.0.2.10` | no | Public IPv4 address of this server; HAProxy binds it on port 443. |
| `NODE_PORT` | no | `62050` | `62050` | no | TCP port of the node API (panel to node); not 80, 443 or 8444. Changing an existing managed port is not supported. |
| `SECRET_KEY` | yes | - | - | yes | Node secret key from the panel (the SECRET_KEY of the compose file the panel shows for the node). 16 to 8192 characters of letters, digits and + / = _ . : -. Kept only in the compose file, mode 600. Or give SECRET_KEY_FILE. |
| `SECRET_KEY_FILE` | no | - | `/run/secrets/node-secret-key` | no | Path of a file that holds the node secret key instead of SECRET_KEY: a regular file (not a link) owned by root or by the user running the installer, mode 600 or 400, one line, at most 16 KiB. Giving both is refused. Also the option --secret-file SECRET_KEY=PATH. |
| `PANEL_ALLOW_IP` | yes | - | `192.0.2.20 198.51.100.7` | no | IPv4 addresses (space separated) that may reach the node API port: the panel. Nobody else can. |
| `SSH_PORT` | no | `22` | `22` | no | SSH port that the firewall keeps open. Default: the port sshd reports, else 22. |
| `CERTSYNC_PUBKEY` | yes | - | `ssh-ed25519 AAAA... sender@example` | no | Public key of whatever delivers certificates to /opt/certs. Installed for the user certsync, limited to rrsync in that directory (command=, restrict). Empty: the receiver is not set up and full skips it. |
| `NODE_IMAGE_TAG` | no | `3.4.6` | `3.4.6` | no | Explicit release tag of the remnawave/node image. Floating tags such as latest and nightly are refused. Tags are not digest pins. |
| `FAIL2BAN_IGNORE_EXTRA` | no | - | `192.0.2.0/24 198.51.100.7` | no | Extra IPv4 addresses or CIDR ranges (prefix 8 to 32, space separated) that fail2ban never bans, for example the Swellwright server. |
| `BASE_UPGRADE` | no | `yes` | `yes`, `no` | no | Run apt upgrade in the base step. |
| `DOCKER_SOURCE` | no | `apt` | `apt` | no | Docker's apt repository with a pinned signing key. The convenience script is not supported. |
| `HAPROXY_SOURCE` | no | `auto` | `auto`, `ppa`, `distro` | no | auto: the PPA on Ubuntu, the distribution package on Debian. ppa: the vbernat PPA of HAPROXY_VERSION. distro: the distribution package. |
| `HAPROXY_VERSION` | no | `3.2` | `3.2` | no | HAProxy series for the PPA (major.minor). |
| `SSH_PHASE` | no | `all` | `user`, `root`, `all` | no | user: create the administrator and its keys. root: close the requested login methods, only with a terminal and a confirmed fresh administrator login with root access. all: both. |
| `NEW_USER` | yes | - | `admin` | no | Administrator account with sudo. Before root or password login is closed (SSH_PHASE=root or all) it names the administrator whose key login must work. Not root and not certsync. |
| `NEW_USER_PUBKEY` | yes | - | `ssh-ed25519 AAAA... admin@example` | no | Public SSH key of the administrator. Before root or password login is closed it must be a key in the key file of NEW_USER that gives a shell. |
| `NEW_USER_PUBKEY2` | no | - | `ssh-ed25519 AAAA... backup@example` | no | Optional second (backup) public SSH key of the administrator. |
| `NEW_USER_PASSWORD` | no | - | - | yes | Password of a newly created administrator (sudo needs it). Required without a terminal. Only through the environment, an env file or NEW_USER_PASSWORD_FILE, never logged. |
| `NEW_USER_PASSWORD_FILE` | no | - | `/run/secrets/admin-password` | no | Path of a file that holds the password of the new administrator instead of NEW_USER_PASSWORD: same rules as SECRET_KEY_FILE. Giving both is refused. Also the option --secret-file NEW_USER_PASSWORD=PATH. |
| `SSH_DISABLE_ROOT` | no | `yes` | `yes`, `no` | no | Close root login over SSH (only when an administrator can really log in: see the README, section SSH). |
| `SSH_DISABLE_PASSWORD` | no | `no` | `yes`, `no` | no | Close password login over SSH (only when an administrator can really log in with a key). Check the key login in another window first. |
| `RENAME_FROM` | no | - | `node1.example.com` | no | The former domain in the rename step. Default: the domain from the saved configuration. |
| `RENAME_ALIAS` | no | - | `node1.example.com` | no | Domains (space separated) that nginx and HAProxy keep accepting besides the new one, until clients have the new name. |
| `INSTALL_MODE` | no | `new` | `new`, `redeploy` | no | new: a node that is not in the panel yet. redeploy: an existing node on a new or reinstalled server (changes the closing checklist). |
<!-- manifest:nodeParams:end -->

Only the environment or an option (`--env-file`, `--non-interactive`):

<!-- manifest:installerParams:begin -->
| Parameter | Required by a step | Default | Format or values | Secret | Meaning |
| --- | --- | --- | --- | --- | --- |
| `SW_NONINTERACTIVE` | no | `0` | `0`, `1` | no | 1: never ask; a missing required parameter stops the run. |
| `SW_ENV_FILE` | no | - | `/root/node.env` | no | File with NAME=value lines for the parameters above (the option --env-file does the same). Mode 600, owned by root. |
| `SW_VERBOSE` | no | `0` | `0`, `1` | no | 1: show the output of apt and docker on the screen (it always goes to the journal). |
| `SW_ASCII` | no | `0` | `0`, `1` | no | 1: plain ASCII symbols instead of Unicode ones. |
| `NO_COLOR` | no | - | `1` | no | Any non-empty value switches colours off (no-color.org). |
<!-- manifest:installerParams:end -->

## SSH: who counts as an administrator

Closing root login, or password login, is safe only when somebody else can really log in and administer the server. Being a member of the `sudo` group does not show that: on a real server an account of the hosting provider sat in the group, had no key, and an earlier version (1.0.1) closed root login with nobody able to log in. Since 1.0.2 the `ssh` step closes either only when at least one account passes every rule below (one function, used before both closings), and a refusal names every account it looked at and the first rule that each failed, in words.

Candidates are the accounts the `sudo` group gives sudo to: its members and the accounts whose primary group it is. An account counts when:

1. **It is a real account**: it exists in `passwd`, is not `root` and not `certsync`, and has an ordinary user id (`UID_MIN` to `UID_MAX` of `login.defs`, 1000 to 60000 without it).
2. **sshd lets it in with a key.** Asked of `sshd -T -C user=NAME,host=localhost,addr=127.0.0.1`, which applies the `Match` blocks: `PubkeyAuthentication` is on, `AuthenticationMethods` does not ask for more than a key (`any`, or an alternative that is `publickey` alone), and `AllowUsers`, `DenyUsers`, `AllowGroups` and `DenyGroups` do not keep it out (patterns with `*` and `?`; an entry `user@host` is taken by its user part when it allows, and ignored when it denies).
3. **The account is not disabled.** Its login shell is an executable file that is not `nologin` or `false`; its expiry date (`shadow`) has not passed, nor the inactivity period after an expired password; a locked password is fine when sshd uses PAM (it accepts a key for a locked account) and refused when `UsePAM no` (sshd then refuses a locked account even for a key).
4. **A key can be read where sshd looks** (`AuthorizedKeysFile` of that dump, `%h`, `%u`, `%U` expanded, `none` meaning no file). Unless `StrictModes no`: the file, `~/.ssh` and the home directory belong to the account or to root and are not writable by group or others, and the account can read the file. At least one line must be a valid public key (`ssh-keygen -l` accepts a copy of it) that gives a shell: not `command=`, and not `restrict` or `no-pty` unless a later `pty` gives the terminal back. Other options (`from=`, `no-agent-forwarding`, ...) do not matter.
5. **It can become root**: `sudo` is installed, `sudo -l -U NAME` does not say that sudoers refuses it, and it has a usable password or a `NOPASSWD` rule (an account with a locked password and no such rule could log in and not administer).

The rules are stricter than sshd in one place, on purpose. Measured on Ubuntu 24.04 (OpenSSH 9.6): `StrictModes` refuses a path that others can write, and one that a group with other members can write, but accepts a group-writable home directory, `~/.ssh` or key file when the group is the account's own private group with no other member. The installer refuses any write by group or others, because it cannot know which build of sshd answers and a wrong yes loses access; `chmod g-w` is the fix. The same measurement confirmed the other rules: an expired account is refused by PAM even with a valid key, a locked password is not (the key logs in), a forced command runs instead of the shell, `restrict` still lets a key run commands but gives no terminal (the installer counts that as no administrator, see rule 4), and `nologin` accepts the key and closes the session.

An entry `user@host` of `AllowUsers` or `DenyUsers` is read differently for the named administrator (next section): there the address is that of an open SSH session, the host part must match it to allow, and it keeps the account out when it matches (a CIDR host part is not read, so such an entry does not allow).

You see this before anything is closed: the `ssh` step prints `Administrators who can log in with a key: ...` and one `not counted: NAME: reason` line for every other candidate, in both phases, and `verify` has a check, `SSH: administrators with key login`, with the same list (a warning when nobody counts, a failure when nobody counts and root and password login are already closed). A refusal is exit code 1 like every other stop. What it does not recognise: keys given by `AuthorizedKeysCommand` or certificates (`cert-authority`), accounts that are not in the `sudo` group (a `wheel` group, `sudoers` entries by name). On such a server the step refuses and root login stays open; there is no bypass, and closing it is then a decision made by hand.

## SSH: the change undoes itself

Counting an administrator is not enough to close root login: the account that counts may not be the one you can reach, or the key in its file may not be yours. Since 1.1.0 the step closes root login or password login only through these stages. If recovery fails, use the console and the saved files:

1. **The named pair passes a precheck and a live login.** `NEW_USER` must be a member of the `sudo` group that counts by the rules above, and `NEW_USER_PUBKEY` (type and key; the comment does not matter) must be a line that gives a shell in a key file sshd reads for that account, a file that passes rule 4. A line with `from=`, `expiry-time=`, `cert-authority` or `principals=` does not count for this; a `DenyUsers` entry with a CIDR host part counts as keeping the account out. sshd is asked for a login from the addresses that `ss` reports for open SSH sessions, or loopback if there are none. An `ss` error blocks the precheck. Before the installer writes anything to sshd, open a fresh connection with the named key, verify that `sudo id -u` prints `0`, and leave that session open.
2. **A persistent rollback is armed** before sshd is edited. The original files are saved under `/var/lib/swellwright-ssh-rollback`, and the step enables `sw-ssh-rollback.timer` and its service under `/etc/systemd/system`. The timer runs 300 seconds after activation, including after a reboot while it is enabled. The step refuses if it cannot arm the timer or an earlier rollback is still pending.
3. **The new configuration is checked**: `sshd -t` must accept it, and `sshd -T` must show `PermitRootLogin no` (and `PasswordAuthentication no`, `KbdInteractiveAuthentication no` when password login is closed) in effect, so a file read earlier is caught, also for a login of root and of the administrator from the address of every open session (`sshd -T -C`); a `Match` block in `sshd_config` or `sshd_config.d` that sets the value being closed to anything but `no`, an `Include` of anything but the stock `/etc/ssh/sshd_config.d/*.conf`, and an `Include` inside a `Match` block are refused, to be resolved by hand; the named pair must still work under the new configuration. A failure puts the saved files back at once, without a restart.
4. **sshd is restarted** and must be running; otherwise the saved files come back and sshd is restarted again.
5. **The rollback is disarmed** only after you confirm that a fresh connection as `NEW_USER` with the named key worked and `sudo id -u` printed `0` in a second window. Do not reuse a multiplexed connection. A negative or late answer triggers immediate rollback. If the run stops before confirmation, the enabled timer can restore the old configuration. The rollback runs `sshd -t` before restarting and tries the restart up to three times. It retains the backup if restoration fails; use the console in that case. The step and rollback use a separate `flock` lock. Confirmation is saved before the timer is stopped or disabled, so a later timer can clean up but cannot restore old SSH settings after confirmation.

The installer never asks for your private key. The fresh login and `sudo` test are operator checks, not inferences from `sshd -T`.

When the timer restores SSH, it validates the restored configuration and checks that the SSH unit is active before removing its own timer, service file and snapshot. It records the result in the installer journal and in the service journal (`journalctl -u sw-ssh-rollback.service`). If restoration fails, the snapshot and recovery state stay in place. If restoration succeeded but cleanup failed, the next SSH hardening run retries cleanup without restoring the files again. Invoking `rollback.sh` manually without arguments still restores and leaves the snapshot for inspection.

On upgrade, `done` alone is not proof of restoration. Cleanup requires a matching `rollback` claim, successful `sshd -t` and an active SSH service. If a claim is missing or contradictory, or SSH is unhealthy, the installer retains the snapshot and stops; use the console to diagnose it before trying again.

An immediate rollback also validates the restored files and checks the SSH service before marking the snapshot complete. If the bad configuration never reached the running service, rollback does not restart it. If validation fails or SSH is not active, the rollback keeps the snapshot and leaves the timer armed for recovery.

Open sessions are not touched by any of this.

## What it refuses to do

- It never lets a secret appear on the screen, in the journal or in an argument of a command. The node secret lives in `/opt/remnanode/docker-compose.yml` (mode 600); a new administrator's password goes to `chpasswd` on its standard input.
- The `node` step keeps at most three mode-600 `docker-compose.yml.bak.TIMESTAMP` files. It replaces the installer's single-line `SECRET_KEY` with `"(removed)"`, sanitizes legacy copies and discards backups with an unrecognized secret layout. Restore the key from the panel before reusing a backup.
- The node API ACL expects Docker's IPv4 iptables backend and an unconditional `FORWARD` jump to `DOCKER-USER` before other rules. It replaces the installer's rules for the same port in one `iptables-restore` transaction, so an interruption does not create a gap between deletion and insertion. It leaves rules for other ports and unrelated rules alone. `verify` checks the original destination, rule order and allowed sources rather than a port substring; unsupported policies can fail verification even when a custom firewall is safe. The UFW check looks for explicit panel rules, not a proof of all custom UFW policy.

### Guarded node startup and same-port upgrades

- On a new host, `full` prepares the ACL before `node`. For a separate `node` step, run `apiacl` first with the intended `NODE_PORT` and `PANEL_ALLOW_IP`. Only `apiacl` rotates confirmed panel sources; `node` and standalone `firewall` reject a different set. During `full`, the previous sources remain in effect until `apiacl` verifies the requested rules. Order and duplicate entries do not change the set.
- If an ACL rotation fails validation or read-back, the confirmed files and UFW are not updated. After a kernel commit followed by a read-back failure, the installer attempts to restore the previous confirmed ACL and reports if restoration cannot be verified. If an error occurs **after** the ACL has been confirmed, rerun `apiacl` to reconcile the saved configuration, service and UFW.
- The installer uses Compose only to validate and create (`create --pull never`); the image is pulled with `docker pull` before. Docker restart policy is `no`. The ACL unit follows Docker even if no node has been created or Docker is stopped and started in separate operations. `sw-node.service` orders itself after the ACL unit, but independently checks the saved port, exact IPv4 bindings and Docker backend, applies and verifies the ACL, then starts the inspected container by ID. The service retries after a container exit or failed start. A normal stop waits for that container to stop. Do not start the managed container with `docker start` or `docker compose up`.
- Upgrade an existing installer-managed node at the **same port**. The installer checks the saved port against the actual container and verifies its Compose ownership, bindings, network and state. It refuses an unknown container, a shared Compose project, unreadable Docker state or a port change before it changes port configuration, UFW or Compose. It does not adopt third-party nodes or move other containers.
- The `node` step compares what runs with what it would create: the image ID of the tag and Compose's hash of the service (`docker compose config --hash`, the `com.docker.compose.config-hash` label). When both match and the node runs under its guard with a verified ACL, nothing is stopped or created; a newer guard helper or unit is installed without a restart.
- Image cache policy "missing": a pinned tag that is already in the local image store is used as it is, without the registry; only a missing tag is pulled. A tag is not a digest pin: a tag published again under the same name is not taken by a rerun. To take it, `docker pull remnawave/node:TAG` by hand and run `node` again (the node is then replaced, because the image ID changed).
- A replacement does everything that can fail without the old node first, while it still runs: the image (local or pulled), the Compose validation and hash of the new file, the guard unit and helper. A missing image or a configuration Compose refuses ends the step with the old node running and its compose file unchanged. Then the new compose file is published, the old node is stopped (through `sw-node.service`) and its container removed, the new container is created from the local image and started through the guard. The node is down from the stop to the start: the stop, one local `create` and the guarded start (seconds; the step reports the measured time). A new container cannot be created before the stop because the container name, the Compose service and the published ports belong to one container.
- Before the old node is stopped, its **way back** is recorded in the installer state (see below): the compose file that describes its container (Compose gives it the hash the container records), the image ID of the container (which must still be in the image store) and whether the node was meant to run (its guard active, starting, in the pause of `RestartSec`, or enabled for boot; without the guard: its container runs). A node that is meant to run and has no such way back is not stopped: the step ends with nothing changed. A node whose container cannot be inspected is never treated as changed.
- A new node counts only when it is **ready**: under its guard, the same container (not restarted) has its API port listening in its network namespace at every look for 15 seconds, within 90 seconds of its start, and is then verified with its ACL. A node that runs a few seconds and exits, or never opens its port, is not ready. A replacement whose new node is not ready brings the previous node back: its container when it still exists, otherwise a container created again from the recorded compose file with exactly the recorded image. If the tag was moved to another image in the meantime (a pull by hand), the tag names the recorded image again first; when that image is gone, nothing is created. The restored node is started when it was meant to run and must be ready too. The way back is dropped only when the new or the restored node is ready.
- The same happens on `TERM`, `INT` or `HUP` once the new compose file is about to be published: the signal is passed to the replacement, which finishes the command it is in, brings the previous node back (only its compose file, when the old node was not stopped yet) and ends with exit code 1. If the previous node cannot be brought back either, the way back stays and the next run of `node` tries again first; see `journalctl -u sw-node.service -u sw-node-api-acl.service`. To give up a way back deliberately, remove `/var/lib/swellwright-node-installer/node` by hand. Do not restore a legacy Docker restart policy as a rollback.
- Before the package steps of `full`, and before any package repair: a guarded node follows a Docker restart (an upgrade of Docker) through `sw-node.service`, which applies the ACL before the container is published again. An older node with Docker restart policy `always` or `unless-stopped` loses that policy first. A node that runs stays running only behind a verified ACL: the ACL is applied again when it is not in place, and a node that is still not behind it is stopped (the `node` step starts it again behind its ACL). If a Docker upgrade restarts Docker before the `node` step, an older node stays down until the `node` step of the same run (or a rerun) creates the guarded node.
- The installer does not access the Docker socket while `docker.service` is inactive, even if `docker.socket` is active. A fresh Docker install starts the daemon, and so does the repair of an interrupted installation of Docker itself, under the conditions in [Reruns, interruptions and reboots](#reruns-interruptions-and-reboots). Existing Compose paths, helpers, unit files and their parents must be root-owned and not writable by non-root users. The installer refuses links at managed paths, unknown unit definitions and systemd overrides; it does not take ownership of them.
- The ACL helper does not support standalone removal. Failed stops keep the container ID in `/run/sw-node/container` until Docker confirms that the selected container stopped. An absent record does not prove that no container is running.
- Supported: a stock local, rootful Linux Docker daemon, its default IPv4-only Compose bridge and iptables firewall backend. IPv6 publishing, Docker's native nftables backend, live-restore, direct routing and third-party launches are not supported. The guard is not continuous firewall monitoring. `verify` checks the enabled and active service, container ownership, state, restart policy, bindings and ACL. The built-in node baseline flags missing service/restart indicators; it is not proof of startup order.
- The firewall allows SSH first: every port sshd listens on (`sshd -T`) and the local port of every open SSH session (read with `ss`, so it also works under `sudo`, which drops `SSH_CONNECTION`) are kept open besides `SSH_PORT`. A rule that cannot be added, a `NODE_PORT` that is also an SSH port and a firewall that cannot be enabled stop the run.
- It never closes root login or password login unless the administrator and the key you name can log in (not merely a member of the `sudo` group: see the two SSH sections), says who counts and why the others do not before it changes anything, and arms an automatic rollback first.
- It never executes what it reads. An env file and the saved configuration are parsed line by line, an unknown name stops the run, a value with a line break or shell syntax is refused by its validator before it can reach a configuration file.
- Docker's and nginx.org's signing keys are fetched over HTTPS only, and their installer-managed APT keyrings contain only pinned primary keys and their subkeys. Unknown primary keys are omitted. Before using these sources, the installer repairs legacy keyrings and HTTP entries, then requires a successful APT index refresh. A failed download or partial refresh stops the installation instead of using cached indices.
- The node image has an explicit default tag. The installer rejects `latest*`, `nightly*`, and `main`, `master`, `dev`, or `edge` (including their `-`, `_`, or `.` variants), regardless of case. Tags are not digest pins. `NODE_PORT` cannot be `80`, `443` or `8444`, which the web front end uses.
- Docker can be installed only from its pinned APT source; `DOCKER_SOURCE=script` is refused. The installer does not export the node key or administrator password to child commands. Failed nginx or HAProxy configuration validation restores the previous configuration before any service is reloaded or started.
- It never rewrites a file with the same content, and keeps the old version of a changed one as `file.bak.TIMESTAMP`.
- Since 1.3.0 it never overwrites a file that somebody else changed after the installer wrote it (the run stops), never takes over an account `certsync` it did not create, never replaces a key or certificate of a pair it did not make, nor the configuration of an nginx or HAProxy that ran before the installation, and never sets the password of an account it did not create: uninstall could not take any of these back. `journalctl --vacuum-size` is no longer run (journald's limit applies as the journal grows).
- It never runs twice at once (`flock`). The lock is the kernel's: it ends with the last process that holds the file open, so the lock file is never stale and is never removed. A run that finds it held names the holding processes (with `fuser`, from psmisc); when that is not an installer run, it is a command that an interrupted run started and that still runs.

## Reruns, interruptions and reboots

- **Installer state.** What the installer needs across runs, and nothing else, is in `/var/lib/swellwright-node-installer`, a directory of `root:root` with mode 700: `pending/` (the marks of configurations written but not applied yet, of a hold on Docker, and of a Docker start that a package repair still owes), `stage/` (the staging copies of files being written, emptied at the start of every changing run) and `node/` (the way back of a node replacement: `previous.yml`, mode 600 because it holds the key, `previous.ids` and `phase`). A directory that is a link, belongs to another user, has another mode or holds anything but plain files stops every changing step before it changes anything; it is never repaired or followed. `verify` and `preflight` do not use it. Nothing next to the files of the operator is read as state.
- **Services.** A step restarts or reloads a service only when it changed a file the service reads, or when an earlier run changed one and was stopped before it applied it (a mark in `pending/`, which stays until the running service took the configuration). A service that is not running is started. nginx and HAProxy are reloaded, never restarted, so their connections stay. A reload is only a signal, and both go on with their old configuration when they cannot use the new one (a new listener that cannot bind) while `systemctl reload` reports success: the step waits up to 10 seconds for a new worker process of the running service, and without one it ends with an error, keeps the mark and restarts nothing; the next run reloads again. fail2ban, journald and timesyncd are restarted for a changed configuration only. UFW is enabled only when it is not active (rules added to an active UFW apply at once).
- **Files.** Every generated file is staged with its final mode in `stage/` and renamed over its name, so a killed run leaves the old file or the new one, never half a file; the next changing run removes what a killed run left there (it may hold a secret). A file on another file system than the installer state (a separate `/opt` or `/var`) is staged on its own file system: a file that holds a secret and the certificate placeholder in a private directory of root (`.sw-stage.PID`, mode 700) in the nearest directory there that only root can write (`/opt/remnanode` for the compose file, the parent of `/opt/certs` for the certificate), removed once its files are renamed and, after a killed run, by the next changing run; any other file next to its name (removed by its next write). A file that holds a secret is created with mode 600, and an unchanged one whose mode became wider gets 600 back. `/opt/certs` and the home of `certsync` belong to the receiver of the certificates: root writes, changes or follows no name in them. The certificate placeholder is staged outside `/opt/certs` with its final mode and owner and renamed in; when `/opt/certs` is a volume of its own that belongs to `certsync`, `certsync` makes the pair on it itself (`runuser`, the same modes, the certificate renamed in last); `~certsync/.ssh` and its `authorized_keys` are made by `certsync` itself (`runuser`), and an unchanged key file is not written again. A key and certificate pair (the default nginx site, the certificate placeholder) is replaced as a pair, the certificate last; a key without its certificate is made again.
- **Units.** A unit file of the installer's own that a killed run wrote but systemd has not loaded yet is loaded by the next step that changes the node; `verify` only reports it. Unknown units and drop-ins are still refused, and nothing is loaded then.
- **Packages.** Before an apt call the installer waits for other package managers (the lock files, up to `APT_WAIT_MAX` seconds). Then, when `dpkg --audit` reports unfinished packages (a reboot or kill during apt), it says so and runs `dpkg --configure -a` (with `--force-confold`); a state that dpkg cannot finish stops the run. The repair may start Docker, so the node is made safe first, from every step: with Docker running as above (no autonomous restart, running only behind a verified ACL, which is applied again only by the helper of this version: the helper of 1.0.x deletes the rules before it inserts them, so a running node behind it is stopped instead); with Docker stopped, the repair runs with a temporary `/usr/sbin/policy-rc.d` that keeps package scripts from starting Docker and containerd (an existing `policy-rc.d` of somebody else stops the run). After a repair with Docker stopped, what Docker would start by itself has to be known: Docker keeps its containers in the default `/var/lib/docker` (no `data-root` or `graph` in `daemon.json`, no `--data-root`, `-g` or `--config-file` on the command line of `dockerd`, and no variable such as `$DOCKER_OPTS` there, which systemd expands only when it starts `dockerd`), no container named `remnanode` there has a restart policy other than `no`, and a node on disk has the installer's guarded units, which start it only behind its ACL. Otherwise the step stops right after the repair, before apt could start Docker (an upgrade of it would). When it is known and the repair finished an interrupted installation of Docker itself, Docker is started; that start stays pending in `pending/` until Docker is active, so a run killed after the repair has the next run start it (`full` too, after its confirmation). `docker` and `full` repair before they check the node, so an interrupted installation of Docker no longer stops them. A hold that a killed run left is removed by the next changing run.
- **Docker stays stopped after a package repair.** Do not start Docker to get out of this: it would start a node with an autonomous restart policy before its ACL. With Docker stopped, find the `remnanode` container in Docker's store (`grep -l '"Name":"/remnanode"' /var/lib/docker/containers/*/config.v2.json`, or under your data root) and set `"RestartPolicy":{"Name":"no",...}` in the `hostconfig.json` beside it; then start Docker and run the installer again (it disarms the node and puts it behind its ACL). While another package manager still holds the lock, nothing is repaired; apt waits for the lock itself. Keyrings and APT sources are written atomically, and a vendor source always needs a fresh, complete index refresh.
- **The node after `kill -9`.** A kill cannot be trapped; what it leaves depends on the moment, and a reboot or a plain rerun of `node` with the same parameters recovers:

| Killed | After a reboot | A rerun of `node` |
|---|---|---|
| before the old node is stopped | the old node runs | replaces it (or leaves it when nothing changed) |
| after the way back is recorded, before the stop | the old node runs | replaces it with the recorded way back |
| after the stop, before the old container is removed | the guard starts the old container | replaces it; the way back is kept until a node is ready |
| after the old container is removed, before the new one is created | **no node**: `sw-node.service` retries and logs `no prepared node container` | creates and starts the new node; if it is not ready, the old node is created again from the way back |
| after the new container is created, before its start | the guard starts the **new** container | starts that container (no second create); if it is not ready, the old node comes back |
| after the start, before the new node is ready | the guard starts the new container | keeps it only when it is ready; otherwise the old node comes back |
| while the previous node is brought back | the guard starts whichever container exists | finishes bringing the previous node back first, then does what it was asked |

  The only window with no node until somebody acts is the third row: a reboot inside the removal and the create (one local `docker compose create`). Without a reboot, `sw-node.service` keeps retrying and the node stays down until the rerun.

## Uninstall

`uninstall --plan` and `uninstall --apply` (since 1.3.0) put the server back as it was before this installation first changed it, also after an installation that was interrupted. There is no separate rollback action.

```sh
sudo sh install.sh uninstall --plan                     # what --apply would do; changes nothing
sudo sh install.sh uninstall --apply                    # do it (asks on a terminal, see "The access" below)
sudo sh install.sh uninstall --apply --access-confirmed # in the new SSH session that shows the access
```

- **The record.** The first changing run of 1.3.0 on a server records the server before it changes anything, in `/var/lib/swellwright-node-installer/undo` (`root:root`, 700, files 600, links refused): the units it may touch (loaded, enabled, active), five kernel settings, what `sshd -T` says about logins, the installed packages, and an ID of the installation bound to the machine ID and the SSH host keys. Before each change it adds one line, synced to disk: the copy of a file as it was (once; later runs never rewrite it) and the checksum of what the installer is about to write, the directories, accounts (with their user ID), UFW rules (added and removed), the rules of the node API ACL, the node container and network. The record is data of a fixed form, never shell code. It holds no password, no secret, no host key and no environment of a container: a file that holds a secret and was there before the installation is refused, not replaced. A killed run or a full disk leaves no change without its line; a line without its change does no harm. Neither `--env-file` nor `--secret-file` is read by uninstall.
- **What is the installer's.** A file is the installer's while it holds what the installer wrote last (or the version before, for a run killed between its line and the write). A later run refuses to overwrite a file somebody else changed after the installer wrote it, and uninstall keeps such a file and names it. `/etc/hosts` is the exception: only the lines the installer changed go back. The node container is removed only by its recorded ID or by the label `com.swellwright.installation` with the ID of this installation; its network only by its recorded ID or as the network of that container. A UFW rule or a `DOCKER-USER` rule that was there before is not the installer's. An account is removed only with its recorded user ID and a home that holds nothing else.
- **Order.** The node first: `sw-node.service` no longer starts at boot, is stopped and its unit file goes, Docker no longer restarts the container, the container is stopped and removed by ID, the network goes (the image stays). Only when no unit can start the node and nothing that stays publishes its port does the ACL of the API port go (its unit, its rules in one `iptables-restore` transaction, its helper and configuration). Then the certificate watcher, nginx and HAProxy (configuration back, `nginx -t` or `haproxy -c`, a reload that must be taken), the system settings (fail2ban, journald, timesyncd, sysctl files and the five runtime values the installation set, the host name, `/etc/hosts`, the APT sources and keyrings), Docker (its units back as they were; not stopped while it runs containers of others), the access, and last the files, accounts and directories of the installation.
- **The access.** SSH files and UFW rules that go back while UFW stays on could close a way in. They change only under the same rollback timer as the `ssh` step (`sw-ssh-rollback.timer`, 300 s, counting again after a reboot), and `sshd -T` must show the login settings it showed before the installation. Then a new login has to show the access, from another computer, as root with the root password when that was the access before, with the host key you know (one of the fingerprints shown), `id -u` printing `0`. Uninstall reads it from the journal of sshd: a login accepted after the change, not from loopback. With `--access-confirmed` it must be the session that runs the command (`SSH_CONNECTION`; run it as root, not through `sudo`); on a terminal the original run asks and then looks for such a login. Without it the access of before the uninstall comes back by itself, and `uninstall --apply` changes it again. UFW that the installation switched on is switched off first, then its rules go: that closes nothing and needs no timer. The keys of an administrator the installation created go only after the access is shown.
- **What stays on purpose.** Installed and upgraded packages, the kernel, the package and image caches (`remnawave/node`), the journals (`/var/log/swellwright-node-installer.log`; journal archives that journald removed under the size limit of the `system` step while it was in force do not come back, and `--plan` says so), the lock files under `/run`, the loaded BBR module until a reboot, and a receipt (`/var/lib/swellwright-node-installer/receipt`: when, which installation). No downgrade, purge, autoremove or `docker prune`. A unit of a package that stays neither runs nor starts at boot when it was not there before; the exception is `ufw.service` of a `ufw` the installation brought, which stays as its package set it (with UFW off it changes nothing at boot). Docker that came with the installation therefore stays installed but stopped, and a later installation refuses it like any stopped Docker: start it (`systemctl enable --now docker`) before you install again. `--plan` lists the packages and those that get no more updates once their APT source is gone. fail2ban bans, the panel, DNS and the hosting provider are not touched.
- **Results.** Exit code `0`: the server is as before (a rerun then does nothing and says so). `1`: refused or stopped (Docker inactive, so the node cannot be checked; another package manager at work; a record of another server or other host keys; a rollback of the access still pending; no record and no receipt on the server, which uninstall cannot show to be as before); what was done stays done and the record stays. Without a record nothing is written, not even the journal or the lock file. `3`: a new login has to show the access. `4`: partial, what stays is listed; resolve it and run `uninstall --apply` again. No installing step runs while an uninstall has begun and not finished.
- **Ownership after a kill.** A run killed between an effect and its line in the record leaves something the record cannot name for certain. An account the installation creates carries the comment `Swellwright installation ID` (the ID of the record), so an account without its user-ID line is the installation's only with that comment. A Docker network that may have appeared without a container, or an apt source that an interrupted `add-apt-repository` may have added, is not touched: uninstall names it, ends with exit code `4`, and finishes once it is removed by hand. A name or a Compose label alone is never taken as proof.
- **Older installations.** A server set up by a version before 1.3.0 has no record. Uninstall does not invent one: `--plan` names the first trace it finds and `--apply` refuses without changing anything, and a later run of 1.3.0 does not start a record on such a server either. Reinstall the operating system to start clean.
- **Not covered by the tests.** The real behaviour of systemd, UFW, Docker, iptables and sshd, the journal of sshd, a reboot in the middle: the first uninstall of a new version belongs on a disposable server.

## Journal and exit codes

Everything is journaled to `/var/log/swellwright-node-installer.log` (mode 600): the commands (never their secrets), their output and, for `verify` and `preflight`, one line per check: `CHECK ok|warn|fail | label | detail`. A program that drives the installer should read those lines and the exit code: `0` success, `1` the run stopped on an error, `2` the checks of `verify` or `preflight` found a failure (warnings are not failures), and for `uninstall --apply` also `3` (a new login has to show the access) and `4` (partial, see [Uninstall](#uninstall)). The screen is for people: colour on a terminal, `NO_COLOR=1` and `SW_ASCII=1` switch it down, `SW_VERBOSE=1` shows the output of apt and Docker.

## Tests

```sh
sh artifacts/node-installer/test/run-tests.sh            # all
sh artifacts/node-installer/test/run-tests.sh nginx      # the tests whose name contains "nginx"
```

Runs on Linux and in Git Bash (slowly there), under dash when it is installed (`SW_TEST_SHELL` picks another shell), and refuses to run as root. Each test runs in a process of its own under a limit (`SW_TEST_LIMIT`, 600 s by default, `0` for none; it needs `timeout` from coreutils): a test that hangs is stopped and fails by name. Each test builds a fake root and runs the installer with stubbed system commands, then checks its files, command order and errors without touching a real host. The root execution path ignores test overrides. `validators.tsv` records when a shell validator applies restrictions beyond the published pattern. CI also runs `sh -n`, `dash -n`, ShellCheck and a real HAProxy on the generated configuration.

What the tests cannot show: how apt, systemd, UFW, Docker and iptables behave on a real server, and Debian at all. The first run of a new version belongs on a disposable server, one step at a time (`preflight`, `verify` change nothing).

## Changing it

1. Edit `install.sh`. A step is a function `step_<id>`; every change to the system goes through `run_cmd`, `q`, `write_file`, `make_dir` or `apt_install`, and every path under `/etc`, `/opt`, `/var`, `/home` is written `$R/path` so the tests can redirect it.
2. A new step needs a `#@step` line, an entry in the action check of `main` and the `case` that runs it, and tests. A new parameter needs a `#@param` line, a validator in `param_valid` and `param_hint`, a row in `validators.tsv` and, if the script reads it from files, a place in `PARAM_NAMES`.
3. Raise `INSTALLER_VERSION` (a released version is never edited, and `pnpm run artifacts:check` fails when a recorded version gets other bytes), run `pnpm run artifacts:build` (it records the version in `releases.json`), run the tests, commit the script, `manifest.json`, `releases.json` and this README together.
4. Pinned values go stale on purpose: `DEFAULT_NODE_IMAGE_TAG`, `DEFAULT_HAPROXY_VERSION`, `DOCKER_KEY_FPRS`, `NGINX_KEY_FPRS`. Updating one is a new version.
