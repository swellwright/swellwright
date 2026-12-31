# Tests of uninstall --plan and uninstall --apply: the record made before the installation changes anything, and the way back
# to the server as it was before it (D5).

# un_env: the fake system models what uninstall compares: units that are enabled, disabled and loaded, UFW rules, the kernel
# settings, the installed packages, the host key and the machine ID.
un_env() {
    : >"$STATE/units_stateful"; : >"$STATE/ufw_stateful"
    printf 'cubic\n' >"$STATE/sysctl.net.ipv4.tcp_congestion_control"
    printf 'fq_codel\n' >"$STATE/sysctl.net.core.default_qdisc"
    printf 'base-files\nopenssh-server\n' >"$STATE/packages"
    have dpkg-query
    printf 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHOSTKEYHOSTKEYHOSTKEYHOSTKEYHOSTKEYHOSTK root@node1\n' >"$R/etc/ssh/ssh_host_ed25519_key.pub"
    printf '0123456789abcdef0123456789abcdef\n' >"$R/etc/machine-id"
    printf '%s' "$SSHD_DEFAULT" >"$R/etc/ssh/sshd_config"
    # As on Ubuntu: useradd -m and adduser copy these into a new home.
    mkdir -p "$R/etc/skel"
    printf '# ~/.bashrc\n' >"$R/etc/skel/.bashrc"; printf '# ~/.profile\n' >"$R/etc/skel/.profile"
    printf '# ~/.bash_logout\n' >"$R/etc/skel/.bash_logout"
}

# un_snapshot NAME: what uninstall must give back, compared by un_same: the files of the fake root (content and mode), the
# units that run, Docker, the UFW rules and state, DOCKER-USER, the kernel settings, the accounts, the node container and network.
un_snapshot() {
    {
        # /proc: what the docker stub gives a running container. The journal and the installer state are compared apart.
        ( cd "$R" && find . -path ./var/log -prune -o -path ./run -prune -o -path ./proc -prune -o -path ./var/lib/swellwright-node-installer -prune -o \
            \( -type f -o -type l -o -type d \) -print | LC_ALL=C sort | while IFS= read -r _f; do
                if [ -f "$_f" ] && [ ! -L "$_f" ]; then printf '%s %s\n' "$_f" "$(cksum <"$_f")"; else printf '%s\n' "$_f"; fi
            done )
        echo "== active"; sed 's/\.service$//' "$STATE/active_units" 2>/dev/null | LC_ALL=C sort -u
        echo "== node enabled"; [ ! -f "$STATE/node_enabled" ] || echo yes
        echo "== docker"; [ -f "$STATE/docker_inactive" ] || [ ! -x "$BIN/docker" ] || echo "docker active"
        echo "== ufw"; if [ -f "$STATE/ufw_status" ]; then head -n 1 "$STATE/ufw_status"; else echo "Status: inactive"; fi
        LC_ALL=C sort "$STATE/ufw_added" 2>/dev/null
        echo "== DOCKER-USER"; cat "$STATE/iptables_rules"
        echo "== sysctl"; cat "$STATE"/sysctl.* 2>/dev/null
        echo "== users"; LC_ALL=C sort "$STATE/users"; echo "== sudo"; LC_ALL=C sort "$STATE/sudo_members"
        echo "== container"; cat "$STATE/container" 2>/dev/null; [ ! -f "$STATE/network_exists" ] || echo network
    } >"$T/snap.$1"
    # The units that are loaded, and whether they start at boot.
    for _u in docker.service docker.socket containerd.service nginx.service haproxy.service fail2ban.service ufw.service sw-node.service \
        sw-node-api-acl.service sw-certs-reload.path sw-certs-reload.service; do
        [ "$(env -i PATH="$SUT_PATH" systemctl show -p LoadState --value "$_u")" = loaded ] || continue
        printf '%s %s\n' "$_u" "$(env -i PATH="$SUT_PATH" systemctl is-enabled "$_u")"
    done >"$T/snap.$1.units"
}
# un_same A B: the snapshots are equal; a unit that was not loaded in A (its package came with the installation and stays) must
# not start at boot in B.
un_same() {
    diff "$T/snap.$1" "$T/snap.$2" >"$T/snap.diff" || { cat "$T/snap.diff" >&2; fail "the server is not as before (snapshot $1 against $2)"; }
    while read -r _u _e; do
        _b=$(awk -v u="$_u" '$1 == u { print $2 }' "$T/snap.$1.units")
        if [ -n "$_b" ]; then [ "$_b" = "$_e" ] || fail "$_u: $_e, before: $_b"
        # ufw.service of a ufw package that came with the installation stays as the package set it: with UFW off (ENABLED=no)
        # it changes nothing at boot (a declared exception).
        elif [ "$_u" != ufw.service ]; then [ "$_e" != enabled ] || fail "$_u starts at boot, and was not there before"; fi
    done <"$T/snap.$2.units"
}

# run_un ARGUMENT...: the installer with these arguments and no terminal; UN_CONN: its SSH_CONNECTION (none when empty).
run_un() {
    env -i PATH="$SUT_PATH" ${SYSTEMROOT:+"SYSTEMROOT=$SYSTEMROOT"} HOME="$T" TMPDIR="$T/tmp" SW_TEST_ROOT="$R" SW_NONINTERACTIVE=1 NO_COLOR=1 TERM=dumb \
        ${UN_CONN:+"SSH_CONNECTION=$UN_CONN"} "$SHELL_UNDER_TEST" "$INSTALLER" "$@" >"$T/out" 2>"$T/err" </dev/null
    RC=$?
}
# un_login [IP PORT]: sshd accepted a new login of root with the password from another computer (its journal), and the next
# run_un runs in that session.
un_login() {
    printf 'Accepted password for root from %s port %s ssh2\n' "${1:-198.51.100.7}" "${2:-50022}" >>"$STATE/journal_sshd"
    UN_CONN="${1:-198.51.100.7} ${2:-50022} 192.0.2.10 22"
}
# un_start_docker: the operator starts a Docker that an uninstall left installed and stopped (nothing when it runs or is not
# installed).
un_start_docker() {
    [ -f "$STATE/docker_inactive" ] || return 0
    env -i PATH="$SUT_PATH" systemctl start docker.service >/dev/null 2>&1
}
# un_fire_rollback: the rollback timer fires.
un_fire_rollback() {
    env -i PATH="$SUT_PATH" "$SHELL_UNDER_TEST" "$R/var/lib/swellwright-ssh-rollback/rollback.sh" automatic >/dev/null 2>&1
}

# un_full: a full installation of a fresh server (recorded).
un_full() {
    run_inst full $NODE_ARGS CERTSYNC_PUBKEY="$KEY1"
    assert_rc 0
    assert_file "$SWS/undo/meta"
}
# un_mutations: the stub calls that change something.
un_mutations() {
    grep -E '^(systemctl (start|stop|restart|reload|enable|disable|daemon-reload)|ufw (allow|delete|disable|--force)|docker .*(update|stop|rm|create)|iptables-restore|userdel|gpasswd|useradd|adduser|sysctl -q -w|hostnamectl|chpasswd)' "$STUB_LOG"
}

# ---------------------------------------------------------------- the whole way back

# D5: after a full installation, uninstall --apply gives back the server as it was (files, units, UFW, DOCKER-USER, kernel
# settings, accounts, the node), the node first, its ACL only after it; a second run does nothing.
t_uninstall_after_a_full_installation_restores_the_server() {
    un_env
    un_snapshot before
    un_full
    ! grep -rqF -- "$SECRET" "$SWS/undo" || fail "the record holds the node secret"
    # Docker would restart the node by itself.
    printf 'always\n' >"$STATE/restart_policy"
    run_un uninstall --plan
    assert_rc 0
    assert_out "would put the server back"
    assert_no_secret "$SECRET"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 0
    assert_out "The server is as it was before the installation"
    assert_no_secret "$SECRET"
    # Every way the node could start again ends before its container goes, and the ACL only after that.
    assert_order_like '^systemctl disable sw-node\.service$' '^docker .* update --restart=no '
    assert_order_like '^docker .* update --restart=no ' '^docker .* container rm '
    assert_order_like '^docker .* container rm ' '^iptables-restore '
    assert_order_like '^docker .* container rm ' '^systemctl stop sw-node-api-acl\.service$'
    assert_not_called_like '^docker .* (image rm|rmi|system prune|compose down)'
    assert_not_called_like '^journalctl --vacuum'
    un_snapshot after
    un_same before after
    assert_no_file "$SWS/undo"
    assert_file "$SWS/receipt"
    assert_not_contains "$SWS/receipt" "$SECRET"
    # Done means done: the next run changes nothing, not even the journal.
    : >"$STUB_LOG"
    cp "$R/var/log/swellwright-node-installer.log" "$T/journal.before"
    run_un uninstall --apply --non-interactive
    cmp -s "$R/var/log/swellwright-node-installer.log" "$T/journal.before" || fail "a second uninstall wrote the journal"
    assert_rc 0
    assert_out "removed already"
    [ -z "$(un_mutations)" ] || fail "a second uninstall changed something: $(un_mutations)"
}

# --plan reads only: no journal, no lock, no record, no stub call that changes anything, the same files.
t_uninstall_plan_changes_nothing() {
    un_env
    run_inst system
    assert_rc 0
    un_snapshot installed
    _log=$(cksum <"$R/var/log/swellwright-node-installer.log")
    _rec=$(cd "$SWS" && find . -type f | LC_ALL=C sort | while read -r _f; do cksum <"$_f"; done)
    : >"$STUB_LOG"
    run_un uninstall --plan
    assert_rc 0
    assert_out "Uninstall plan (nothing is changed)"
    assert_out "remove /etc/sysctl.d/99-sw-net.conf"
    assert_out "net.ipv4.tcp_congestion_control back to cubic"
    [ -z "$(un_mutations)" ] || fail "--plan changed something: $(un_mutations)"
    assert_not_called_like '^(flock|sync)'
    [ "$(cksum <"$R/var/log/swellwright-node-installer.log")" = "$_log" ] || fail "--plan wrote the journal"
    [ "$(cd "$SWS" && find . -type f | LC_ALL=C sort | while read -r _f; do cksum <"$_f"; done)" = "$_rec" ] || fail "--plan changed the installer state"
    un_snapshot planned
    un_same installed planned
    # The options that do not belong to it.
    run_un uninstall --plan --access-confirmed
    assert_rc 1
    run_un uninstall
    assert_rc 1
    assert_out "needs --plan"
    run_un system --apply
    assert_rc 1
}

# ---------------------------------------------------------------- what is not the installer's

# An older installer (1.1.0, 1.2.0) left no record: --plan says so, --apply refuses, and nothing is changed or recorded later.
t_uninstall_of_a_legacy_installation_is_refused_without_changes() {
    un_env
    printf "NODE_DOMAIN='node1.example.com'\n" >"$R/etc/swellwright-node-installer.conf"
    mkdir -p "$R/etc/sysctl.d"; printf 'net.ipv4.tcp_congestion_control = bbr\n' >"$R/etc/sysctl.d/99-sw-net.conf"
    un_snapshot before
    run_un uninstall --plan
    assert_rc 1
    assert_out "A version of the installer before 1.3.0"
    assert_out "/etc/swellwright-node-installer.conf"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 1
    assert_out "nothing was changed"
    [ -z "$(un_mutations)" ] || fail "uninstall of a legacy installation changed something: $(un_mutations)"
    un_snapshot after
    un_same before after
    # A later run of the installer does not make a record of what it cannot call "before".
    run_inst system
    assert_rc 0
    assert_out "left no record"
    assert_no_file "$SWS/undo/meta"
}

# Something else changed a file after the installer wrote it: the next run of the step refuses to overwrite it, and uninstall
# keeps it (partial, named) while it gives back everything else; the record stays for the next run.
t_uninstall_keeps_a_foreign_change_and_says_partial() {
    un_env
    un_snapshot before
    run_inst system
    assert_rc 0
    printf 'net.ipv4.tcp_congestion_control = cubic # local\n' >"$R/etc/sysctl.d/99-sw-net.conf"
    run_inst system
    assert_rc 1
    assert_out "changed by something else after this installation had written it"
    assert_contains "$R/etc/sysctl.d/99-sw-net.conf" "# local"
    run_un uninstall --plan
    assert_rc 0
    assert_out "stays: /etc/sysctl.d/99-sw-net.conf"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "Uninstall is partial"
    assert_contains "$R/etc/sysctl.d/99-sw-net.conf" "# local"
    assert_no_file "$R/etc/systemd/journald.conf.d/99-sw.conf"
    assert_file "$SWS/undo/meta"
    # Once the change is gone, the same command finishes.
    rm -f "$R/etc/sysctl.d/99-sw-net.conf"
    run_un uninstall --apply --non-interactive
    assert_rc 0
    un_snapshot after
    un_same before after
}

# A container named like the node that the installation did not create (another label, another ID) is not touched, and while
# it publishes the node API port, the ACL stays.
t_uninstall_does_not_touch_a_foreign_node_container() {
    un_env
    un_full
    printf 'abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234abcd1234ffffffff\n' >"$STATE/container_id"
    printf 'another-installation\n' >"$STATE/container_label"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "is not the one the installation created: not touched"
    assert_out "publishes the port"
    assert_not_called_like '^docker .* container (stop|rm) '
    assert_not_called_like '^docker .* update '
    assert_not_called_like '^iptables-restore'
    assert_file "$STATE/container"
    assert_contains "$STATE/iptables_rules" "--ctorigdstport 62050"
    # S1: the second run keeps the ACL as well (its port comes from the record, not from the saved parameters), and so does every
    # file it needs after a reboot.
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "publishes the port"
    assert_not_called_like '^iptables-restore'
    for _f in /usr/local/sbin/sw-node-api-acl.sh /etc/sw-node-api-allow.conf /etc/systemd/system/sw-node-api-acl.service \
        /etc/swellwright-node-installer.conf; do
        assert_file "$R$_f"
    done
    # A reboot: the rules are gone from the kernel, and the unit of the ACL puts them back.
    grep -vF -- '--ctorigdstport 62050' "$STATE/iptables_rules" >"$T/rules"; cp "$T/rules" "$STATE/iptables_rules"
    env -i PATH="$SUT_PATH" ${SYSTEMROOT:+"SYSTEMROOT=$SYSTEMROOT"} TMPDIR="$T/tmp" "$SHELL_UNDER_TEST" \
        "$R/usr/local/sbin/sw-node-api-acl.sh" reconcile >"$T/out" 2>"$T/err" || { cat "$T/err" >&2; fail "the ACL did not come back after a reboot"; }
    assert_contains "$STATE/iptables_rules" "--ctorigdstport 62050 --ctdir ORIGINAL -j DROP"
    # A listing that fails is no proof that nothing publishes the port.
    : >"$STATE/docker_ps_fails"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "the containers that publish it cannot be listed"
    assert_not_called_like '^iptables-restore'
    assert_file "$R/usr/local/sbin/sw-node-api-acl.sh"
}

# A record made on another server (another machine ID) or before other host keys is refused before anything changes.
t_uninstall_refuses_a_record_of_another_server() {
    un_env
    run_inst system
    assert_rc 0
    printf 'fedcba9876543210fedcba9876543210\n' >"$R/etc/machine-id"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 1
    assert_out "another server"
    [ -z "$(un_mutations)" ] || fail "a refused uninstall changed something: $(un_mutations)"
    printf '0123456789abcdef0123456789abcdef\n' >"$R/etc/machine-id"
    printf 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOTHERKEYOTHERKEYOTHERKEYOTHERKEYOTHERKEYOT root@x\n' >"$R/etc/ssh/ssh_host_ed25519_key.pub"
    run_un uninstall --apply --non-interactive
    assert_rc 1
    assert_out "SSH host key this server had when the installation began is gone or changed"
    [ -z "$(un_mutations)" ] || fail "a refused uninstall changed something: $(un_mutations)"
    assert_file "$R/etc/sysctl.d/99-sw-net.conf"
}

# R2 (Ubuntu 24.04): an image with RSA (and DSA) host keys only gets ECDSA and Ed25519 keys from the upgrade of openssh-server
# that the installation runs. Keys added so are fine; every key of the record must still be there unchanged, and the new login
# is checked against fingerprints that include the recorded ones. A record of the former format is refused, never passed.
t_uninstall_accepts_host_keys_an_upgrade_added() {
    un_env
    rm -f "$R"/etc/ssh/ssh_host_*_key.pub
    printf 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQRSAKEYRSAKEYRSAKEYRSAKEY root@node1\n' >"$R/etc/ssh/ssh_host_rsa_key.pub"
    printf 'ssh-dss AAAAB3NzaC1kc3MAAACBAODSAKEYDSAKEYDSAKEYDSAKEY root@node1\n' >"$R/etc/ssh/ssh_host_dsa_key.pub"
    run_inst system
    assert_rc 0
    printf 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYECDSAKEY root@node1\n' >"$R/etc/ssh/ssh_host_ecdsa_key.pub"
    printf 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINEWKEYNEWKEYNEWKEYNEWKEY root@node1\n' >"$R/etc/ssh/ssh_host_ed25519_key.pub"
    run_un uninstall --plan
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "plan with added host keys: exit code $RC"; }
    assert_not_out "host key"
    cp "$R/etc/ssh/ssh_host_rsa_key.pub" "$T/rsa"
    printf 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQOTHERKEY root@node1\n' >"$R/etc/ssh/ssh_host_rsa_key.pub"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 1
    assert_out "SSH host key this server had when the installation began is gone or changed"
    [ -z "$(un_mutations)" ] || fail "a refused uninstall changed something: $(un_mutations)"
    rm -f "$R/etc/ssh/ssh_host_rsa_key.pub"
    run_un uninstall --apply --non-interactive
    assert_rc 1
    assert_out "SSH host key this server had when the installation began is gone or changed"
    cp "$T/rsa" "$R/etc/ssh/ssh_host_rsa_key.pub"
    sed 's/^format .*/format 1/' "$SWS/undo/meta" >"$T/meta"; cp "$T/meta" "$SWS/undo/meta"
    run_un uninstall --plan
    assert_rc 1
    assert_out "another format"
    sed 's/^format .*/format 2/' "$SWS/undo/meta" >"$T/meta"; cp "$T/meta" "$SWS/undo/meta"
    run_un uninstall --apply --non-interactive
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "apply with added host keys: exit code $RC"; }
}

# ---------------------------------------------------------------- interruptions, a full disk, a stopped Docker

# A full disk while the record is made: the run stops before its first change; the next run makes the record again.
t_uninstall_record_on_a_full_disk_stops_before_any_change() {
    un_env
    un_snapshot before
    fail_on 'sync'
    run_inst system
    assert_rc 1
    assert_out "Could not"
    assert_no_file "$R/etc/sysctl.d/99-sw-net.conf"
    assert_no_file "$SWS/undo/meta"
    assert_not_called_like '^sysctl -q -w|^systemctl (start|restart)'
    : >"$STATE/fail"
    run_inst system
    assert_rc 0
    assert_file "$SWS/undo/meta"
    run_un uninstall --apply --non-interactive
    assert_rc 0
    un_snapshot after
    un_same before after
}

# A run killed at a line of the record (the line is on disk, its change has not happened; everything before it has): uninstall
# gives back the server, and an interrupted run that is run again completes and can be undone as well.
t_uninstall_after_a_killed_installation_restores_the_server() {
    un_env
    for _budget in 40 75; do
        # After an uninstall Docker is installed and stopped: the operator starts it before installing again (README), and that is
        # the server before the next installation.
        un_start_docker
        un_snapshot "before$_budget"
        printf '%s\n' "$_budget" >"$STATE/sync_budget"; : >"$STATE/sync_budget_kill"
        run_inst full $NODE_ARGS CERTSYNC_PUBKEY="$KEY1"
        [ "$RC" -ge 128 ] || { cat "$T/err" >&2; fail "the run was not killed at sync $_budget (exit code $RC)"; }
        rm -f "$STATE/sync_budget" "$STATE/sync_budget_kill"
        assert_file "$SWS/undo/meta"
        run_un uninstall --apply --non-interactive
        [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "uninstall after a run killed at sync $_budget: exit code $RC"; }
        un_snapshot "after$_budget"
        un_same "before$_budget" "after$_budget"
    done
    un_start_docker
    un_snapshot before60
    printf '60\n' >"$STATE/sync_budget"; : >"$STATE/sync_budget_kill"
    run_inst full $NODE_ARGS CERTSYNC_PUBKEY="$KEY1"
    [ "$RC" -ge 128 ] || { cat "$T/err" >&2; fail "the run was not killed at sync 60 (exit code $RC)"; }
    rm -f "$STATE/sync_budget" "$STATE/sync_budget_kill"
    un_full
    run_un uninstall --apply --non-interactive
    assert_rc 0
    un_snapshot again
    un_same before60 again
}

# Docker is stopped: the node can no longer start (its unit goes first), but its container cannot be checked, so uninstall stops
# with the ACL in place; meanwhile no installing step runs; once Docker runs, the same command goes on and finishes.
t_uninstall_with_docker_stopped_stops_before_the_acl_and_resumes() {
    un_env
    un_snapshot before
    un_full
    : >"$STATE/docker_inactive"
    run_un uninstall --plan
    assert_rc 1
    assert_out "docker.service is not active"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 1
    assert_out "docker.service is not active"
    assert_called 'systemctl disable sw-node.service'
    assert_no_file "$R/etc/systemd/system/sw-node.service"
    assert_not_called_like '^iptables-restore'
    assert_contains "$STATE/iptables_rules" "--ctorigdstport 62050"
    assert_file "$SWS/undo/uninstalling"
    run_inst system
    assert_rc 1
    assert_out "being removed"
    rm -f "$STATE/docker_inactive"
    run_un uninstall --apply --non-interactive
    assert_rc 0
    un_snapshot after
    un_same before after
}

# ---------------------------------------------------------------- the access

# The ssh step closed root login: uninstall puts the SSH configuration back under the rollback timer and waits for a new login
# of root with the password from another computer, read from the journal of sshd; a flag alone or the old session is not
# enough. The administrator the installation did not create stays.
t_uninstall_of_the_ssh_step_waits_for_a_new_login() {
    un_env
    add_admin admin
    un_snapshot before
    run_ssh_confirmed root NEW_USER=admin NEW_USER_PUBKEY="$KEY1"
    assert_rc 0
    assert_file "$R/etc/ssh/sshd_config.d/00-sw-hardening.conf"
    run_un uninstall --plan
    assert_rc 0
    assert_out "rollback timer"
    run_un uninstall --apply --non-interactive
    assert_rc 3
    assert_out "a new login has to show it"
    assert_no_file "$R/etc/ssh/sshd_config.d/00-sw-hardening.conf"
    assert_file "$R/etc/systemd/system/sw-ssh-rollback.timer"
    assert_file "$SWS/undo/meta"
    # The flag without a login, or a login of the session that is not this one, shows nothing: the timer stays.
    run_un uninstall --apply --access-confirmed
    assert_rc 3
    assert_out "does not run in an SSH session"
    UN_CONN="198.51.100.7 50022 192.0.2.10 22"
    run_un uninstall --apply --access-confirmed
    assert_rc 3
    assert_out "shows no such login"
    printf 'Accepted password for root from 127.0.0.1 port 50022 ssh2\nAccepted publickey for root from 198.51.100.7 port 50022 ssh2\n' >>"$STATE/journal_sshd"
    UN_CONN="127.0.0.1 50022 127.0.0.1 22"
    run_un uninstall --apply --access-confirmed
    assert_rc 3
    UN_CONN="198.51.100.7 50022 192.0.2.10 22"
    run_un uninstall --apply --access-confirmed
    assert_rc 3
    assert_file "$R/etc/systemd/system/sw-ssh-rollback.timer"
    un_login
    run_un uninstall --apply --access-confirmed
    assert_rc 0
    assert_out "The new login is shown"
    UN_CONN=
    assert_no_file "$R/etc/systemd/system/sw-ssh-rollback.timer"
    un_snapshot after
    un_same before after
}

# No new login in time: the timer brings the access of before the uninstall back; uninstall --apply then changes it again, and
# finishes once a new login shows it.
t_uninstall_without_a_new_login_gets_the_access_back() {
    un_env
    add_admin admin
    un_snapshot before
    run_ssh_confirmed root NEW_USER=admin NEW_USER_PUBKEY="$KEY1"
    assert_rc 0
    run_un uninstall --apply --non-interactive
    assert_rc 3
    assert_no_file "$R/etc/ssh/sshd_config.d/00-sw-hardening.conf"
    # The timer fires.
    un_fire_rollback
    assert_line "$R/etc/ssh/sshd_config.d/00-sw-hardening.conf" "PermitRootLogin no"
    run_un uninstall --apply --non-interactive
    assert_rc 3
    assert_out "brought the access of before the uninstall back"
    assert_no_file "$R/etc/ssh/sshd_config.d/00-sw-hardening.conf"
    un_login
    run_un uninstall --apply --access-confirmed
    assert_rc 0
    UN_CONN=
    un_snapshot after
    un_same before after
}

# An account the installation created goes (its keys after the access is shown), and its password was set by the installer
# only because it created it; an existing account without a password does not get one.
t_uninstall_removes_the_administrator_it_created() {
    un_env
    add_admin admin
    un_snapshot before
    run_ssh_confirmed all NEW_USER=admin2 NEW_USER_PUBKEY="$KEY1" NEW_USER_PASSWORD=SENTINELadminPASSWORD9
    assert_rc 0
    grep -qx admin2 "$STATE/users" || fail "admin2 was not created"
    ! grep -rqF SENTINELadminPASSWORD9 "$SWS/undo" || fail "the record holds the password"
    run_un uninstall --apply --non-interactive
    assert_rc 3
    assert_file "$R/home/admin2/.ssh/authorized_keys"
    un_login
    run_un uninstall --apply --access-confirmed
    assert_rc 0
    UN_CONN=
    assert_called 'userdel admin2'
    assert_not_called 'userdel admin'
    assert_no_secret SENTINELadminPASSWORD9
    un_snapshot after
    un_same before after
}

# One SSH file the installation wrote was changed by something else: the access stays whole (no other SSH file goes back, no
# rollback timer, no restart of sshd), the result is partial, and the keys of the administrator stay with it.
t_uninstall_keeps_the_whole_access_when_one_ssh_file_is_foreign() {
    un_env
    add_admin admin
    run_ssh_confirmed root NEW_USER=admin NEW_USER_PUBKEY="$KEY1" SSH_DISABLE_PASSWORD=yes
    assert_rc 0
    assert_file "$R/etc/ssh/sshd_config.d/01-sw-keys-only.conf"
    printf 'PermitRootLogin no # local\n' >"$R/etc/ssh/sshd_config.d/00-sw-hardening.conf"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "the access (SSH and UFW) stays as it is"
    assert_contains "$R/etc/ssh/sshd_config.d/00-sw-hardening.conf" "# local"
    assert_file "$R/etc/ssh/sshd_config.d/01-sw-keys-only.conf"
    assert_no_file "$R/etc/systemd/system/sw-ssh-rollback.timer"
    assert_not_called_like '^systemctl (restart|reload) (ssh|sshd)'
    assert_file "$SWS/undo/meta"
}

# S2: UFW the installation switched on goes off before its rules go, and no rule goes while it is not shown to be off (the
# rules for SSH would close new logins). A rule somebody added after UFW was switched on keeps UFW on.
t_uninstall_deletes_no_ufw_rule_until_ufw_is_off() {
    un_env
    un_full
    fail_on 'ufw disable'
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "UFW off (it was off before the installation): failed"
    assert_not_called_like '^ufw delete'
    assert_line "$STATE/ufw_added" "ufw allow 22/tcp"
    : >"$STATE/fail"
    printf 'ufw allow 8080/tcp\n' >>"$STATE/ufw_added"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "UFW stays on (the installation switched it on): it keeps closed what came after it: rule ufw allow 8080/tcp"
    assert_not_called 'ufw disable'
    assert_not_called_like '^ufw delete'
    # Once that rule is gone, UFW goes off, then its rules; not while ufw status fails (an error is no proof that it is off).
    grep -vxF 'ufw allow 8080/tcp' "$STATE/ufw_added" >"$T/ufw"; cp "$T/ufw" "$STATE/ufw_added"
    : >"$STATE/ufw_status_fails"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "ufw status cannot be read, so it is not shown to be off"
    assert_not_called_like '^ufw (delete|disable)'
    rm -f "$STATE/ufw_status_fails"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 0
    assert_order_like '^ufw disable$' '^ufw delete allow 22/tcp$'
}

# S3: when the access stays (one SSH file the installation wrote was changed by something else), the keys and the sudo
# membership the installation gave an account that was there before stay too: they may be the only administrative login.
t_uninstall_keeps_the_key_and_sudo_of_an_existing_account_when_the_access_stays() {
    un_env
    add_admin admin
    echo admin2 >>"$STATE/users"; echo admin2 >>"$STATE/haspw"
    mkdir -p "$R/home/admin2"; chmod 755 "$R/home/admin2"
    run_ssh_confirmed all NEW_USER=admin2 NEW_USER_PUBKEY="$KEY2"
    assert_rc 0
    grep -qx admin2 "$STATE/sudo_members" || fail "admin2 was not added to sudo"
    assert_contains "$R/home/admin2/.ssh/authorized_keys" "$KEY2"
    printf 'PermitRootLogin no # local\n' >"$R/etc/ssh/sshd_config.d/00-sw-hardening.conf"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "the access (SSH and UFW) stays as it is"
    grep -qx admin2 "$STATE/sudo_members" || fail "admin2 lost sudo although the access stays"
    assert_contains "$R/home/admin2/.ssh/authorized_keys" "$KEY2"
    assert_not_called_like '^(gpasswd|userdel)'
}

# S4: the mode and owner of a directory that was there (~/.ssh of an account that was there) go back only on that directory: one
# that was replaced meanwhile (or a link) is not changed, by root, through its path.
t_uninstall_changes_back_only_the_directory_it_changed() {
    mkdir "$T/modes"; chmod 700 "$T/modes"
    [ "$(stat -c %a "$T/modes")" = 700 ] || skip "this file system does not keep the mode of a directory"
    un_env
    echo admin2 >>"$STATE/users"; echo admin2 >>"$STATE/haspw"
    mkdir -p "$R/home/admin2/.ssh"; chmod 755 "$R/home/admin2" "$R/home/admin2/.ssh"
    run_inst ssh SSH_PHASE=user NEW_USER=admin2 NEW_USER_PUBKEY="$KEY2"
    assert_rc 0
    [ "$(stat -c %a "$R/home/admin2/.ssh")" = 700 ] || fail "the installer did not change the mode of ~/.ssh"
    mv "$R/home/admin2/.ssh" "$T/old-ssh"; mkdir "$R/home/admin2/.ssh"; chmod 700 "$R/home/admin2/.ssh"
    cp "$T/old-ssh/authorized_keys" "$R/home/admin2/.ssh/"
    : >"$STUB_LOG"
    # The sudo membership the installation gave goes: a new login shows the access of before first (R3).
    run_un uninstall --apply --non-interactive
    assert_rc 3
    un_login
    run_un uninstall --apply --access-confirmed
    UN_CONN=
    assert_rc 4
    assert_out "/home/admin2/.ssh: not the directory whose mode and owner the installation changed"
    [ "$(stat -c %a "$R/home/admin2/.ssh")" = 700 ] || fail "uninstall changed the mode of a directory it did not change"
    assert_not_called_like "^chown .*/home/admin2/\\.ssh"
}

# S5: the state of a service before the installation is no proof that the installation set it up: nginx installed later for
# something else, after an installation that only ran system, is not stopped or disabled.
t_uninstall_leaves_a_service_the_installation_did_not_set_up() {
    un_env
    run_inst system
    assert_rc 0
    have nginx
    printf 'nginx\n' >>"$STATE/active_units"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 0
    assert_out "nginx.service: the installation did not set it up"
    assert_not_called_like '^systemctl (stop|disable) nginx'
    grep -qx nginx "$STATE/active_units" || fail "uninstall stopped nginx"
}

# S6: full and ssh, then uninstall: the first run removes the node and the Docker it brought and waits for a new login; the run
# that confirms it does not need Docker again (the record says the node is gone) and finishes, without a start of Docker.
t_uninstall_after_full_and_ssh_finishes_with_the_new_login() {
    un_env
    add_admin admin
    un_snapshot before
    un_full
    run_ssh_confirmed root NEW_USER=admin NEW_USER_PUBKEY="$KEY1"
    assert_rc 0
    run_un uninstall --apply --non-interactive
    assert_rc 3
    assert_file "$STATE/docker_inactive"
    un_login
    : >"$STUB_LOG"
    run_un uninstall --apply --access-confirmed
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "the confirming run: exit code $RC"; }
    UN_CONN=
    assert_out "were removed by an earlier run of this uninstall"
    assert_not_called 'systemctl start docker.service'
    un_snapshot after
    un_same before after
}

# S7: an apt source of a private mirror with credentials in its address is neither replaced nor copied (record, backup): the
# step stops before anything changes.
t_docker_refuses_an_apt_source_with_credentials_before_any_change() {
    un_env
    mkdir -p "$R/etc/apt/sources.list.d"
    # The address is put together, so that no line of this file reads as an e-mail address.
    printf 'deb https://%s@%s/docker noble stable\n' mirroruser:SENTINELmirrorPW7 mirror.example.com >"$R/etc/apt/sources.list.d/docker.list"
    cp "$R/etc/apt/sources.list.d/docker.list" "$T/list-before"
    : >"$STUB_LOG"
    run_inst docker
    assert_rc 1
    cmp -s "$T/list-before" "$R/etc/apt/sources.list.d/docker.list" || fail "the source with credentials was changed"
    ! grep -rqF SENTINELmirrorPW7 "$SWS" || fail "the installer state holds the credential"
    for _b in "$R"/etc/apt/sources.list.d/docker.list.bak.*; do [ ! -e "$_b" ] || fail "a backup of the source was made: $_b"; done
    assert_no_file "$R/etc/apt/keyrings/docker.asc"
    assert_not_called_like '^apt-get (install|update)'
    assert_contains "$R/var/log/swellwright-node-installer.log" "holds an address with credentials"
}

# F4: ufw allow would replace a limit (or deny, reject) rule for the same traffic, which uninstall could not give back: the step
# stops before it.
t_firewall_refuses_to_replace_a_limit_rule() {
    un_env
    have ufw
    printf 'Added user rules (see ufw status for running firewall):\nufw limit 22/tcp\n' >"$STATE/ufw_added"
    : >"$STUB_LOG"
    run_inst firewall PANEL_ALLOW_IP=192.0.2.20
    assert_rc 1
    assert_out "which ufw allow would replace"
    assert_not_called 'ufw allow 22/tcp'
    assert_not_called_like '^ufw --force enable'
    assert_line "$STATE/ufw_added" "ufw limit 22/tcp"
    # Rules that cannot be read show no such thing either.
    : >"$STATE/ufw_added"; : >"$STATE/ufw_show_fails"
    : >"$STUB_LOG"
    run_inst firewall PANEL_ALLOW_IP=192.0.2.20
    assert_rc 1
    assert_out "Cannot read the rules of UFW (ufw show added)"
    assert_not_called_like '^ufw (allow|--force)'
}

# F5: the files of a service that ran before go back and the service must take them; when that fails (or the run is killed
# between the two), the next run restarts it although no file changes any more, and only then says the server is as before.
t_uninstall_restarts_a_service_on_the_rerun_after_its_files_went_back() {
    un_env
    have fail2ban-client
    printf 'fail2ban\n' >>"$STATE/active_units"
    run_inst fail2ban PANEL_ALLOW_IP=192.0.2.20
    assert_rc 0
    assert_file "$R/etc/fail2ban/jail.d/sw-sshd.local"
    fail_on 'systemctl restart fail2ban.service'
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_no_file "$R/etc/fail2ban/jail.d/sw-sshd.local"
    : >"$STATE/fail"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 0
    assert_called 'systemctl restart fail2ban.service'
}

# F6: the host name step leaves the pretty host name untouched (set-hostname without a selection changes it); --plan names the journal archives that
# the size limit of the system step may have removed (a declared loss).
t_hostname_keeps_the_pretty_name_and_plan_names_the_journal_loss() {
    un_env
    printf 'Edge node in Frankfurt\n' >"$STATE/pretty_hostname"
    run_inst hostname NODE_DOMAIN=node1.example.com NODE_IP=192.0.2.10
    assert_rc 0
    assert_line "$STATE/pretty_hostname" "Edge node in Frankfurt"
    run_inst system
    assert_rc 0
    run_un uninstall --plan
    assert_rc 0
    assert_out "journal archives that journald removed under the size limit of the installation"
}

# F8: /opt/certs that was there with a certificate pair in it, before this installation first set it up, is not given to the
# receiver. A rerun after deliveries, and an installation of an earlier version (no record), go on as before.
t_certsync_refuses_a_certificate_directory_of_somebody_else() {
    un_env
    mkdir -p "$R/opt/certs"; printf 'CERT\n' >"$R/opt/certs/fullchain.pem"; printf 'KEY\n' >"$R/opt/certs/privkey.pem"
    : >"$STUB_LOG"
    run_inst certsync NODE_DOMAIN=node1.example.com CERTSYNC_PUBKEY="$KEY1"
    assert_rc 1
    assert_out "/opt/certs was there before this installation and holds files"
    assert_not_called_like '^chown certsync'
    assert_not_called_like '^useradd'
    # A rerun of this installation after a delivery goes on.
    rm -rf "$R/opt/certs"
    run_inst certsync NODE_DOMAIN=node1.example.com CERTSYNC_PUBKEY="$KEY1"
    assert_rc 0
    printf 'CERT\n' >"$R/opt/certs/fullchain.pem"; printf 'KEY\n' >"$R/opt/certs/privkey.pem"
    run_inst certsync NODE_DOMAIN=node1.example.com CERTSYNC_PUBKEY="$KEY1"
    assert_rc 0
}
# F8, the other side: a server an earlier version set up, whose receiver already gets its deliveries there, upgrades in place.
t_certsync_rerun_of_an_earlier_installation_keeps_working() {
    un_env
    legacy_server
    run_inst certsync NODE_DOMAIN=node1.example.com CERTSYNC_PUBKEY="$KEY1"
    assert_rc 0
    printf 'CERT\n' >"$R/opt/certs/fullchain.pem"; printf 'KEY\n' >"$R/opt/certs/privkey.pem"
    run_inst certsync NODE_DOMAIN=node1.example.com CERTSYNC_PUBKEY="$KEY1"
    assert_rc 0
    assert_no_file "$SWS/undo/meta"
}

# F9: a run killed between an effect and its line. The receiver account without the line of its user ID is the installation's
# only by the mark of this installation in its comment (a rerun goes on, uninstall removes it). The node network without a
# container is named, not touched, and the result is not "as before" (a name or a Compose label is no identity). An apt
# command that was interrupted before it changed anything leaves no "partial"; one that changed something is named.
t_uninstall_after_a_kill_between_an_effect_and_its_line() {
    un_env
    run_inst certsync NODE_DOMAIN=node1.example.com CERTSYNC_PUBKEY="$KEY1"
    assert_rc 0
    grep -q '^uid certsync ' "$SWS/undo/log" || fail "the user ID of the receiver is not recorded"
    grep -v '^uid certsync ' "$SWS/undo/log" >"$T/log"; cp "$T/log" "$SWS/undo/log"
    run_inst certsync NODE_DOMAIN=node1.example.com CERTSYNC_PUBKEY="$KEY1"
    assert_rc 0
    grep -q '^uid certsync ' "$SWS/undo/log" || fail "the rerun did not record the user ID of the marked account"
    grep -v '^uid certsync ' "$SWS/undo/log" >"$T/log"; cp "$T/log" "$SWS/undo/log"
    have docker
    printf 'create remnanode .\nnetcreate remnanode_default .\n' >>"$SWS/undo/log"
    : >"$STATE/network_exists"
    mkdir -p "$R/etc/apt/sources.list.d"
    [ -z "$(ls -A "$R/etc/apt/sources.list.d")" ] || fail "the fixture has apt sources already"
    printf 'p *vbernat*haproxy*\nd - /etc/apt/sources.list.d\n' >"$SWS/undo/data/w.killed"
    printf 'watch ppa w.killed .\n' >>"$SWS/undo/log"
    run_un uninstall --plan
    assert_out "an interrupted run of the installation may have created it"
    assert_not_out "was interrupted"
    printf 'deb http://ppa.invalid/ noble main\n' >"$R/etc/apt/sources.list.d/vbernat-haproxy.list"
    run_un uninstall --plan
    assert_out "an apt command of the installation (ppa) was interrupted"
    rm -f "$R/etc/apt/sources.list.d/vbernat-haproxy.list"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_called 'userdel certsync'
    assert_not_called_like 'network rm'
    assert_file "$STATE/network_exists"
    rm -f "$STATE/network_exists"
    run_un uninstall --apply --non-interactive
    assert_rc 0
}
# F9, the other side: an account of the same name without the mark (somebody made it after the run was killed) is not taken.
t_uninstall_does_not_take_an_unmarked_account_after_a_kill() {
    un_env
    run_inst certsync NODE_DOMAIN=node1.example.com CERTSYNC_PUBKEY="$KEY1"
    assert_rc 0
    grep -v '^uid certsync ' "$SWS/undo/log" >"$T/log"; cp "$T/log" "$SWS/undo/log"
    : >"$STATE/gecos_certsync"
    run_inst certsync NODE_DOMAIN=node1.example.com CERTSYNC_PUBKEY="$KEY1"
    assert_rc 1
    assert_out "cannot be shown to be the one this installation created"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_not_called_like '^userdel'
    assert_out "not shown to be the one the installation created"
}

# F10: on a server without a record and without a receipt (never installed, or an installation whose traces are not known)
# uninstall cannot show that the server is as before: exit code 1, and nothing is written (no journal, no state, no lock).
t_uninstall_without_a_record_or_a_receipt_fails_and_writes_nothing() {
    un_env
    un_snapshot before
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 1
    assert_out "No record of an installation by this installer"
    assert_no_file "$R/var/log/swellwright-node-installer.log"
    assert_no_file "$SWS"
    assert_no_file "$R/run/swellwright-node-installer.lock"
    [ -z "$(un_mutations)" ] || fail "uninstall changed something: $(un_mutations)"
    run_un uninstall --plan
    assert_rc 1
    un_snapshot after
    un_same before after
}
# S5, the other side: a step that stopped before it changed its service (HAProxy in use with a configuration of somebody else)
# leaves that service somebody else's: uninstall neither stops, disables nor reloads it.
t_uninstall_leaves_a_service_whose_step_stopped_before_any_change() {
    un_env
    have haproxy
    printf 'haproxy\n' >>"$STATE/active_units"
    mkdir -p "$R/etc/haproxy"; printf 'global\n# somebody else\n' >"$R/etc/haproxy/haproxy.cfg"
    run_inst haproxy NODE_DOMAIN=node1.example.com NODE_IP=192.0.2.10 HAPROXY_SOURCE=distro
    assert_rc 1
    assert_out "the installer does not replace it"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 0
    assert_out "haproxy.service: the installation did not set it up"
    assert_not_called_like '^systemctl (stop|disable|restart|reload) haproxy'
    assert_line "$R/etc/haproxy/haproxy.cfg" "# somebody else"
}
# S5: Docker that the installation set up does not stop while it has a container that is not the installer's, nor while its
# containers cannot be listed; once neither holds, it goes back to not running.
t_uninstall_keeps_docker_running_with_a_container_of_somebody_else() {
    un_env
    run_inst docker
    assert_rc 0
    printf 'feedfacefeedfacefeedfacefeedfacefeedfacefeedfacefeedfacefeedface\n' >"$STATE/foreign_containers"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "it has containers that are not the installer's"
    assert_not_called_like '^systemctl (stop|disable) docker'
    rm -f "$STATE/foreign_containers"; : >"$STATE/docker_ps_all_fails"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "its containers cannot be listed"
    assert_not_called_like '^systemctl (stop|disable) docker'
    rm -f "$STATE/docker_ps_all_fails"
    run_un uninstall --apply --non-interactive
    assert_rc 0
    assert_called_like '^systemctl (stop|disable) docker'
}
# S1: a container of somebody else whose host port is the node API port (inside it listens on another one) keeps the ACL: the
# publish= filter of Docker matches the port inside a container and would not have found it. Once it is gone, the ACL goes.
t_uninstall_keeps_the_acl_while_another_container_publishes_its_host_port() {
    un_env
    un_full
    _fc=feedfacefeedfacefeedfacefeedfacefeedfacefeedfacefeedfacefeedface
    printf '%s\n' "$_fc" >"$STATE/foreign_containers"
    printf '8080/tcp|0.0.0.0|62050\n' >"$STATE/bindings_$_fc"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "a container that is not the installer's publishes the port"
    assert_not_called_like '^iptables-restore'
    assert_contains "$STATE/iptables_rules" "--ctorigdstport 62050"
    rm -f "$STATE/foreign_containers"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 0
    assert_called_like '^iptables-restore'
    assert_not_contains "$STATE/iptables_rules" "--ctorigdstport 62050"
}
# Compatibility with the release before: the exact bytes of 1.2.0 (from the history of the repository, checked against
# releases.json) set up a server; 1.3.0 then runs over it in place (full again after a delivery of the certificate, then the
# certsync step alone), starts no record there, and uninstall refuses it without a change.
t_upgrade_in_place_from_the_released_1_2_0() {
    command -v git >/dev/null 2>&1 || skip "git is not installed"
    _old=$T/install-1.2.0.sh
    git -C "$REPO" show 8fb1f8b90d7a6940af09ff0688c4f8fb95578e75:artifacts/node-installer/install.sh >"$_old" 2>/dev/null ||
        skip "the history of the repository is not there (a shallow clone)"
    _want=$(sed -n '/"1\.2\.0"/,/}/s/.*"sha256": "\([0-9a-f]*\)".*/\1/p' "$REPO/artifacts/node-installer/releases.json")
    [ -n "$_want" ] && [ "$(sha256sum "$_old" | cut -d' ' -f1)" = "$_want" ] || fail "the bytes of 1.2.0 are not the released ones"
    un_env
    _new=$INSTALLER
    INSTALLER=$_old
    run_inst full $NODE_ARGS CERTSYNC_PUBKEY="$KEY1"
    [ "$RC" = 0 ] || { tail -n 20 "$T/out" "$T/err" >&2; fail "1.2.0 full: exit code $RC"; }
    INSTALLER=$_new
    printf 'CERT\n' >"$R/opt/certs/fullchain.pem"; printf 'KEY\n' >"$R/opt/certs/privkey.pem"
    run_inst full $NODE_ARGS CERTSYNC_PUBKEY="$KEY1"
    [ "$RC" = 0 ] || { tail -n 20 "$T/out" "$T/err" >&2; fail "1.3.0 full over 1.2.0: exit code $RC"; }
    assert_out "An older version of the installer worked on this server"
    assert_no_file "$SWS/undo/meta"
    run_inst certsync NODE_DOMAIN=node1.example.com CERTSYNC_PUBKEY="$KEY1"
    assert_rc 0
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 1
    assert_out "before 1.3.0 worked on this server"
    [ -z "$(un_mutations)" ] || fail "uninstall changed something: $(un_mutations)"
}
# ---------------------------------------------------------------- the last review round of D5

# T4: full without the optional key of the receiver (the temporary pair goes into /opt/certs, which the installation made),
# then full with it: the second run takes /opt/certs as the installation's, and uninstall gives the server back. Also when
# /opt/certs was there, empty, before the installation.
t_full_first_without_the_certsync_key_then_with_it() {
    un_env
    un_snapshot before
    run_inst full $NODE_ARGS
    [ "$RC" = 0 ] || { tail -n 20 "$T/out" "$T/err" >&2; fail "full without the key: exit code $RC"; }
    assert_file "$R/opt/certs/private.key"
    run_inst full $NODE_ARGS CERTSYNC_PUBKEY="$KEY1"
    [ "$RC" = 0 ] || { tail -n 20 "$T/out" "$T/err" >&2; fail "full with the key: exit code $RC"; }
    assert_line "$R/home/certsync/.ssh/authorized_keys" "command=\"rrsync /opt/certs/\",restrict $KEY1"
    printf 'always\n' >"$STATE/restart_policy"
    run_un uninstall --apply --non-interactive
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "uninstall: exit code $RC"; }
    assert_no_file "$R/opt/certs"
    un_snapshot after
    un_same before after
}
t_full_without_the_certsync_key_then_with_it_in_an_empty_certificate_directory() {
    un_env
    mkdir -p "$R/opt/certs"
    run_inst full $NODE_ARGS
    [ "$RC" = 0 ] || { tail -n 20 "$T/out" "$T/err" >&2; fail "full without the key: exit code $RC"; }
    run_inst full $NODE_ARGS CERTSYNC_PUBKEY="$KEY1"
    [ "$RC" = 0 ] || { tail -n 20 "$T/out" "$T/err" >&2; fail "full with the key: exit code $RC"; }
    assert_line "$R/home/certsync/.ssh/authorized_keys" "command=\"rrsync /opt/certs/\",restrict $KEY1"
}
# T4 on a server of the released 1.2.0: full without the key by 1.2.0, then full with it by this version, twice.
t_full_without_the_certsync_key_by_1_2_0_then_with_it() {
    command -v git >/dev/null 2>&1 || skip "git is not installed"
    _old=$T/install-1.2.0.sh
    git -C "$REPO" show 8fb1f8b90d7a6940af09ff0688c4f8fb95578e75:artifacts/node-installer/install.sh >"$_old" 2>/dev/null ||
        skip "the history of the repository is not there (a shallow clone)"
    _want=$(sed -n '/"1\.2\.0"/,/}/s/.*"sha256": "\([0-9a-f]*\)".*/\1/p' "$REPO/artifacts/node-installer/releases.json")
    [ -n "$_want" ] && [ "$(sha256sum "$_old" | cut -d' ' -f1)" = "$_want" ] || fail "the bytes of 1.2.0 are not the released ones"
    un_env
    _new=$INSTALLER
    INSTALLER=$_old
    run_inst full $NODE_ARGS
    INSTALLER=$_new
    [ "$RC" = 0 ] || { tail -n 20 "$T/out" "$T/err" >&2; fail "1.2.0 full without the key: exit code $RC"; }
    assert_file "$R/opt/certs/private.key"
    run_inst full $NODE_ARGS CERTSYNC_PUBKEY="$KEY1"
    [ "$RC" = 0 ] || { tail -n 20 "$T/out" "$T/err" >&2; fail "1.3.0 full with the key over 1.2.0: exit code $RC"; }
    assert_line "$R/home/certsync/.ssh/authorized_keys" "command=\"rrsync /opt/certs/\",restrict $KEY1"
    run_inst full $NODE_ARGS CERTSYNC_PUBKEY="$KEY1"
    assert_rc 0
}

# R1: the ACL of a separate apiacl step (a rule, no container of the installation) stays while the docker command is missing:
# nothing then shows that Docker publishes nothing on the port. Its rules, unit, helper and configuration stay.
t_uninstall_keeps_the_acl_without_the_docker_command() {
    un_env
    have docker
    run_inst apiacl PANEL_ALLOW_IP=192.0.2.20
    assert_rc 0
    grep -q '^rule ' "$SWS/undo/log" || fail "no rule of the ACL is recorded"
    ! grep -q '^create ' "$SWS/undo/log" || fail "the fixture has a container of the installation"
    remove_cmd docker
    for _state in running stopped; do
        [ "$_state" = running ] || : >"$STATE/docker_inactive"
        : >"$STUB_LOG"
        run_un uninstall --apply --non-interactive
        [ "$RC" = 4 ] || { cat "$T/out" "$T/err" >&2; fail "docker $_state: exit code $RC, expected 4"; }
        assert_out "the docker command is missing"
        assert_not_called_like '^iptables-restore'
        assert_contains "$STATE/iptables_rules" "-j DROP"
        assert_file "$R/etc/systemd/system/sw-node-api-acl.service"
        assert_file "$R/usr/local/sbin/sw-node-api-acl.sh"
        assert_not_called_like '^systemctl (stop|disable) sw-node-api-acl'
    done
}

# R2: ufw status that fails is no proof that UFW is off: the step changes no rule of UFW and records nothing.
t_firewall_does_not_take_a_failing_ufw_status_for_off() {
    un_env
    have ufw
    : >"$STATE/ufw_status_fails"
    : >"$STUB_LOG"
    run_inst firewall PANEL_ALLOW_IP=192.0.2.20
    assert_rc 1
    assert_out "Cannot read the state of UFW"
    assert_not_called_like '^ufw (allow|delete|--force)'
    ! grep -q '^ufwon ' "$SWS/undo/log" 2>/dev/null || fail "UFW is recorded as off"
}
# R2: UFW that the installation switched on stays on while it keeps closed a UDP port that listens since, or a TCP port that
# listens since on another address than before.
un_ufw_new_listener() {
    _new=$1
    un_env
    have ufw
    printf 'State Recv-Q Send-Q Local Address:Port Peer Address:Port\nLISTEN 0 4096 0.0.0.0:22 0.0.0.0:*\nLISTEN 0 4096 10.0.0.5:9000 0.0.0.0:*\n' >"$STATE/ss"
    run_inst firewall PANEL_ALLOW_IP=192.0.2.20
    assert_rc 0
    grep -q '^ufwon ' "$SWS/undo/log" || fail "UFW is not recorded as switched on by the installation"
    case $_new in
        udp) printf 'State Recv-Q Send-Q Local Address:Port Peer Address:Port\nUNCONN 0 0 0.0.0.0:51820 0.0.0.0:*\n' >"$STATE/ss_udp" ;;
        address) printf 'LISTEN 0 4096 0.0.0.0:9000 0.0.0.0:*\n' >>"$STATE/ss" ;;
    esac
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    [ "$RC" = 4 ] || { cat "$T/out" "$T/err" >&2; fail "$_new: exit code $RC, expected 4"; }
    assert_not_called 'ufw disable'
    assert_line "$STATE/ufw_status" "Status: active"
}
t_uninstall_keeps_ufw_on_for_a_new_udp_listener() { un_ufw_new_listener udp; }
t_uninstall_keeps_ufw_on_for_a_listener_on_a_new_address() { un_ufw_new_listener address; }

# R3: after SSH_PHASE=user (sshd itself is not changed) the account the installation created goes only once a new login of
# root shows the access of before: root may have been closed by another drop-in meanwhile. A run without it, or from another
# session, keeps the account.
t_uninstall_of_the_user_phase_waits_for_a_new_login() {
    un_env
    run_inst ssh SSH_PHASE=user NEW_USER=admin2 NEW_USER_PUBKEY="$KEY2" NEW_USER_PASSWORD=SENTINELadminPASSWORD9
    assert_rc 0
    grep -qx admin2 "$STATE/users" || fail "admin2 was not created"
    run_un uninstall --plan
    assert_rc 0
    assert_out "a new login of root has to show the access of before the installation"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 3
    assert_not_called_like '^(userdel|gpasswd)'
    grep -qx admin2 "$STATE/users" || fail "admin2 went without a new login"
    assert_file "$R/home/admin2/.ssh/authorized_keys"
    un_login
    UN_CONN="198.51.100.7 50099 192.0.2.10 22"
    run_un uninstall --apply --access-confirmed
    assert_rc 3
    assert_not_called_like '^(userdel|gpasswd)'
    un_login
    run_un uninstall --apply --access-confirmed
    UN_CONN=
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "the confirming run: exit code $RC"; }
    assert_called 'userdel admin2'
    assert_no_secret SENTINELadminPASSWORD9
}
# R3: the access that stays (an SSH file of the installation changed by somebody else) keeps the mode and owner of the way to
# its keys (~/.ssh). A changed key file alone is no such conflict: the access is not kept for it.
t_uninstall_keeps_the_mode_of_ssh_while_the_access_stays() {
    mkdir "$T/modes"; chmod 700 "$T/modes"
    [ "$(stat -c %a "$T/modes")" = 700 ] || skip "this file system does not keep the mode of a directory"
    un_env
    add_admin admin
    echo admin2 >>"$STATE/users"; echo admin2 >>"$STATE/haspw"
    mkdir -p "$R/home/admin2/.ssh"; chmod 755 "$R/home/admin2" "$R/home/admin2/.ssh"
    run_ssh_confirmed all NEW_USER=admin2 NEW_USER_PUBKEY="$KEY2"
    assert_rc 0
    [ "$(stat -c %a "$R/home/admin2/.ssh")" = 700 ] || fail "the installer did not change the mode of ~/.ssh"
    printf 'PermitRootLogin no # local\n' >"$R/etc/ssh/sshd_config.d/00-sw-hardening.conf"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "the access (SSH and UFW) stays as it is"
    [ "$(stat -c %a "$R/home/admin2/.ssh")" = 700 ] || fail "uninstall changed the mode of ~/.ssh of the access that stays"
}

# R4: nginx that the installation brought, which serves a site of somebody else as well: only the installer's files go, nginx
# takes that (a checked reload) and keeps running; when a file of the installation was changed (they cannot be told apart) it
# is not stopped either.
un_nginx_of_somebody_else() {
    _how=$1
    un_env
    # The directories of the package of nginx (the stub of apt-get makes none).
    mkdir -p "$R/etc/nginx/conf.d"
    un_full
    case $_how in
        site) printf 'server { listen 127.0.0.1:8081; }\n' >"$R/etc/nginx/conf.d/shop.conf" ;;
        changed) printf '# changed\n' >>"$R/etc/nginx/conf.d/selfsni.conf" ;;
    esac
    printf 'always\n' >"$STATE/restart_policy"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_not_called_like '^systemctl (stop|disable) nginx'
    grep -qx nginx "$STATE/active_units" || fail "$_how: uninstall stopped nginx"
    case $_how in
        site)
            [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "site: exit code $RC"; }
            assert_called_like '^systemctl reload nginx'
            assert_file "$R/etc/nginx/conf.d/shop.conf"
            assert_no_file "$R/etc/nginx/conf.d/default-decoy.conf"
            assert_out "it serves configuration that is not the installer's" ;;
        changed)
            assert_rc 4
            assert_out "nginx.service is not stopped" ;;
    esac
}
t_uninstall_keeps_nginx_that_serves_a_site_of_somebody_else() { un_nginx_of_somebody_else site; }
t_uninstall_keeps_nginx_whose_installer_file_was_changed() { un_nginx_of_somebody_else changed; }
# T5: HAProxy that somebody installed after a separate hostname step (the record began before it): the haproxy step takes the
# state of the service right before its first change, refuses its live configuration before apt or any write, and uninstall
# neither stops nor reloads it.
t_haproxy_step_refuses_a_haproxy_installed_after_the_record_began() {
    un_env
    run_inst hostname NODE_DOMAIN=node1.example.com NODE_IP=192.0.2.10
    assert_rc 0
    have haproxy
    printf 'haproxy\n' >>"$STATE/active_units"
    mkdir -p "$R/etc/haproxy"; printf 'global\n# somebody else\n' >"$R/etc/haproxy/haproxy.cfg"
    : >"$STUB_LOG"
    run_inst haproxy NODE_DOMAIN=node1.example.com NODE_IP=192.0.2.10
    assert_rc 1
    assert_out "the installer does not replace it"
    assert_not_called_like '^(apt-get|add-apt-repository)'
    assert_line "$R/etc/haproxy/haproxy.cfg" "# somebody else"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 0
    assert_not_called_like '^systemctl (stop|disable|restart|reload) haproxy'
    grep -qx haproxy "$STATE/active_units" || fail "uninstall stopped haproxy"
}

# R5: an account of the same name that replaced the one the installation created (without its mark: with the same user ID or
# another) is not taken over: no password is set on it, a rerun stops, and uninstall does not remove it.
un_replaced_account() {
    _uid=$1
    un_env
    run_inst ssh SSH_PHASE=user NEW_USER=admin2 NEW_USER_PUBKEY="$KEY2" NEW_USER_PASSWORD=SENTINELadminPASSWORD9
    assert_rc 0
    grep -q '^uid admin2 ' "$SWS/undo/log" || fail "the user ID of admin2 is not recorded"
    : >"$STATE/gecos_admin2"
    [ "$_uid" = same ] || printf '1001\n' >"$STATE/uid_admin2"
    : >"$STUB_LOG"
    run_inst ssh SSH_PHASE=user NEW_USER=admin2 NEW_USER_PUBKEY="$KEY2" NEW_USER_PASSWORD=SENTINELadminPASSWORD9
    assert_rc 1
    assert_not_called_like '^chpasswd'
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    un_login
    run_un uninstall --apply --access-confirmed
    UN_CONN=
    assert_not_called_like '^(userdel|gpasswd|chpasswd)'
    grep -qx admin2 "$STATE/users" || fail "$_uid: the replacing account was removed"
    assert_out "not shown to be the one the installation created"
    # Its login files and its sudo membership are its own now: not cleaned up as the installer's.
    assert_contains "$R/home/admin2/.ssh/authorized_keys" "$KEY2"
    grep -qx admin2 "$STATE/sudo_members" || fail "$_uid: the replacing account lost sudo"
}
t_a_replaced_account_with_the_same_user_id_is_not_taken_over() { un_replaced_account same; }
t_a_replaced_account_with_another_user_id_is_not_taken_over() { un_replaced_account other; }

# R7: an apt source of Docker that is not of its public repository (a private mirror with a token in the path) is neither
# replaced nor copied; the public form of the vendor's instructions is.
t_docker_refuses_an_apt_source_of_a_private_mirror() {
    un_env
    mkdir -p "$R/etc/apt/sources.list.d"
    printf 'deb https://mirror.example.com/%s/docker noble stable\n' SENTINELtokenPATH7 >"$R/etc/apt/sources.list.d/docker.list"
    cp "$R/etc/apt/sources.list.d/docker.list" "$T/list-before"
    : >"$STUB_LOG"
    run_inst docker
    assert_rc 1
    cmp -s "$T/list-before" "$R/etc/apt/sources.list.d/docker.list" || fail "the source of the mirror was changed"
    ! grep -rqF SENTINELtokenPATH7 "$SWS" || fail "the installer state holds the token"
    for _b in "$R"/etc/apt/sources.list.d/docker.list.bak.*; do [ ! -e "$_b" ] || fail "a backup of the source was made: $_b"; done
    assert_not_called_like '^apt-get (install|update)'
    printf '# Docker\ndeb [arch=amd64 signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu noble stable\n' >"$R/etc/apt/sources.list.d/docker.list"
    run_inst docker
    assert_rc 0
}

# T2: a deny rule with a comment is the same rule for ufw allow (it would replace it), and an allow in IPv4 only is not one in
# IPv6: the step neither adds nor deletes such a rule.
t_firewall_compares_rules_without_comments() {
    un_env
    have ufw
    printf 'Added user rules (see ufw status for running firewall):\nufw deny 443/tcp comment %s\n' "'operator'" >"$STATE/ufw_added"
    : >"$STUB_LOG"
    run_inst firewall PANEL_ALLOW_IP=192.0.2.20
    assert_rc 1
    assert_out "which ufw allow would replace"
    assert_not_called 'ufw allow 443/tcp'
    assert_not_called_like '^ufw --force enable'
}
t_firewall_compares_rules_by_address_family() {
    un_env
    have ufw
    printf 'Added user rules (see ufw status for running firewall):\nufw allow 443/tcp\n' >"$STATE/ufw_added"
    mkdir -p "$R/etc/ufw" "$R/etc/default"
    printf 'IPV6=yes\n' >"$R/etc/default/ufw"
    printf '### tuple ### allow tcp 443 0.0.0.0/0 any 0.0.0.0/0 in\n-A ufw-user-input -p tcp --dport 443 -j ACCEPT\n' >"$R/etc/ufw/user.rules"
    : >"$R/etc/ufw/user6.rules"
    : >"$STUB_LOG"
    run_inst firewall PANEL_ALLOW_IP=192.0.2.20
    assert_rc 1
    assert_out "in one address family"
    assert_not_called 'ufw allow 443/tcp'
    assert_not_called_like '^ufw --force enable'
}

# T6: a run of uninstall that leaves the node network (a kill between the network and the container of an installation) does
# not record the node as gone: every later run looks at the network again, and only its removal finishes.
t_uninstall_looks_again_at_a_node_network_it_left() {
    un_env
    run_inst certsync NODE_DOMAIN=node1.example.com CERTSYNC_PUBKEY="$KEY1"
    assert_rc 0
    have docker
    printf 'create remnanode .\nnetcreate remnanode_default .\n' >>"$SWS/undo/log"
    : >"$STATE/network_exists"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "an interrupted run of the installation may have created it"
    assert_not_out "were removed by an earlier run of this uninstall"
    rm -f "$STATE/network_exists"
    run_un uninstall --apply --non-interactive
    assert_rc 0
}

# T7: a run killed between "file ... absent" and the content of an apt source the PPA command added: the source is not known
# as the installer's, so uninstall names it (partial) and keeps it, instead of saying the server is as before.
t_uninstall_names_a_ppa_source_of_a_killed_run() {
    un_env
    run_inst hostname NODE_DOMAIN=node1.example.com NODE_IP=192.0.2.10
    assert_rc 0
    mkdir -p "$R/etc/apt/sources.list.d"
    printf 'p *vbernat*haproxy*\nd - /etc/apt/sources.list.d\n' >"$SWS/undo/data/w.killed"
    printf 'watch ppa w.killed .\nfile /etc/apt/sources.list.d/vbernat-ubuntu-haproxy-3_2-noble.sources absent - .\n' >>"$SWS/undo/log"
    printf 'Types: deb\n' >"$R/etc/apt/sources.list.d/vbernat-ubuntu-haproxy-3_2-noble.sources"
    for _n in 1 2; do
        run_un uninstall --apply --non-interactive
        assert_rc 4
        assert_out "an apt command of the installation (ppa) was interrupted"
        assert_file "$R/etc/apt/sources.list.d/vbernat-ubuntu-haproxy-3_2-noble.sources"
    done
}

# T8: the journal of the system step keeps the size limit only: no limit by age removes archives within it.
t_system_limits_the_journal_by_size_only() {
    un_env
    run_inst system
    assert_rc 0
    assert_line "$R/etc/systemd/journald.conf.d/99-sw.conf" "SystemMaxUse=200M"
    assert_not_contains "$R/etc/systemd/journald.conf.d/99-sw.conf" "MaxRetentionSec"
}

# ---------------------------------------------------------------- the final checks of D5

# K1: the key of the administrator was in its key file already, so the ssh step wrote no key, but it set the mode of ~/.ssh:
# while the access stays (an SSH file changed by somebody else), that mode stays as well (the one of before was group-writable,
# which StrictModes refuses).
t_uninstall_keeps_the_mode_of_ssh_of_an_unchanged_key_file_while_the_access_stays() {
    un_env
    add_admin admin
    echo admin2 >>"$STATE/users"; echo admin2 >>"$STATE/haspw"
    mkdir -p "$R/home/admin2/.ssh"; chmod 755 "$R/home/admin2"; chmod 775 "$R/home/admin2/.ssh"
    printf '%s\n' "$KEY2" >"$R/home/admin2/.ssh/authorized_keys"
    run_ssh_confirmed all NEW_USER=admin2 NEW_USER_PUBKEY="$KEY2"
    assert_rc 0
    ! grep -q '^after /home/admin2/\.ssh/authorized_keys ' "$SWS/undo/log" || fail "the fixture wrote the key file"
    grep -q '^dirmeta /home/admin2/\.ssh ' "$SWS/undo/log" || fail "the mode of ~/.ssh is not recorded"
    # The mode of before, group-writable (also where the file system of the suite does not keep the mode of a directory).
    sed 's|^dirmeta /home/admin2/\.ssh [0-7]* |dirmeta /home/admin2/.ssh 775 |' "$SWS/undo/log" >"$T/log"; cp "$T/log" "$SWS/undo/log"
    printf 'PermitRootLogin no # local\n' >"$R/etc/ssh/sshd_config.d/00-sw-hardening.conf"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "the access (SSH and UFW) stays as it is"
    assert_out "/home/admin2/.ssh: its mode and owner stay"
    assert_not_called_like '^chmod 775 '
    assert_not_called_like '^chown [^ ]* \.$'
}

# K2: a deny, reject or limit rule that names the port in another form (with log, a direction, an address) is replaced by ufw
# allow as well: the firewall step refuses it before any change of UFW.
t_firewall_refuses_a_deny_rule_of_the_port_in_any_form() {
    un_env
    have ufw
    for _rule in 'ufw deny log 443/tcp' 'ufw reject in to any port 80' 'ufw deny from 203.0.113.5 to any port 443 proto tcp'; do
        _port=443; case $_rule in *' 80') _port=80 ;; esac
        printf 'Added user rules (see ufw status for running firewall):\n%s\n' "$_rule" >"$STATE/ufw_added"
        : >"$STUB_LOG"
        run_inst firewall PANEL_ALLOW_IP=192.0.2.20
        [ "$RC" = 1 ] || { cat "$T/out" "$T/err" >&2; fail "$_rule: exit code $RC, expected 1"; }
        assert_out "which ufw allow would replace"
        assert_not_called "ufw allow $_port/tcp"
        assert_not_called_like '^ufw --force enable'
    done
}

# K3: a configuration of the installation that the operator changed (kept) still names the default certificate pair: the pair
# stays with it, so nginx with that configuration still starts after a reboot.
t_uninstall_keeps_the_pair_a_kept_nginx_configuration_uses() {
    un_env
    # The directories of the package of nginx (the stub of apt-get makes none).
    mkdir -p "$R/etc/nginx/conf.d"
    un_full
    printf '# changed by the operator\n' >>"$R/etc/nginx/conf.d/default-decoy.conf"
    printf 'always\n' >"$STATE/restart_policy"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_file "$R/etc/nginx/conf.d/default-decoy.conf"
    assert_file "$R/etc/nginx/ssl-default/default.crt"
    assert_file "$R/etc/nginx/ssl-default/default.key"
    assert_out "/etc/nginx/ssl-default/default.key: it stays"
}

# K4: Docker that the installation set up keeps running while a node network waits for its removal by hand (docker network rm
# needs it): the rerun names the network again (partial, not stopped), and after the removal Docker goes back to not running.
t_uninstall_keeps_docker_running_for_a_network_left_to_remove() {
    un_env
    run_inst docker
    assert_rc 0
    printf 'create remnanode .\nnetcreate remnanode_default .\n' >>"$SWS/undo/log"
    : >"$STATE/network_exists"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "an interrupted run of the installation may have created it"
    assert_not_called_like '^systemctl (stop|disable) docker'
    run_un uninstall --apply --non-interactive
    assert_rc 4
    rm -f "$STATE/network_exists"
    run_un uninstall --apply --non-interactive
    assert_rc 0
    assert_called_like '^systemctl (stop|disable) docker'
}

# K1b: SSH_PHASE=user changed only the mode of ~/.ssh of a sudo user that was there with its key: that mode goes back only after
# a new login shows the access of before (root may have been closed meanwhile, and StrictModes refuses the old mode).
t_uninstall_waits_for_a_login_before_the_mode_of_ssh_goes_back() {
    un_env
    add_admin admin2 "$KEY2"
    run_inst ssh SSH_PHASE=user NEW_USER=admin2 NEW_USER_PUBKEY="$KEY2"
    assert_rc 0
    ! grep -qE '^(after /home/admin2/|user admin2 |group admin2 )' "$SWS/undo/log" || fail "the fixture changed more than the mode of ~/.ssh"
    grep -q '^dirmeta /home/admin2/\.ssh ' "$SWS/undo/log" || fail "the mode of ~/.ssh is not recorded"
    # The mode of before, group-writable (also where the file system of the suite does not keep the mode of a directory).
    sed 's|^dirmeta /home/admin2/\.ssh [0-7]* |dirmeta /home/admin2/.ssh 775 |' "$SWS/undo/log" >"$T/log"; cp "$T/log" "$SWS/undo/log"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 3
    assert_not_called_like '^chmod 775 '
    un_login
    run_un uninstall --apply --access-confirmed
    UN_CONN=
    assert_rc 0
    assert_called_like '^chmod 775 '
}

# L3: the files of /etc/nginx cannot be listed (find fails): nothing shows that nginx serves only the installer's configuration,
# so nginx is neither stopped nor disabled, its pair stays, and the result is not "as before".
t_uninstall_keeps_nginx_when_its_files_cannot_be_listed() {
    un_env
    # The directories of the package of nginx (the stub of apt-get makes none).
    mkdir -p "$R/etc/nginx/conf.d"
    un_full
    printf 'server { listen 127.0.0.1:8081; }\n' >"$R/etc/nginx/conf.d/shop.conf"
    printf 'always\n' >"$STATE/restart_policy"
    printf '#!/bin/sh\nexit 1\n' >"$BIN/find"; chmod +x "$BIN/find"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_not_called_like '^systemctl (stop|disable) nginx'
    assert_out "nginx.service is not stopped"
    assert_file "$R/etc/nginx/ssl-default/default.key"
    assert_not_out "The server is as it was before the installation"
}

# K3b: a configuration that somebody else added (never in the record) and that names the default certificate pair keeps it.
t_uninstall_keeps_the_pair_an_added_nginx_configuration_uses() {
    un_env
    # The directories of the package of nginx (the stub of apt-get makes none).
    mkdir -p "$R/etc/nginx/conf.d"
    un_full
    printf 'server {\n    ssl_certificate /etc/nginx/ssl-default/default.crt;\n    ssl_certificate_key /etc/nginx/ssl-default/default.key;\n}\n' >"$R/etc/nginx/conf.d/shop.conf"
    printf 'always\n' >"$STATE/restart_policy"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_file "$R/etc/nginx/conf.d/shop.conf"
    assert_file "$R/etc/nginx/ssl-default/default.crt"
    assert_file "$R/etc/nginx/ssl-default/default.key"
    assert_out "/etc/nginx/ssl-default/default.key: it stays"
}

# K4b: the removal of the node network failed: Docker keeps running until it is shown to be gone.
t_uninstall_keeps_docker_running_while_the_network_removal_failed() {
    un_env
    run_inst docker
    assert_rc 0
    printf 'create remnanode .\nnetcreate remnanode_default .\nnetwork 5e7f0000000000000000000000000000000000000000000000000000000000aa .\n' >>"$SWS/undo/log"
    : >"$STATE/network_exists"
    fail_on 'docker --host unix:///var/run/docker.sock network rm'
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_called_like '^docker --host [^ ]* network rm'
    assert_not_called_like '^systemctl (stop|disable) docker'
    : >"$STATE/fail"
    run_un uninstall --apply --non-interactive
    assert_rc 0
    assert_called_like '^systemctl (stop|disable) docker'
}

# R1 (Ubuntu 24.04): adduser --gecos adds the empty other fields (",,,") to the mark. A run that stopped after it created the
# account (user recorded, no user ID, no password, not in sudo) is taken over by the rerun, and uninstall removes the account.
# A comment that only begins with the mark is not the mark.
t_ssh_user_phase_takes_over_the_account_a_stopped_run_created() {
    un_env
    fail_on chpasswd
    run_inst ssh SSH_PHASE=user NEW_USER=swadmin NEW_USER_PUBKEY="$KEY2" NEW_USER_PASSWORD=SENTINELadminPASSWORD9
    assert_rc 1
    : >"$STATE/fail"
    grep -qx swadmin "$STATE/users" || fail "swadmin was not created"
    case $(cat "$STATE/gecos_swadmin") in *',,,') ;; *) fail "the adduser stub does not add the empty fields" ;; esac
    grep -v '^uid swadmin ' "$SWS/undo/log" >"$T/log"; cp "$T/log" "$SWS/undo/log"
    ! grep -qx swadmin "$STATE/sudo_members" || fail "the fixture put swadmin in sudo"
    ! grep -qx swadmin "$STATE/haspw" || fail "the fixture gave swadmin a password"
    _g=$(cat "$STATE/gecos_swadmin")
    printf '%s' "${_g%,,,}x,,," >"$STATE/gecos_swadmin"
    run_inst ssh SSH_PHASE=user NEW_USER=swadmin NEW_USER_PUBKEY="$KEY2" NEW_USER_PASSWORD=SENTINELadminPASSWORD9
    assert_rc 1
    assert_out "does not carry its mark"
    printf '%s' "$_g" >"$STATE/gecos_swadmin"
    : >"$STUB_LOG"
    run_inst ssh SSH_PHASE=user NEW_USER=swadmin NEW_USER_PUBKEY="$KEY2" NEW_USER_PASSWORD=SENTINELadminPASSWORD9
    [ "$RC" = 0 ] || { tail -n 20 "$T/out" "$T/err" >&2; fail "the rerun: exit code $RC"; }
    grep -q '^uid swadmin ' "$SWS/undo/log" || fail "the rerun did not record the user ID"
    assert_called_like '^chpasswd'
    grep -qx swadmin "$STATE/sudo_members" || fail "the rerun did not put swadmin in sudo"
    run_un uninstall --apply --non-interactive
    assert_rc 3
    un_login
    : >"$STUB_LOG"
    run_un uninstall --apply --access-confirmed
    UN_CONN=
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "uninstall: exit code $RC"; }
    assert_called 'userdel swadmin'
    assert_no_secret SENTINELadminPASSWORD9
}

# K3b: a configuration included through a symbolic link (sites-enabled style) that names the default pair keeps it.
t_uninstall_keeps_the_pair_a_linked_nginx_configuration_uses() {
    un_env
    mkdir -p "$R/etc/nginx/conf.d" "$R/srv/shop"
    printf 'x\n' >"$T/lt"; ln -s "$T/lt" "$T/ll" 2>/dev/null && [ -L "$T/ll" ] || skip "this file system has no symbolic links"
    un_full
    printf 'server {\n    ssl_certificate /etc/nginx/ssl-default/default.crt;\n    ssl_certificate_key /etc/nginx/ssl-default/default.key;\n}\n' >"$R/srv/shop/nginx.conf"
    ln -s "$R/srv/shop/nginx.conf" "$R/etc/nginx/conf.d/shop.conf"
    printf 'always\n' >"$STATE/restart_policy"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_file "$R/etc/nginx/ssl-default/default.crt"
    assert_file "$R/etc/nginx/ssl-default/default.key"
    assert_out "/etc/nginx/ssl-default/default.key: it stays"
}

# K4b: docker network inspect fails while the network is there: that is no proof it is gone, so Docker keeps running.
t_uninstall_keeps_docker_running_while_the_network_cannot_be_inspected() {
    un_env
    run_inst docker
    assert_rc 0
    printf 'create remnanode .\nnetcreate remnanode_default .\nnetwork 5e7f0000000000000000000000000000000000000000000000000000000000aa .\n' >>"$SWS/undo/log"
    : >"$STATE/network_exists"
    fail_on 'docker --host unix:///var/run/docker.sock network inspect'
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_out "it cannot be inspected"
    assert_not_called_like '^systemctl (stop|disable) docker'
    : >"$STATE/fail"
    run_un uninstall --apply --non-interactive
    assert_rc 0
    assert_called_like '^systemctl (stop|disable) docker'
}

# R3 (Ubuntu 24.04): systemd-timesyncd holds a UDP client socket on a port of the local range (ip_local_port_range) that changes
# after every restart; the ss stub shows it so by default. That client socket (timesyncd has no server mode) is no new listener,
# so UFW that the installation switched on goes off again. A socket in that range whose holder is not the main process of
# systemd-timesyncd (a process may take any name), one held by another process as well, one of timesyncd outside the range, and
# one of systemd-resolved in the range (DNSStubListenerExtra can make it serve there) still count.
un_ufw_on() {
    un_env
    have ufw
    printf 'State Recv-Q Send-Q Local Address:Port Peer Address:Port\nLISTEN 0 4096 0.0.0.0:22 0.0.0.0:*\n' >"$STATE/ss"
    run_inst firewall PANEL_ALLOW_IP=192.0.2.20
    assert_rc 0
    grep -q '^ufwon ' "$SWS/undo/log" || fail "UFW is not recorded as switched on by the installation"
}
un_udp() {
    printf 'State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n' >"$STATE/ss_udp"
    for _l in "$@"; do printf 'UNCONN 0 0 %s\n' "$_l" >>"$STATE/ss_udp"; done
}
t_uninstall_switches_ufw_off_past_the_clients_of_the_system() {
    un_ufw_on
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "exit code $RC, expected 0"; }
    assert_called 'ufw disable'
    assert_line "$STATE/ufw_status" "Status: inactive"
}
un_ufw_other() {
    un_ufw_on
    case $1 in
        forged) un_udp '0.0.0.0:40000 0.0.0.0:* users:(("systemd-timesyn",pid=999,fd=3))' ;;
        shared) un_udp '0.0.0.0:40000 0.0.0.0:* users:(("systemd-timesyn",pid=612,fd=13),("nc",pid=999,fd=3))' ;;
        outside) un_udp '0.0.0.0:5355 0.0.0.0:* users:(("systemd-timesyn",pid=612,fd=13))' ;;
        resolved) echo 613 >"$STATE/mainpid_systemd-resolved"
            un_udp '0.0.0.0:40053 0.0.0.0:* users:(("systemd-resolve",pid=613,fd=20))' ;;
    esac
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    [ "$RC" = 4 ] || { cat "$T/out" "$T/err" >&2; fail "$1: exit code $RC, expected 4"; }
    assert_out "it keeps closed what came after it"
    assert_not_called 'ufw disable'
    assert_line "$STATE/ufw_status" "Status: active"
}
t_uninstall_keeps_ufw_on_for_a_socket_under_a_borrowed_name() { un_ufw_other forged; }
t_uninstall_keeps_ufw_on_for_a_client_socket_shared_with_another_process() { un_ufw_other shared; }
t_uninstall_keeps_ufw_on_for_a_system_socket_outside_the_local_range() { un_ufw_other outside; }
t_uninstall_keeps_ufw_on_for_a_socket_of_resolved_in_the_local_range() { un_ufw_other resolved; }

# R4 (SAFETY): the administrative access of the installation (an account, its keys, sudo) goes only after a new login shows the
# access of before. While UFW the installation switched on cannot go off yet, no login can show that, so the access stays (exit
# 4); once UFW is off, a run waits for the new login (3), and the run in that login removes the account.
t_uninstall_keeps_the_administrator_while_ufw_is_not_back() {
    un_ufw_on
    run_inst ssh SSH_PHASE=user NEW_USER=admin2 NEW_USER_PUBKEY="$KEY2" NEW_USER_PASSWORD=SENTINELadminPASSWORD9
    assert_rc 0
    grep -qx admin2 "$STATE/sudo_members" || fail "admin2 is not in sudo"
    un_udp '0.0.0.0:51820 0.0.0.0:*'
    run_un uninstall --plan
    assert_rc 0
    assert_out "it stays until UFW is back"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    [ "$RC" = 4 ] || { cat "$T/out" "$T/err" >&2; fail "exit code $RC, expected 4"; }
    assert_out "it stays until UFW is back"
    assert_not_called_like '^(userdel|gpasswd)'
    grep -qx admin2 "$STATE/users" || fail "admin2 went without a new login"
    assert_file "$R/home/admin2/.ssh/authorized_keys"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_not_called_like '^(userdel|gpasswd)'
    rm -f "$STATE/ss_udp"
    run_un uninstall --apply --non-interactive
    [ "$RC" = 3 ] || { cat "$T/out" "$T/err" >&2; fail "with UFW back: exit code $RC, expected 3"; }
    assert_called 'ufw disable'
    assert_not_called_like '^(userdel|gpasswd)'
    un_login
    : >"$STUB_LOG"
    run_un uninstall --apply --access-confirmed
    UN_CONN=
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "the confirming run: exit code $RC"; }
    assert_called 'userdel admin2'
    assert_no_secret SENTINELadminPASSWORD9
}

# The plan says what --apply does: the homes of the accounts that go, with their copies of /etc/skel (useradd -m and adduser
# make them), go too, and the journal is named by its path, not by /dev/null (the plan writes none).
t_uninstall_plan_removes_the_homes_with_their_skel_copies() {
    un_env
    un_full
    run_inst ssh SSH_PHASE=user NEW_USER=admin2 NEW_USER_PUBKEY="$KEY2" NEW_USER_PASSWORD=SENTINELadminPASSWORD9
    assert_rc 0
    assert_file "$R/home/admin2/.bashrc"
    assert_file "$R/home/certsync/.profile"
    run_un uninstall --plan
    assert_rc 0
    assert_not_out "stays: /home/admin2"
    assert_not_out "stays: /home/certsync"
    assert_not_out "/dev/null"
    assert_out "the journals (/var/log/swellwright-node-installer.log)"
    printf 'mine\n' >"$R/home/admin2/notes.txt"
    run_un uninstall --plan
    assert_out "the account admin2: its home directory holds files that are not the installer's"
}

# R2: the new login is checked against the host keys of the record; keys added since do not stand in its way, a recorded key
# changed between the run that waits for it and the confirming run does.
t_uninstall_login_proof_with_host_keys_an_upgrade_added() {
    un_env
    run_inst ssh SSH_PHASE=user NEW_USER=admin2 NEW_USER_PUBKEY="$KEY2" NEW_USER_PASSWORD=SENTINELadminPASSWORD9
    assert_rc 0
    printf 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYECDSAKEY root@node1\n' >"$R/etc/ssh/ssh_host_ecdsa_key.pub"
    run_un uninstall --apply --non-interactive
    assert_rc 3
    assert_out "check that the host key is one of these"
    cp "$R/etc/ssh/ssh_host_ed25519_key.pub" "$T/ed"
    printf 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOTHERKEYOTHERKEYOTHERKEYOTHERKEYOTHERKEYOT root@x\n' >"$R/etc/ssh/ssh_host_ed25519_key.pub"
    un_login
    : >"$STUB_LOG"
    run_un uninstall --apply --access-confirmed
    assert_rc 1
    assert_out "SSH host key this server had when the installation began is gone or changed"
    assert_not_called_like '^(userdel|gpasswd)'
    cp "$T/ed" "$R/etc/ssh/ssh_host_ed25519_key.pub"
    un_login
    run_un uninstall --apply --access-confirmed
    UN_CONN=
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "the confirming run: exit code $RC"; }
    assert_called 'userdel admin2'
}

# R5 (Ubuntu 24.04): an uninstall stops and disables the Docker the installation installed (its packages stay). A later full
# installation starts it again by itself (Redeploy needs it too), after the check of what Docker would start (as after a
# repair), and says so; the services of the other packages that stay (nginx, HAProxy, fail2ban) start again with their steps.
# The receipt says it, and the new record carries it to the next uninstall and the next installation.
un_full_removed() {
    un_env
    # The files of the package of nginx (the stub of apt-get makes none): they stay with the package after the uninstall.
    mkdir -p "$R/etc/nginx/conf.d"; printf 'user nginx;\n' >"$R/etc/nginx/nginx.conf"
    un_full
    run_un uninstall --apply --non-interactive
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "uninstall: exit code $RC"; }
    [ -f "$STATE/docker_inactive" ] || fail "the uninstall left Docker running"
    grep -qx 'held docker.service' "$SWS/receipt" || fail "the receipt does not say that the uninstall stopped Docker"
}
t_reinstall_after_uninstall_starts_the_docker_it_stopped() {
    un_full_removed
    run_inst preflight
    assert_out "stopped by the uninstall"
    : >"$STUB_LOG"
    run_inst full $NODE_ARGS CERTSYNC_PUBKEY="$KEY1"
    [ "$RC" = 0 ] || { tail -n 30 "$T/out" "$T/err" >&2; fail "the new installation: exit code $RC"; }
    assert_called 'systemctl start docker.service'
    assert_order_like '^systemctl enable .*docker\.service' '^systemctl start docker\.service$'
    [ ! -f "$STATE/docker_inactive" ] || fail "Docker was not started"
    for _u in nginx haproxy fail2ban; do
        grep -qx "$_u" "$STATE/active_units" || fail "$_u does not run after the new installation"
        ! grep -qx "$_u.service" "$STATE/disabled_units" 2>/dev/null || fail "$_u does not start at boot after the new installation"
    done
    # The next uninstall stops it again, and the next installation starts it again.
    run_un uninstall --apply --non-interactive
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "the second uninstall: exit code $RC"; }
    [ -f "$STATE/docker_inactive" ] || fail "the second uninstall left Docker running"
    grep -qx 'held docker.service' "$SWS/receipt" || fail "the second receipt does not say that the uninstall stopped Docker"
    run_inst full $NODE_ARGS CERTSYNC_PUBKEY="$KEY1"
    [ "$RC" = 0 ] || { tail -n 30 "$T/out" "$T/err" >&2; fail "the third installation: exit code $RC"; }
    [ ! -f "$STATE/docker_inactive" ] || fail "Docker was not started the second time"
}
# A Docker that is not the one the uninstall left (enabled again by the operator, then stopped), or whose store would start
# something by itself (a container of somebody else with a restart policy, a node container with one, a store elsewhere), stays
# refused: the installer does not start it.
un_reinstall_refused() {
    un_full_removed
    case $1 in
        operator) printf 'docker.service\n' >"$T/d"; grep -vxF -f "$T/d" "$STATE/disabled_units" >"$T/du"; cp "$T/du" "$STATE/disabled_units" ;;
        foreign|node)
            _n=/web; _p=always; [ "$1" = foreign ] || { _n=/remnanode; _p=unless-stopped; }
            mkdir -p "$R/var/lib/docker/containers/c0ffee"
            printf '{"Name":"%s"}\n' "$_n" >"$R/var/lib/docker/containers/c0ffee/config.v2.json"
            printf '{"RestartPolicy":{"Name":"%s","MaximumRetryCount":0}}\n' "$_p" >"$R/var/lib/docker/containers/c0ffee/hostconfig.json" ;;
        dataroot) mkdir -p "$R/etc/docker"; printf '{"data-root":"/srv/docker"}\n' >"$R/etc/docker/daemon.json" ;;
    esac
    : >"$STUB_LOG"
    run_inst full $NODE_ARGS CERTSYNC_PUBKEY="$KEY1"
    [ "$RC" = 1 ] || { tail -n 30 "$T/out" "$T/err" >&2; fail "$1: exit code $RC, expected 1"; }
    assert_out "docker.service is not active"
    assert_not_called 'systemctl start docker.service'
    [ -f "$STATE/docker_inactive" ] || fail "$1: Docker was started"
}
t_reinstall_after_uninstall_refuses_a_docker_the_operator_stopped() { un_reinstall_refused operator; }
t_reinstall_after_uninstall_refuses_a_docker_that_would_start_a_container_of_others() { un_reinstall_refused foreign; }
t_reinstall_after_uninstall_refuses_a_docker_that_would_start_a_node() { un_reinstall_refused node; }
t_reinstall_after_uninstall_refuses_a_docker_with_its_store_elsewhere() { un_reinstall_refused dataroot; }

# R6 (Ubuntu 24.04): on a healthy installation nginx, HAProxy and the published port of the node listen (they came after UFW was
# switched on). --apply stops them before it turns to the access, so UFW goes off; --plan predicts the same: it announces the
# new login the administrator's account waits for, and says nothing stays.
t_uninstall_plan_counts_no_listener_of_the_installation_as_new() {
    un_env
    printf 'nginx LISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nhaproxy LISTEN 0 4096 192.0.2.10:443 0.0.0.0:*\nnode LISTEN 0 4096 0.0.0.0:62050 0.0.0.0:*\nnode LISTEN 0 4096 127.0.0.1:443 0.0.0.0:*\n' >"$STATE/ss_units"
    un_full
    run_inst ssh SSH_PHASE=user NEW_USER=swadmin NEW_USER_PUBKEY="$KEY2" NEW_USER_PASSWORD=SENTINELadminPASSWORD9
    assert_rc 0
    grep -q '^ufwon ' "$SWS/undo/log" || fail "UFW is not recorded as switched on by the installation"
    env -i PATH="$SUT_PATH" ss -tln | grep -q ':62050 ' || fail "the fixture shows no listener of the node"
    printf 'always\n' >"$STATE/restart_policy"
    run_un uninstall --plan
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "plan: exit code $RC"; }
    assert_not_out "stays:"
    assert_not_out "the result would be partial"
    assert_out "a new login of root has to show the access of before the installation"
    assert_out "UFW off (it was off before the installation)"
    assert_out "would put the server back"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    [ "$RC" = 3 ] || { cat "$T/out" "$T/err" >&2; fail "apply: exit code $RC, expected 3"; }
    un_login
    run_un uninstall --apply --access-confirmed
    UN_CONN=
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "the confirming run: exit code $RC"; }
    assert_called 'userdel swadmin'
}

# R7 (Ubuntu 24.04, HIGH): nginx whose package was there before this installation, its unit disabled and stopped (installed
# earlier, or left so by the uninstall of an earlier installation), and that now serves a site of somebody else: uninstall
# removes only the installer's files, reloads it and keeps it running and starting at boot, as for an nginx the installation
# brought. HAProxy of before whose configuration file of the installation somebody changed is not stopped either (partial).
un_web_before() {
    case $1 in
        pre)
            un_env
            mkdir -p "$R/etc/nginx/conf.d"; printf 'user nginx;\n' >"$R/etc/nginx/nginx.conf"
            have nginx
            printf 'nginx.service\n' >>"$STATE/disabled_units"
            un_full ;;
        again)
            un_full_removed
            run_inst full $NODE_ARGS CERTSYNC_PUBKEY="$KEY1"
            [ "$RC" = 0 ] || { tail -n 30 "$T/out" "$T/err" >&2; fail "the new installation: exit code $RC"; } ;;
    esac
    grep -q '^svc nginx.service loaded disabled inactive ' "$SWS/undo/log" || fail "$1: nginx is not recorded as there and stopped before"
}
un_web_site_before() {
    un_web_before "$1"
    mkdir -p "$R/srv/shop"; printf 'shop\n' >"$R/srv/shop/index.html"
    printf 'server { listen 8088; root /srv/shop; }\n' >"$R/etc/nginx/conf.d/shop.conf"
    printf 'always\n' >"$STATE/restart_policy"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "$1: exit code $RC"; }
    assert_not_called_like '^systemctl (stop|disable) nginx'
    assert_called_like '^systemctl reload nginx'
    grep -qx nginx "$STATE/active_units" || fail "$1: uninstall stopped nginx"
    ! grep -qx nginx.service "$STATE/disabled_units" || fail "$1: uninstall disabled nginx"
    assert_file "$R/etc/nginx/conf.d/shop.conf"
    assert_no_file "$R/etc/nginx/conf.d/default-decoy.conf"
    assert_out "nginx.service keeps running and starting at boot: it serves configuration that is not the installer's: /etc/nginx/conf.d/shop.conf"
}
t_uninstall_keeps_an_nginx_of_before_that_serves_a_site_of_somebody_else() { un_web_site_before pre; }
t_uninstall_keeps_the_nginx_of_an_earlier_installation_that_serves_a_site_of_somebody_else() { un_web_site_before again; }
t_uninstall_keeps_a_haproxy_of_before_whose_configuration_was_changed() {
    un_web_before again
    printf '# local\n' >>"$R/etc/haproxy/haproxy.cfg"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    assert_rc 4
    assert_not_called_like '^systemctl (stop|disable) haproxy'
    grep -qx haproxy "$STATE/active_units" || fail "uninstall stopped HAProxy"
    assert_out "haproxy.service is not stopped"
}

# R8 (Ubuntu 24.04): while the access stays (an SSH file of the installation changed by somebody else), the administrator, its
# keys and sudo stay; the certificate receiver is no administrative access: its account, key and home go as usual. What stays
# with the account of the administrator is said so, not called somebody else's files.
t_uninstall_removes_certsync_while_the_access_stays() {
    un_env
    un_full
    run_inst ssh SSH_PHASE=user NEW_USER=admin2 NEW_USER_PUBKEY="$KEY2" NEW_USER_PASSWORD=SENTINELadminPASSWORD9
    assert_rc 0
    run_ssh_confirmed root NEW_USER=admin2 NEW_USER_PUBKEY="$KEY2"
    assert_rc 0
    assert_file "$R/etc/ssh/sshd_config.d/00-sw-hardening.conf"
    assert_file "$R/home/certsync/.ssh/authorized_keys"
    printf 'PermitRootLogin no # local\n' >"$R/etc/ssh/sshd_config.d/00-sw-hardening.conf"
    printf 'always\n' >"$STATE/restart_policy"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    [ "$RC" = 4 ] || { cat "$T/out" "$T/err" >&2; fail "exit code $RC, expected 4"; }
    assert_out "the access (SSH and UFW) stays as it is"
    assert_called 'userdel certsync'
    assert_no_file "$R/home/certsync"
    assert_not_called 'userdel admin2'
    assert_contains "$R/home/admin2/.ssh/authorized_keys" "$KEY2"
    assert_not_out "certsync: its home directory"
    assert_not_out "holds files that are not the installer's"
    assert_out "/home/admin2: it stays with the account admin2"
    assert_no_secret SENTINELadminPASSWORD9
}

# D1: a full installation that starts the held Docker records that Docker is its business before it enables it: a run that
# stops after the start (a step that fails, a kill) leaves a Docker that its uninstall stops and disables again.
t_reinstall_records_the_held_docker_before_it_starts_it() {
    un_full_removed
    fail_on 'apt-get -o DPkg::Lock::Timeout=600 update'
    run_inst full $NODE_ARGS CERTSYNC_PUBKEY="$KEY1"
    [ "$RC" != 0 ] || fail "the failing installation: exit code 0"
    [ ! -f "$STATE/docker_inactive" ] || fail "the fixture: Docker was not started before the failing step"
    : >"$STATE/fail"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "uninstall: exit code $RC"; }
    [ -f "$STATE/docker_inactive" ] || fail "the uninstall left the Docker running that the installation started"
    grep -qx docker.service "$STATE/disabled_units" || fail "the uninstall left Docker starting at boot"
}

# D2: a Docker the operator installed himself (after the installation began) and stopped, which the docker step then refused,
# is no Docker of the installation: the uninstall does not mark it as held, and a later installation does not start it.
t_uninstall_holds_no_docker_the_installation_did_not_install() {
    un_env
    run_inst system
    assert_rc 0
    have docker
    : >"$STATE/docker_inactive"
    run_inst docker
    assert_rc 1
    grep -q '^step docker ' "$SWS/undo/log" || fail "the fixture: the refused docker step recorded no step"
    run_un uninstall --apply --non-interactive
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "uninstall: exit code $RC"; }
    ! grep -q '^held ' "$SWS/receipt" || fail "the receipt holds a Docker the installation did not install: $(grep '^held ' "$SWS/receipt")"
    : >"$STUB_LOG"
    run_inst full $NODE_ARGS CERTSYNC_PUBKEY="$KEY1"
    assert_rc 1
    assert_not_called 'systemctl start docker.service'
    [ -f "$STATE/docker_inactive" ] || fail "the installation started a Docker of the operator"
}

# E1 (Ubuntu 24.04): the login and sudo that the ssh step asks of the administrator leave ~/.sudo_as_admin_successful and
# ~/.cache/motd.legal-displayed (both empty) and ~/.bash_history in its home. For an account the installation created they go
# with it; anything else in the home (also in ~/.cache) keeps it, and a resumed uninstall finishes once that is gone.
t_uninstall_removes_the_login_traces_of_the_administrator_it_created() {
    un_env
    run_inst ssh SSH_PHASE=user NEW_USER=swadmin NEW_USER_PUBKEY="$KEY2" NEW_USER_PASSWORD=SENTINELadminPASSWORD9
    assert_rc 0
    run_ssh_confirmed root NEW_USER=swadmin NEW_USER_PUBKEY="$KEY2"
    assert_rc 0
    assert_file "$R/home/swadmin/.sudo_as_admin_successful"
    assert_file "$R/home/swadmin/.cache/motd.legal-displayed"
    printf 'other\n' >"$R/home/swadmin/.cache/other"
    run_un uninstall --apply --non-interactive
    assert_rc 3
    un_login
    : >"$STUB_LOG"
    run_un uninstall --apply --access-confirmed
    UN_CONN=
    [ "$RC" = 4 ] || { cat "$T/out" "$T/err" >&2; fail "with a file of somebody else in ~/.cache: exit code $RC, expected 4"; }
    assert_out "the account swadmin: its home directory holds files that are not the installer's"
    assert_not_called 'userdel swadmin'
    rm -f "$R/home/swadmin/.cache/other"
    : >"$STUB_LOG"
    run_un uninstall --apply --non-interactive
    [ "$RC" = 0 ] || { cat "$T/out" "$T/err" >&2; fail "the resumed uninstall: exit code $RC"; }
    assert_called 'userdel swadmin'
    assert_no_file "$R/home/swadmin"
    assert_no_secret SENTINELadminPASSWORD9
}
# A marker that is not empty, or a link, is not such a trace: the account stays.
un_login_trace_not_ours() {
    un_env
    run_inst ssh SSH_PHASE=user NEW_USER=swadmin NEW_USER_PUBKEY="$KEY2" NEW_USER_PASSWORD=SENTINELadminPASSWORD9
    assert_rc 0
    run_ssh_confirmed root NEW_USER=swadmin NEW_USER_PUBKEY="$KEY2"
    assert_rc 0
    case $1 in
        content) printf 'x\n' >"$R/home/swadmin/.sudo_as_admin_successful" ;;
        link)
            rm -f "$R/home/swadmin/.sudo_as_admin_successful"
            ln -s "$R/etc/hostname" "$R/home/swadmin/.sudo_as_admin_successful" 2>/dev/null &&
                [ -L "$R/home/swadmin/.sudo_as_admin_successful" ] || skip "this file system has no symbolic links" ;;
    esac
    run_un uninstall --apply --non-interactive
    assert_rc 3
    un_login
    : >"$STUB_LOG"
    run_un uninstall --apply --access-confirmed
    UN_CONN=
    [ "$RC" = 4 ] || { cat "$T/out" "$T/err" >&2; fail "$1: exit code $RC, expected 4"; }
    assert_not_called 'userdel swadmin'
    assert_out "the account swadmin: its home directory holds files that are not the installer's"
}
t_uninstall_keeps_an_account_whose_login_marker_is_not_empty() { un_login_trace_not_ours content; }
t_uninstall_keeps_an_account_whose_login_marker_is_a_link() { un_login_trace_not_ours link; }
