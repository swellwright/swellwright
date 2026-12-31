# ADR 0059: Uninstall of the node installer: the server as before the installation

Status: proposed on 2026-12-30. Implemented in the node installer 1.3.0, covered by its stubbed artifact tests; its main
paths ran on a disposable Ubuntu 24.04 server (see Limits). Acceptance of this ADR is not authorization to access a host.

## Context

[ADR 0036](0036-node-installer-artifact.md) left "rollback and uninstall of a whole installation" out of scope, and its
1.2.0 follow-up kept it there. The product starts from a server about which only its address, `root` and a password are
known, so a failed or unwanted installation must be reversible without a reinstall of the operating system, and without
losing that way in. Runs of 1.2.0 on a disposable Ubuntu 24.04 server also showed what makes a later reversal
impossible: a forced `journalctl --vacuum-size` deletes journals of before the installation, the password of an existing
account is overwritten, and a rerun overwrites a file somebody else changed after the installer wrote it.

## Decision

**One action, two modes.** `uninstall --plan` reads only (no journal, no lock, no record, no change) and lists what
`--apply` would remove, put back, keep and what blocks it. `uninstall --apply` takes the installer lock, checks the record
and does it; after an interruption the same command goes on. Exit codes: `0` the server is as before (a rerun does
nothing, and only the receipt of a finished uninstall says so), `1` refused or stopped without the next change, also on a
server with neither a record nor a receipt (nothing shows that it is as before; nothing is written there, not even the
journal), `3` a new login has to show the access, `4` partial with what stays named. There is no separate rollback action.

**The record of before.** The first changing run of 1.3.0 writes, before its first change, a record in
`/var/lib/swellwright-node-installer/undo` (root only, files `600`, links refused, every write synced): the state of the
units it may touch, five kernel settings, the login settings of `sshd -T`, the installed packages, an installation ID
bound to the machine ID and the SSH host keys. Before each later change it appends one synced line: the first copy of a
file (never rewritten), the checksum of what it is about to write, directories, accounts with their user ID, UFW rules
added or removed, the rules of the node API ACL, the node container and network, and the line deltas of `/etc/hosts`. The
record is data of a fixed form and never shell code; it holds no secret, password, host key or container environment, and
a file that holds a secret and existed before is refused rather than replaced. A line without its change does no harm; a
change without its line cannot happen, because a failed write stops the run before the change. A server touched by an
earlier version has no record: uninstall names the trace, `--apply` refuses without a change, and 1.3.0 does not start a
record there either.

**Ownership.** A file is the installer's while it holds what the installer wrote last (or the version before, for a run
killed between its line and the write); otherwise it stays and is named. A file the installer recorded but has not written
yet, or one whose write a rollback of its run took back (the SSH rollback marks it), is not the installer's: a change since
then is somebody else's, and its copy is recorded again before the next write. The node container is removed only by its
recorded ID or by the installation label with this installation's ID, its network only by its recorded ID or as the
network of that container; accounts only with their recorded user ID, the comment of the installation and a home that
holds nothing else; UFW and
`DOCKER-USER` rules only when the record shows the installation added them. A run killed between an effect and its line
leaves no proof by name: an account the installation creates carries the comment `Swellwright installation ID`, and only
that comment stands in for a missing user-ID line; a network that may have appeared without a container and an apt source
an interrupted `add-apt-repository` may have added are named and kept (exit code `4`), never taken by a name, a path
pattern or a Compose label. A service (nginx, HAProxy, fail2ban, Docker) is the installation's only once its step was about
to change it (install its package, write its configuration, enable or start it); a step that stopped earlier leaves it
alone; the state of nginx and HAProxy before the installation is the one their step takes right before its first change.
nginx or HAProxy that also serves configuration of somebody else (a file in `/etc/nginx` or `/etc/haproxy` that was
neither there when its step began, after its package, nor written by the installation) keeps running and starting at boot
after a checked reload, whenever the restore would stop or disable it: when the installation brought the package, and also
when the package was there before with the service stopped or disabled (installed earlier, or left so by an earlier
uninstall); when that cannot be told apart it is not stopped and the result is partial. The ACL stays while any other container's host port
(its bindings now, or at its next start) is the API port, and while the `docker` command is missing (unless Docker is
gone: no `dockerd` and no `DOCKER-USER` chain); Docker's `publish=` filter is not used, because it matches the port
inside the container. The node counts as gone only when nothing of it (its network either) stayed in any run. UFW counts
as off only when `ufw status` says `inactive`; an error proves nothing, and the firewall step then changes no rule.

**Order.** The node first: `sw-node.service` neither starts at boot nor runs and its unit goes, Docker no longer restarts
the container, then the container is stopped and removed by ID. The ACL of the API port (unit, rules in one
`iptables-restore` transaction, helper, configuration) goes only when no unit starts the node, no container of the
installation exists and nothing that stays publishes the port; otherwise its files stay, so it comes back after a reboot.
Then the certificate watcher, nginx and HAProxy (configuration checked before a reload that must be taken), system
settings, Docker (not stopped while it runs containers of others), the access, and last files, accounts and directories.

**The access.** SSH files, and UFW rules while UFW stays on, change only under the rollback timer of the `ssh` step (300 s,
counting again after a reboot), with `sshd -t` and the login settings of `sshd -T` as before the installation. The change
is final only when the journal of sshd shows a login of root accepted after the change from another address than loopback
(with the password when that was the access before), while every host key of the record (each one recorded) is still there
unchanged (keys added since, as an upgrade of `openssh-server` makes them, are fine); with
`--access-confirmed` it must be the session that runs the command (`SSH_CONNECTION`). Without it the timer brings back the
access of before the uninstall and `--apply` changes it again. UFW that the installation switched on is switched off
before its rules go, which closes nothing, and stays on while it keeps closed a rule or a TCP or UDP listener (by address
and port) that came later. The UDP client socket of `systemd-timesyncd` is no such listener: it is in the local port
range (`ip_local_port_range`) and held only by the main process of that unit (as systemd reports it; a process name is not
proof), which takes a new port after every restart and has no server mode. `systemd-resolved` is not exempt, since
`DNSStubListenerExtra` can make it serve on any port, and the DHCP client of `systemd-networkd` uses the fixed port 68. When
one SSH file the installation wrote was changed by somebody else, the access stays whole (the mode and owner of `~/.ssh`
too) and the result is partial. An account, keys or a sudo membership the installation gave go only after such a login,
also when no SSH file changes (`SSH_PHASE=user`): root may have been closed meanwhile. While UFW cannot be put back yet,
no login can show the access of before, so they stay and the result is partial; a later run tries UFW again. The account
`certsync` and its delivery key are no administrative access: they go also while the access stays. `--plan` does not
count as new the TCP ports of the node, nginx and HAProxy that `--apply` stops before it turns to the access (it reads
the listeners again then).

**What stays on purpose.** Installed and upgraded packages, the kernel, caches and the node image, the journals (journal
archives that journald removed under the size limit of the installation while it was in force are a declared irreversible
loss, named by `--plan`), runtime
files under `/run`, the loaded BBR module until a reboot, `ufw.service` of a `ufw` package the installation brought (with
UFW off it does nothing), and a receipt of the uninstall. The receipt names the units of Docker that the uninstall leaves
stopped and disabled because the installation brought Docker (`held docker.service`); a new record takes that over.

**Behaviour that keeps uninstall possible.** No forced journal vacuum; no password set on an account the installer did not
create; a rerun stops instead of overwriting a file changed by somebody else after the installer wrote it; the host name
is set with `hostnamectl set-hostname --static --transient`, which leaves the pretty host name untouched; the `certsync`
step refuses an `/opt/certs` that held files before the installation (other than the installer's own temporary pair), before
any change; the firewall step refuses a UFW `allow` that would replace a `deny`, `reject` or `limit` rule for the same
traffic (comments do not count) and a rule allowed in one address family only; the Docker and nginx steps replace only a
source of the vendor's public repository (a private mirror may hold a token in its path); journald gets a size limit and no
limit by age.

## Consequences

- An installation of 1.3.0 can be taken back without a reinstall, including one killed at any point, and the refusals are
  explicit instead of a best effort.
- A server prepared by 1.0.x to 1.2.0 cannot be uninstalled by the installer; reinstalling the operating system remains
  the way back there.
- Some reruns that 1.2.0 accepted now stop and ask the operator to resolve a foreign change first.
- Docker that came with the installation stays installed, stopped and disabled after uninstall. The steps `docker` and
  `full` of a later installation start it again by themselves (once: the record notes it), only while it is still stopped
  and disabled as the receipt says and what it would start is known to be safe: the default store, no `remnanode`
  container with a restart policy, no container of somebody else with one. A Docker that was there before the installation,
  or that was enabled or started since, is still refused while stopped (`systemctl enable --now docker` by the operator).

## Limits and follow-ups

- The tests stub systemd, UFW, Docker, iptables, sshd and journald; a stub does not prove journal freshness, an
  independent login, firewall behaviour or recovery after a reboot. Before a release: run the exact bytes on a disposable
  Ubuntu 24.04 server (full install, interrupted installs, uninstall, reboot during the access change, comparison with the
  state before, external probes of SSH and the node API port).
- The journal shows that a login was accepted; it does not show that the operator saw the right host key or that `id -u`
  printed `0`. Those remain the operator's check, prompted by the installer.
- Tests whose fixtures are built by hand as an earlier installer would have left them (old ACL rules, an existing node, an
  older helper or unit, a node replacement killed at a chosen point) run as a server of an earlier version, without a record.
  Kills of a recorded run are tested only at the points a sync budget reaches (three per test run).
- Package-triggered effects outside the installer's files (files added by package scripts, units enabled by package
  defaults) are kept and listed when the record cannot attribute them, not reversed.
- Run on a disposable Ubuntu 24.04 server with a self-made node key and no panel: installation, removal and comparison
  with the state before, a later installation, `kill -9` during the removal and a reboot, a full disk, a record-less 1.2.0
  node, a foreign container, UFW rule and nginx site, and the removal after the `ssh` step closed root login (with and
  without the confirming login). Not shown: a reboot while the rollback timer of the access is armed, a panel connection,
  client traffic, Debian and Ubuntu 22.04. Package upgrades stay: on that server the unused `ifupdown` units failed after a
  reboot following them ("address already assigned") while `systemd-networkd` served the network; the cause was not examined.
- Known and accepted: a foreign service that only a third-party compose unit would start on the Docker kept by the
  installation, and a change behind a symbolic link of an nginx include that existed before, are not seen; `--plan`
  predicts listeners by port, not by address; `held` is written also when uninstall only disabled the installation's Docker
  (a later installation then starts it), and is missing after a kill between the installation of the package and its record
  (the later installation then asks for Docker to be started by hand); the login traces of the administrator are removed before
  `userdel`, so a refused `userdel` leaves the account without them until the next run.
