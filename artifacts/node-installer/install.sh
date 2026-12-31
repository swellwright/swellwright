#!/bin/sh
# SPDX-License-Identifier: AGPL-3.0-only
#
# Swellwright node installer: installs and hardens a Remnawave node on Debian or Ubuntu.
#
#   Internet -> HAProxy (SNI routing, public IP:443)
#                 |- node domain ----> remnanode container (Xray on 127.0.0.1:443)
#                 |                       \-> nginx "SelfSNI" site (unix socket, PROXY protocol)
#                 \- any other SNI, or none -> nginx default site (404) on 127.0.0.1:8444
#
# Usage:        sudo sh install.sh [options] [action]
# Actions:      full redeploy preflight base system hostname firewall fail2ban docker apiacl certsync nginx haproxy node
#               verify ssh rename menu help version demo        (no action: the menu)
# Options:      --env-file FILE     read parameters from FILE (NAME=value lines, never executed)
#               --non-interactive   never ask; a missing required parameter stops the run
# Parameters:   NODE_DOMAIN NODE_IP NODE_PORT SECRET_KEY PANEL_ALLOW_IP SSH_PORT CERTSYNC_PUBKEY NODE_IMAGE_TAG ...
#               `sh install.sh help` lists them all; the same list is in manifest.json and the README.
# Exit codes:   0 success, 1 error (the run stopped), 2 the checks of verify or preflight found a failure.
#
# This file is a Swellwright artifact: immutable once released, shipped to a server and verified by its SHA-256 from
# manifest.json. The manifest is generated from the `#@` lines below by scripts/artifact-manifest.mjs; do not edit it by hand.
#
# Design rules: one function per step; every change to the system goes through run_cmd, q, write_file or apt_install;
# every file path under /etc, /opt, /var, /home is written as $R/path so that the test suite can run all steps in a
# temporary root with stubbed commands (SW_TEST_ROOT is for tests only). Nothing is ever evaluated from a file or a
# parameter: values are validated and only then used in configuration files.

set -u
# Preserve the interface without letting child commands inherit these two environment variables.
set +a
unset _input_node_secret _input_admin_secret
_input_node_secret=${SECRET_KEY:-}; _input_admin_secret=${NEW_USER_PASSWORD:-}
unset SECRET_KEY NEW_USER_PASSWORD
SECRET_KEY=$_input_node_secret; NEW_USER_PASSWORD=$_input_admin_secret
unset _input_node_secret _input_admin_secret
RUN_UID=$(id -u) || exit 1
unset VERIFY_STAT
if [ "$RUN_UID" = 0 ]; then
    unset SW_TEST_ROOT SW_SOURCE_ONLY SW_TTY_IN SW_TTY_OUT
    TMPDIR=/run
    export TMPDIR
fi

INSTALLER_VERSION=1.3.0

DEFAULT_NODE_PORT=62050
# The node image is pinned (never :latest). Update the default with the artifact version when the supported node release changes.
DEFAULT_NODE_IMAGE_TAG=3.4.6
DEFAULT_HAPROXY_VERSION=3.2

#@meta {"name":"node-installer","description":"Installs and hardens a Remnawave node: firewall, Docker, HAProxy SNI routing, nginx default site, the node container and the checks.","interpreter":"sh","minOs":"debian 12 / ubuntu 22.04"}

# Steps, in the order the manifest lists them. inFull: run by `full`, in this order (see PHASES below).
#@step {"id":"preflight","title":"Preflight checks","readOnly":true,"needsRoot":true,"inFull":false,"params":[],"requires":[]}
#@step {"id":"base","title":"Base packages and system upgrade","readOnly":false,"needsRoot":true,"inFull":true,"params":["BASE_UPGRADE"],"requires":[]}
#@step {"id":"system","title":"System tuning: BBR, journald, NTP","readOnly":false,"needsRoot":true,"inFull":true,"params":[],"requires":[]}
#@step {"id":"hostname","title":"Host name and /etc/hosts","readOnly":false,"needsRoot":true,"inFull":true,"params":["NODE_DOMAIN","NODE_IP"],"requires":["NODE_DOMAIN","NODE_IP"]}
#@step {"id":"firewall","title":"Firewall (UFW)","readOnly":false,"needsRoot":true,"inFull":true,"params":["SSH_PORT","NODE_PORT","PANEL_ALLOW_IP"],"requires":["PANEL_ALLOW_IP"]}
#@step {"id":"fail2ban","title":"fail2ban for SSH","readOnly":false,"needsRoot":true,"inFull":true,"params":["SSH_PORT","PANEL_ALLOW_IP","FAIL2BAN_IGNORE_EXTRA"],"requires":[]}
#@step {"id":"docker","title":"Docker","readOnly":false,"needsRoot":true,"inFull":true,"params":["DOCKER_SOURCE"],"requires":[]}
#@step {"id":"apiacl","title":"Node API port open to the panel only (DOCKER-USER and UFW)","readOnly":false,"needsRoot":true,"inFull":true,"params":["NODE_PORT","PANEL_ALLOW_IP"],"requires":["PANEL_ALLOW_IP"]}
#@step {"id":"certsync","title":"Certificate receiver (restricted rsync key)","readOnly":false,"needsRoot":true,"inFull":true,"params":["CERTSYNC_PUBKEY","NODE_DOMAIN"],"requires":["CERTSYNC_PUBKEY","NODE_DOMAIN"]}
#@step {"id":"nginx","title":"nginx: SelfSNI site and default site","readOnly":false,"needsRoot":true,"inFull":true,"params":["NODE_DOMAIN"],"requires":["NODE_DOMAIN"]}
#@step {"id":"haproxy","title":"HAProxy: SNI routing with a default backend","readOnly":false,"needsRoot":true,"inFull":true,"params":["NODE_DOMAIN","NODE_IP","HAPROXY_SOURCE","HAPROXY_VERSION"],"requires":["NODE_DOMAIN","NODE_IP"]}
#@step {"id":"node","title":"Remnawave node container (guarded systemd startup; run apiacl first)","readOnly":false,"needsRoot":true,"inFull":true,"params":["NODE_PORT","SECRET_KEY","SECRET_KEY_FILE","NODE_IMAGE_TAG"],"requires":["SECRET_KEY"]}
#@step {"id":"verify","title":"Verify the node","readOnly":true,"needsRoot":true,"inFull":true,"params":["NODE_DOMAIN","NODE_IP","NODE_PORT","NODE_IMAGE_TAG","PANEL_ALLOW_IP"],"requires":[]}
#@step {"id":"ssh","title":"SSH: administrator account, keys, root and password login","readOnly":false,"needsRoot":true,"inFull":false,"params":["SSH_PHASE","NEW_USER","NEW_USER_PUBKEY","NEW_USER_PUBKEY2","NEW_USER_PASSWORD","NEW_USER_PASSWORD_FILE","SSH_DISABLE_ROOT","SSH_DISABLE_PASSWORD"],"requires":["NEW_USER","NEW_USER_PUBKEY"]}
#@step {"id":"rename","title":"Rename the node on this server","readOnly":false,"needsRoot":true,"inFull":false,"params":["NODE_DOMAIN","RENAME_FROM","RENAME_ALIAS","NODE_IP"],"requires":["NODE_DOMAIN"]}
#@step {"id":"uninstall","title":"Uninstall: the server as before this installation (--plan reads only, --apply changes)","readOnly":false,"needsRoot":true,"inFull":false,"params":[],"requires":[]}

# Parameters. pattern and default may name a constant of this file as "@NAME": the manifest takes its text from the
# assignment below, so the validators and the manifest cannot drift. group node: read from the environment, an
# env file or the saved configuration; group installer: environment or option only.
#@param {"name":"NODE_DOMAIN","group":"node","description":"Public domain name of the node: SNI, host name and SelfSNI site. Upper case is converted to lower case.","secret":false,"pattern":"@RE_DOMAIN","example":"node1.example.com"}
#@param {"name":"NODE_IP","group":"node","description":"Public IPv4 address of this server; HAProxy binds it on port 443.","secret":false,"pattern":"@RE_IPV4","example":"192.0.2.10"}
#@param {"name":"NODE_PORT","group":"node","description":"TCP port of the node API (panel to node); not 80, 443 or 8444. Changing an existing managed port is not supported.","secret":false,"pattern":"@RE_PORT","default":"@DEFAULT_NODE_PORT","example":"62050"}
#@param {"name":"SECRET_KEY","group":"node","description":"Node secret key from the panel (the SECRET_KEY of the compose file the panel shows for the node). 16 to 8192 characters of letters, digits and + / = _ . : -. Kept only in the compose file, mode 600. Or give SECRET_KEY_FILE.","secret":true,"pattern":"@RE_SECRET"}
#@param {"name":"SECRET_KEY_FILE","group":"node","description":"Path of a file that holds the node secret key instead of SECRET_KEY: a regular file (not a link) owned by root or by the user running the installer, mode 600 or 400, one line, at most 16 KiB. Giving both is refused. Also the option --secret-file SECRET_KEY=PATH.","secret":false,"pattern":"@RE_PATH","example":"/run/secrets/node-secret-key"}
#@param {"name":"PANEL_ALLOW_IP","group":"node","description":"IPv4 addresses (space separated) that may reach the node API port: the panel. Nobody else can.","secret":false,"pattern":"@RE_IPV4_LIST","example":"192.0.2.20 198.51.100.7"}
#@param {"name":"SSH_PORT","group":"node","description":"SSH port that the firewall keeps open. Default: the port sshd reports, else 22.","secret":false,"pattern":"@RE_PORT","default":"22","example":"22"}
#@param {"name":"CERTSYNC_PUBKEY","group":"node","description":"Public key of whatever delivers certificates to /opt/certs. Installed for the user certsync, limited to rrsync in that directory (command=, restrict). Empty: the receiver is not set up and full skips it.","secret":false,"pattern":"@RE_PUBKEY","example":"ssh-ed25519 AAAA... sender@example"}
#@param {"name":"NODE_IMAGE_TAG","group":"node","description":"Explicit release tag of the remnawave/node image. Floating tags such as latest and nightly are refused. Tags are not digest pins.","secret":false,"pattern":"@RE_TAG","default":"@DEFAULT_NODE_IMAGE_TAG","example":"3.4.6"}
#@param {"name":"FAIL2BAN_IGNORE_EXTRA","group":"node","description":"Extra IPv4 addresses or CIDR ranges (prefix 8 to 32, space separated) that fail2ban never bans, for example the Swellwright server.","secret":false,"pattern":"@RE_IPV4_CIDR_LIST","example":"192.0.2.0/24 198.51.100.7"}
#@param {"name":"BASE_UPGRADE","group":"node","description":"Run apt upgrade in the base step.","secret":false,"enum":["yes","no"],"default":"yes"}
#@param {"name":"DOCKER_SOURCE","group":"node","description":"Docker's apt repository with a pinned signing key. The convenience script is not supported.","secret":false,"enum":["apt"],"default":"apt"}
#@param {"name":"HAPROXY_SOURCE","group":"node","description":"auto: the PPA on Ubuntu, the distribution package on Debian. ppa: the vbernat PPA of HAPROXY_VERSION. distro: the distribution package.","secret":false,"enum":["auto","ppa","distro"],"default":"auto"}
#@param {"name":"HAPROXY_VERSION","group":"node","description":"HAProxy series for the PPA (major.minor).","secret":false,"pattern":"@RE_VERSION2","default":"@DEFAULT_HAPROXY_VERSION","example":"3.2"}
#@param {"name":"SSH_PHASE","group":"node","description":"user: create the administrator and its keys. root: close the requested login methods, only with a terminal and a confirmed fresh administrator login with root access. all: both.","secret":false,"enum":["user","root","all"],"default":"all"}
#@param {"name":"NEW_USER","group":"node","description":"Administrator account with sudo. Before root or password login is closed (SSH_PHASE=root or all) it names the administrator whose key login must work. Not root and not certsync.","secret":false,"pattern":"@RE_USER","example":"admin"}
#@param {"name":"NEW_USER_PUBKEY","group":"node","description":"Public SSH key of the administrator. Before root or password login is closed it must be a key in the key file of NEW_USER that gives a shell.","secret":false,"pattern":"@RE_PUBKEY","example":"ssh-ed25519 AAAA... admin@example"}
#@param {"name":"NEW_USER_PUBKEY2","group":"node","description":"Optional second (backup) public SSH key of the administrator.","secret":false,"pattern":"@RE_PUBKEY","example":"ssh-ed25519 AAAA... backup@example"}
#@param {"name":"NEW_USER_PASSWORD","group":"node","description":"Password of a newly created administrator (sudo needs it). Required without a terminal. Only through the environment, an env file or NEW_USER_PASSWORD_FILE, never logged.","secret":true,"pattern":"@RE_PASSWORD"}
#@param {"name":"NEW_USER_PASSWORD_FILE","group":"node","description":"Path of a file that holds the password of the new administrator instead of NEW_USER_PASSWORD: same rules as SECRET_KEY_FILE. Giving both is refused. Also the option --secret-file NEW_USER_PASSWORD=PATH.","secret":false,"pattern":"@RE_PATH","example":"/run/secrets/admin-password"}
#@param {"name":"SSH_DISABLE_ROOT","group":"node","description":"Close root login over SSH (only when an administrator can really log in: see the README, section SSH).","secret":false,"enum":["yes","no"],"default":"yes"}
#@param {"name":"SSH_DISABLE_PASSWORD","group":"node","description":"Close password login over SSH (only when an administrator can really log in with a key). Check the key login in another window first.","secret":false,"enum":["yes","no"],"default":"no"}
#@param {"name":"RENAME_FROM","group":"node","description":"The former domain in the rename step. Default: the domain from the saved configuration.","secret":false,"pattern":"@RE_DOMAIN","example":"node1.example.com"}
#@param {"name":"RENAME_ALIAS","group":"node","description":"Domains (space separated) that nginx and HAProxy keep accepting besides the new one, until clients have the new name.","secret":false,"pattern":"@RE_DOMAIN_LIST","example":"node1.example.com"}
#@param {"name":"INSTALL_MODE","group":"node","description":"new: a node that is not in the panel yet. redeploy: an existing node on a new or reinstalled server (changes the closing checklist).","secret":false,"enum":["new","redeploy"],"default":"new"}
#@param {"name":"SW_NONINTERACTIVE","group":"installer","description":"1: never ask; a missing required parameter stops the run.","secret":false,"enum":["0","1"],"default":"0"}
#@param {"name":"SW_ENV_FILE","group":"installer","description":"File with NAME=value lines for the parameters above (the option --env-file does the same). Mode 600, owned by root.","secret":false,"example":"/root/node.env"}
#@param {"name":"SW_VERBOSE","group":"installer","description":"1: show the output of apt and docker on the screen (it always goes to the journal).","secret":false,"enum":["0","1"],"default":"0"}
#@param {"name":"SW_ASCII","group":"installer","description":"1: plain ASCII symbols instead of Unicode ones.","secret":false,"enum":["0","1"],"default":"0"}
#@param {"name":"NO_COLOR","group":"installer","description":"Any non-empty value switches colours off (no-color.org).","secret":false,"example":"1"}

# Parameters read from the environment, an env file and the saved configuration (the group node above).
PARAM_NAMES="NODE_DOMAIN NODE_IP NODE_PORT SECRET_KEY SECRET_KEY_FILE PANEL_ALLOW_IP SSH_PORT CERTSYNC_PUBKEY NODE_IMAGE_TAG FAIL2BAN_IGNORE_EXTRA BASE_UPGRADE DOCKER_SOURCE HAPROXY_SOURCE HAPROXY_VERSION SSH_PHASE NEW_USER NEW_USER_PUBKEY NEW_USER_PUBKEY2 NEW_USER_PASSWORD NEW_USER_PASSWORD_FILE SSH_DISABLE_ROOT SSH_DISABLE_PASSWORD RENAME_FROM RENAME_ALIAS INSTALL_MODE"
# The parameters that are secrets (the manifest says secret: true). Each can be given as NAME_FILE=path instead of NAME.
SECRET_PARAMS="SECRET_KEY NEW_USER_PASSWORD"
# The largest file that may hold a secret (the longest secret is 8192 characters).
SECRET_FILE_MAX=16384
# Parameters that are saved to the configuration file (never a secret).
SAVED_PARAMS="NODE_DOMAIN NODE_IP NODE_PORT SSH_PORT CERTSYNC_PUBKEY PANEL_ALLOW_IP FAIL2BAN_IGNORE_EXTRA"
# What `full` runs, in this order.
PHASES="base system hostname firewall fail2ban docker apiacl certsync nginx haproxy node verify"

# Validators: extended regular expressions for grep -E, ASCII only. A value that contains a line break never matches.
RE_DOMAIN='^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})$'
RE_IPV4='^((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$'
RE_IPV4_LIST='^((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])( ((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9]))*$'
RE_IPV4_CIDR_LIST='^((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(/(8|9|[12][0-9]|3[0-2]))?( ((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(/(8|9|[12][0-9]|3[0-2]))?)*$'
RE_PORT='^([1-9][0-9]{0,3}|[1-5][0-9]{4}|6[0-4][0-9]{3}|65[0-4][0-9]{2}|655[0-2][0-9]|6553[0-5])$'
# No large upper bound in a pattern: grep -E expands {16,8192} into thousands of states and needs half a minute to compile it. The upper limit is checked by v_secret.
RE_SECRET='^[A-Za-z0-9+/=_.:-]{16,}$'
RE_PUBKEY='^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/]{16,}={0,3}( [A-Za-z0-9@._:+=/ -]{1,128})?$'
RE_TAG='^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$'
RE_VERSION2='^[0-9]{1,2}\.[0-9]{1,2}$'
RE_USER='^[a-z_][a-z0-9_-]{0,31}$'
RE_PASSWORD='^[ -~]{8,128}$'
RE_DOMAIN_LIST='^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59})( ([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{1,59}))*$'
# An absolute path of plain characters (no space, quote or shell syntax); the length is checked by v_path.
RE_PATH='^/[A-Za-z0-9._/@+=,:-]+$'

# Paths. R is empty in production. The names without $R are what configuration files and commands see.
R=${SW_TEST_ROOT:-}
CONF_FILE=$R/etc/swellwright-node-installer.conf
LOG_FILE=$R/var/log/swellwright-node-installer.log
# The journal by name, also in a run that does not write it (LOG_FILE is /dev/null then).
LOG_FILE_REAL=$LOG_FILE
LOCK_FILE=$R/run/swellwright-node-installer.lock
# The state of the installer's own operations, and nothing else: a directory of root with mode 700 (see state_ready). It holds
# the marks of configurations written but not yet applied (pending/), the staging copies of the files being written (stage/,
# emptied by every changing run) and the way back of a node replacement (node/). A file that holds a secret exists only here
# or as the final file.
STATE_DIR=$R/var/lib/swellwright-node-installer
PENDING_DIR=$STATE_DIR/pending
STAGE_DIR=$STATE_DIR/stage
NODE_STATE=$STATE_DIR/node
# The compose file of a replacement before it is published (Compose validates it and gives its hash while the running node
# keeps its own file). A staging copy: the next run removes one that a killed run left.
NODE_CANDIDATE=$STAGE_DIR/node-candidate.yml
# The way back of a replacement: the compose file of the node being replaced, "IMAGE_ID CONFIG_HASH INTENT" of its container
# (INTENT 1: it is meant to run), and the phase (replacing, restoring). Kept until the new or the restored node is ready.
NODE_PREV_YML=$NODE_STATE/previous.yml
NODE_PREV_IDS=$NODE_STATE/previous.ids
NODE_PHASE=$NODE_STATE/phase
CERT_DIR=/opt/certs
CERT_FILE=fullchain.cer
KEY_FILE=private.key
CERT_USER=certsync
SITE_ROOT=/var/www/html/site
NODE_DIR=/opt/remnanode
NODE_CONTAINER=remnanode
NGINX_SOCK=/dev/shm/nginx.sock
DECOY_PORT=8444
API_ACL_CONF=/etc/sw-node-api-allow.conf
API_ACL_BIN=/usr/local/sbin/sw-node-api-acl.sh
API_ACL_UNIT=/etc/systemd/system/sw-node-api-acl.service
NODE_START_BIN=/usr/local/sbin/sw-node-lifecycle.sh
NODE_START_UNIT=/etc/systemd/system/sw-node.service
# A started node is ready when its API port accepts connections (a listening socket in its network namespace) and it has kept
# running, unrestarted, with the port open, for NODE_READY_STABLE seconds; it has NODE_READY_TIMEOUT seconds to get there.
NODE_READY_TIMEOUT=90
NODE_READY_STABLE=15
NODE_READY_STEP=3
# Seconds a reloaded nginx or HAProxy has to show a new worker (the sign that it took the configuration).
RELOAD_WAIT=10
# The enabled timer and its backup both survive a reboot until the change is confirmed.
SSH_RB_UNIT=sw-ssh-rollback
SSH_RB_SECONDS=300
SSH_RB_DIR=/var/lib/swellwright-ssh-rollback
# The lock of an SSH change: held by the step while it writes, restarts, undoes or keeps the change, and by the rollback
# script while it restores; never while the step waits for an answer.
SSH_RB_LOCK=/run/swellwright-ssh-rollback.lock
SSH_RB_FILES="/etc/ssh/sshd_config /etc/ssh/sshd_config.d/00-sw-hardening.conf /etc/ssh/sshd_config.d/01-sw-keys-only.conf"
# How many old copies of a file that holds a secret are kept (each with the secret removed).
SECRET_BACKUPS_KEEP=3
# Fingerprints of the primary keys that sign the packages; a downloaded key is accepted only if it carries one of them.
DOCKER_KEY_FPRS="9DC858229FC7DD38854AE2D88D81803C0EBFCD88"
NGINX_KEY_FPRS="573BFD6B3D8FBC641079A6ABABF5BD827BD9BF62 8540A6F18833A80E9C1653A42FD21310B49F6B46 9E9BE90EACBCDE69FE9B204CBCDCD8A38D88A2B3"

ASKED=""
NL='
'
CR=$(printf '\r')
export DEBIAN_FRONTEND=noninteractive

# ---------------------------------------------------------------- appearance

ESC=$(printf '\033')
UI_TTY=0; UI_COLOR=0; UI_UTF=1
[ -t 1 ] && UI_TTY=1
if [ "${SW_FORCE_COLOR:-0}" = 1 ]; then
    UI_COLOR=1
elif [ "$UI_TTY" = 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != dumb ]; then
    UI_COLOR=1
fi
case "${TERM:-}" in linux) UI_UTF=0 ;; esac
[ "${SW_ASCII:-0}" = 1 ] && UI_UTF=0

if [ "$UI_COLOR" = 1 ]; then
    C_0="${ESC}[0m"; C_B="${ESC}[1m"; C_D="${ESC}[2m"
    C_R="${ESC}[31m"; C_G="${ESC}[32m"; C_Y="${ESC}[33m"; C_BL="${ESC}[34m"; C_C="${ESC}[36m"
    C_W="${ESC}[97m"; C_GR="${ESC}[90m"
else
    C_0=; C_B=; C_D=; C_R=; C_G=; C_Y=; C_BL=; C_C=; C_W=; C_GR=
fi

if [ "$UI_UTF" = 1 ]; then
    S_OK="✔"; S_ERR="✖"; S_WARN="⚠"; S_INFO="ℹ"; S_RUN="▶"; S_DOT="●"; S_RING="○"; S_ARROW="➜"; S_BOX="☐"
    H="─"; V="│"; TL="╭"; TR="╮"; BL="╰"; BR="╯"; DOTS="·"
    SPIN="⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏"
else
    S_OK="+"; S_ERR="x"; S_WARN="!"; S_INFO="i"; S_RUN=">"; S_DOT="*"; S_RING="o"; S_ARROW="->"; S_BOX="[ ]"
    H="-"; V="|"; TL="+"; TR="+"; BL="+"; BR="+"; DOTS="-"
    # shellcheck disable=SC1003
    SPIN='| / - \'
fi

UI_W=72
if [ "$UI_TTY" = 1 ]; then
    _cols=$(tput cols 2>/dev/null || printf 80)
    case "$_cols" in ''|*[!0-9]*) _cols=80 ;; esac
    UI_W=$((_cols - 2))
    [ "$UI_W" -gt 76 ] && UI_W=76
    [ "$UI_W" -lt 56 ] && UI_W=56
fi
KV_W=24
CHK_W=38

# Every label and message of the installer is ASCII, so the length of a string in characters is what ${#} gives.
ulen() { printf '%s' "${#1}"; }
rep() { _n=$2; _s=; while [ "$_n" -gt 0 ]; do _s="$_s$1"; _n=$((_n - 1)); done; printf '%s' "$_s"; }
fmt_dur() { _s=$1; if [ "$_s" -ge 60 ]; then printf '%dm %02ds' $((_s / 60)) $((_s % 60)); else printf '%ds' "$_s"; fi; }

# The journal. Nothing secret is ever passed to these functions.
logf() { printf '%s %s\n' "$(date '+%F %T')" "$*" >>"$LOG_FILE" 2>/dev/null; return 0; }
log()  { printf ' %s%s%s %s\n' "$C_BL" "$S_INFO" "$C_0" "$*"; logf "INFO $*"; }
ok()   { printf ' %s%s%s %s\n' "$C_G" "$S_OK" "$C_0" "$*"; logf "OK $*"; }
note() { printf '   %s%s%s\n' "$C_GR" "$*" "$C_0"; logf "NOTE $*"; }
warn() { printf ' %s%s%s %s\n' "$C_Y" "$S_WARN" "$C_0" "$*" >&2; logf "WARN $*"; }
die()  { printf ' %s%s %s%s\n' "$C_R$C_B" "$S_ERR" "$*" "$C_0" >&2; logf "ERROR $*"; exit 1; }
rule() { printf '%s%s%s\n' "$C_GR" "$(rep "$H" "$UI_W")" "$C_0"; }
dimcat() { while IFS= read -r _dl; do printf '     %s%s%s\n' "$C_GR" "$_dl" "$C_0"; done; }
# q: run a command quietly; its output goes to the journal.
q()    { "$@" >>"$LOG_FILE" 2>&1; }

# A step header: "> Step 3/12 - Name" and a rule.
title() {
    _tt=$1
    if [ -n "${STEP_TOTAL:-}" ] && [ "${STEP_N:-0}" -gt 0 ]; then _pre="Step $STEP_N/$STEP_TOTAL $DOTS "; else _pre=; fi
    printf '\n%s%s %s%s%s\n' "$C_C$C_B" "$S_RUN" "$_pre" "$_tt" "$C_0"
    rule
    logf "== $_tt"
}
sect() { printf '\n  %s%s%s\n' "$C_Y$C_B" "$1" "$C_0"; }
kv() {
    _kl=$1; shift
    _pad=$((KV_W - $(ulen "$_kl"))); [ "$_pad" -lt 1 ] && _pad=1
    printf '   %s%s%s%s%s%s%s\n' "$C_GR" "$_kl" "$C_0" "$(rep ' ' "$_pad")" "$C_W" "$*" "$C_0"
}

bx_top() { printf '%s%s%s%s%s\n' "$C_C" "$TL" "$(rep "$H" $((UI_W - 2)))" "$TR" "$C_0"; }
bx_bot() { printf '%s%s%s%s%s\n' "$C_C" "$BL" "$(rep "$H" $((UI_W - 2)))" "$BR" "$C_0"; }
bx_row() {
    _bt=$1; _bc=${2:-}
    _pad=$((UI_W - 4 - $(ulen "$_bt"))); [ "$_pad" -lt 0 ] && _pad=0
    printf '%s%s%s %s%s%s%s %s%s%s\n' "$C_C" "$V" "$C_0" "$_bc" "$_bt" "$C_0" "$(rep ' ' "$_pad")" "$C_C" "$V" "$C_0"
}

# The source address of the default route (the address of a documentation range is only used to ask the kernel for a route).
host_ip() { ip -4 route get 192.0.2.1 2>/dev/null | awk '{for (i = 1; i <= NF; i++) if ($i == "src") { print $(i + 1); exit }}'; }

banner() {
    printf '\n'
    bx_top
    bx_row "Swellwright node installer   v$INSTALLER_VERSION" "$C_B$C_W"
    bx_row "HAProxy / nginx SelfSNI / Remnawave node container" "$C_GR"
    bx_row "Server: $(hostname 2>/dev/null) / $(host_ip)" "$C_GR"
    bx_row "System: ${PRETTY_NAME:-Linux} / kernel $(uname -r)" "$C_GR"
    bx_bot
}

# A spinner: spin PID "description"
spin() {
    _sp=$1; _sd=$2
    while kill -0 "$_sp" 2>/dev/null; do
        for _sf in $SPIN; do
            kill -0 "$_sp" 2>/dev/null || break
            printf '\r %s%s%s %s%s%s ' "$C_C" "$_sf" "$C_0" "$C_D" "$_sd" "$C_0"
            sleep 0.1 2>/dev/null || sleep 1
        done
    done
    printf '\r%s[2K' "$ESC"
}

# run_cmd "description" command args...: the output of the command goes to the journal; the screen shows a spinner and the
# result, and on failure the last lines of the output. Never pass a secret as an argument: arguments are journaled.
run_cmd() {
    _rd=$1; shift
    _ro=$(mktemp) || die "mktemp failed"
    _rt0=$(date +%s)
    logf "RUN $_rd :: $*"
    if [ "${SW_VERBOSE:-0}" = 1 ]; then
        printf ' %s%s%s %s\n' "$C_C" "$S_RUN" "$C_0" "$_rd"
        _rrc=$(mktemp) || die "mktemp failed"
        ( "$@" </dev/null; echo $? >"$_rrc" ) 2>&1 | tee "$_ro"
        _rc=$(cat "$_rrc" 2>/dev/null || echo 1); rm -f "$_rrc"
    elif [ "$UI_TTY" = 1 ]; then
        "$@" >"$_ro" 2>&1 </dev/null &
        _rp=$!
        spin "$_rp" "$_rd"
        wait "$_rp"; _rc=$?
    else
        printf ' %s %s\n' "$S_RUN" "$_rd"
        "$@" >"$_ro" 2>&1 </dev/null; _rc=$?
    fi
    _rdt=$(($(date +%s) - _rt0))
    cat "$_ro" >>"$LOG_FILE" 2>/dev/null
    if [ "$_rc" -eq 0 ]; then
        printf ' %s%s%s %s %s(%s)%s\n' "$C_G" "$S_OK" "$C_0" "$_rd" "$C_GR" "$(fmt_dur "$_rdt")" "$C_0"
    else
        printf ' %s%s%s %s %s(exit code %s, %s)%s\n' "$C_R" "$S_ERR" "$C_0" "$_rd" "$C_GR" "$_rc" "$(fmt_dur "$_rdt")" "$C_0" >&2
        printf '   %slast lines of the output (full journal: %s):%s\n' "$C_GR" "$LOG_FILE" "$C_0" >&2
        tail -n 15 "$_ro" | sed 's/^/     | /' >&2
    fi
    rm -f "$_ro"
    return "$_rc"
}

# A check result: res ok|warn|fail "label" "detail"
R_OK=0; R_WARN=0; R_FAIL=0
res() {
    _rk=$1; _rl=$2; _rdet=${3:-}
    case "$_rk" in
        ok)   _ic="$C_G$S_OK$C_0"; _dc=$C_GR; R_OK=$((R_OK + 1)) ;;
        warn) _ic="$C_Y$S_WARN$C_0"; _dc=$C_Y; R_WARN=$((R_WARN + 1)) ;;
        *)    _ic="$C_R$S_ERR$C_0"; _dc=$C_R; R_FAIL=$((R_FAIL + 1)) ;;
    esac
    _pad=$((CHK_W - $(ulen "$_rl"))); [ "$_pad" -lt 1 ] && _pad=1
    printf '  %s  %s%s%s%s%s\n' "$_ic" "$_rl" "$(rep ' ' "$_pad")" "$_dc" "$_rdet" "$C_0"
    logf "CHECK $_rk | $_rl | $_rdet"
}
res_summary() {
    printf '\n'; rule
    printf '  Total: %s%s %s%s   %s%s %s%s   %s%s %s%s\n' "$C_G" "$S_OK" "$R_OK" "$C_0" "$C_Y" "$S_WARN" "$R_WARN" "$C_0" "$C_R" "$S_ERR" "$R_FAIL" "$C_0"
}

# ---------------------------------------------------------------- parameters

has_ctl() { case $1 in *"$NL"*|*"$CR"*) return 0 ;; esac; return 1; }
re_match() { has_ctl "$1" && return 1; printf '%s\n' "$1" | LC_ALL=C grep -Eq "$2"; }

v_domain() { re_match "$1" "$RE_DOMAIN" && [ "${#1}" -le 253 ]; }
v_domain_list() {
    re_match "$1" "$RE_DOMAIN_LIST" || return 1
    for _d in $1; do [ "${#_d}" -le 253 ] || return 1; done
    return 0
}
v_port() { re_match "$1" "$RE_PORT"; }
v_node_tag() {
    re_match "$1" "$RE_TAG" || return 1
    _node_tag=$(printf '%s' "$1" | LC_ALL=C tr '[:upper:]' '[:lower:]') || return 1
    case $_node_tag in
        latest*|nightly*|main|master|dev|edge|main[._-]*|master[._-]*|dev[._-]*|edge[._-]*) return 1 ;;
    esac
}
v_secret() { re_match "$1" "$RE_SECRET" && [ "${#1}" -le 8192 ]; }
v_path() { re_match "$1" "$RE_PATH" && [ "${#1}" -le 4096 ]; }
v_user() { re_match "$1" "$RE_USER" && [ "$1" != root ] && [ "$1" != "$CERT_USER" ]; }
# A unicast address that can be the address of a server: not 0.x, not loopback, not multicast or above.
ip_usable() {
    _o1=${1%%.*}
    [ "$_o1" -ge 1 ] && [ "$_o1" -le 223 ] && [ "$_o1" -ne 127 ]
}
v_ipv4() { re_match "$1" "$RE_IPV4" && ip_usable "$1"; }
v_ips() {
    re_match "$1" "$RE_IPV4_LIST" || return 1
    for _i in $1; do ip_usable "$_i" || return 1; done
    return 0
}

# param_valid NAME VALUE: 0 if the value is acceptable for the parameter (an empty value is the caller's business).
param_valid() {
    _pv=$2
    case $1 in
        NODE_DOMAIN|RENAME_FROM) v_domain "$_pv" ;;
        RENAME_ALIAS) v_domain_list "$_pv" ;;
        NODE_IP) v_ipv4 "$_pv" ;;
        NODE_PORT) case $_pv in 80|443|8444) return 1 ;; esac; v_port "$_pv" ;;
        SSH_PORT) v_port "$_pv" ;;
        SECRET_KEY) v_secret "$_pv" ;;
        SECRET_KEY_FILE|NEW_USER_PASSWORD_FILE) v_path "$_pv" ;;
        PANEL_ALLOW_IP) v_ips "$_pv" ;;
        CERTSYNC_PUBKEY|NEW_USER_PUBKEY|NEW_USER_PUBKEY2) re_match "$_pv" "$RE_PUBKEY" ;;
        NODE_IMAGE_TAG) v_node_tag "$_pv" ;;
        HAPROXY_VERSION) re_match "$_pv" "$RE_VERSION2" ;;
        FAIL2BAN_IGNORE_EXTRA) re_match "$_pv" "$RE_IPV4_CIDR_LIST" ;;
        NEW_USER) v_user "$_pv" ;;
        NEW_USER_PASSWORD) re_match "$_pv" "$RE_PASSWORD" ;;
        BASE_UPGRADE|SSH_DISABLE_ROOT|SSH_DISABLE_PASSWORD) case $_pv in yes|no) return 0 ;; esac; return 1 ;;
        DOCKER_SOURCE) [ "$_pv" = apt ] ;;
        HAPROXY_SOURCE) case $_pv in auto|ppa|distro) return 0 ;; esac; return 1 ;;
        SSH_PHASE) case $_pv in user|root|all) return 0 ;; esac; return 1 ;;
        INSTALL_MODE) case $_pv in new|redeploy) return 0 ;; esac; return 1 ;;
        SW_NONINTERACTIVE|SW_VERBOSE|SW_ASCII|SW_FORCE_COLOR) case $_pv in 0|1) return 0 ;; esac; return 1 ;;
        *) return 1 ;;
    esac
}

# What a valid value looks like. The value itself is never printed: it may be a secret.
param_hint() {
    case $1 in
        NODE_DOMAIN|RENAME_FROM) echo "a domain name such as node1.example.com (letters, digits, hyphens, dots)" ;;
        RENAME_ALIAS) echo "domain names separated by spaces" ;;
        NODE_IP) echo "a public IPv4 address such as 192.0.2.10" ;;
        NODE_PORT) echo "a TCP port from 1 to 65535 other than 80, 443 and 8444" ;;
        SSH_PORT) echo "a TCP port from 1 to 65535" ;;
        SECRET_KEY) echo "the key from the panel (letters, digits and + / = _ . : -, 16 to 8192 characters)" ;;
        SECRET_KEY_FILE|NEW_USER_PASSWORD_FILE) echo "an absolute path of letters, digits and . _ / @ + = , : - (up to 4096 characters)" ;;
        PANEL_ALLOW_IP) echo "IPv4 addresses separated by spaces (not 0.x, 127.x or 224 and above)" ;;
        CERTSYNC_PUBKEY|NEW_USER_PUBKEY|NEW_USER_PUBKEY2) echo "a public key: ssh-ed25519, ssh-rsa or ecdsa-sha2-nistp256/384/521, the key, an optional comment" ;;
        NODE_IMAGE_TAG) echo "a Docker image tag (letters, digits, _ . -, up to 128 characters)" ;;
        HAPROXY_VERSION) echo "a version such as 3.2 (major.minor)" ;;
        FAIL2BAN_IGNORE_EXTRA) echo "IPv4 addresses or CIDR ranges (prefix 8 to 32) separated by spaces" ;;
        NEW_USER) echo "a lower-case account name of up to 32 characters, not root and not $CERT_USER" ;;
        NEW_USER_PASSWORD) echo "8 to 128 printable ASCII characters" ;;
        BASE_UPGRADE|SSH_DISABLE_ROOT|SSH_DISABLE_PASSWORD) echo "yes or no" ;;
        DOCKER_SOURCE) echo "apt (the convenience script is not supported)" ;;
        HAPROXY_SOURCE) echo "auto, ppa or distro" ;;
        SSH_PHASE) echo "user, root or all" ;;
        INSTALL_MODE) echo "new or redeploy" ;;
        SW_NONINTERACTIVE|SW_VERBOSE|SW_ASCII|SW_FORCE_COLOR) echo "0 or 1" ;;
        *) echo "a known parameter" ;;
    esac
}

is_param() { case " $PARAM_NAMES " in *" $1 "*) return 0 ;; esac; return 1; }

# Whitespace and case that do not change the meaning are normalised before validation.
param_normalize() {  # param_normalize NAME VALUE -> the normalised value on stdout
    case $1 in
        NODE_DOMAIN|RENAME_FROM) printf '%s' "$2" | tr '[:upper:]' '[:lower:]' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' ;;
        RENAME_ALIAS) printf '%s' "$2" | tr '[:upper:]' '[:lower:]' | tr ',\t' '  ' | tr -s ' ' | sed 's/^ //; s/ $//' ;;
        PANEL_ALLOW_IP|FAIL2BAN_IGNORE_EXTRA) printf '%s' "$2" | tr ',\t' '  ' | tr -s ' ' | sed 's/^ //; s/ $//' ;;
        NODE_IP|NODE_PORT|SSH_PORT|NODE_IMAGE_TAG|HAPROXY_VERSION|NEW_USER) printf '%s' "$2" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' ;;
        CERTSYNC_PUBKEY|NEW_USER_PUBKEY|NEW_USER_PUBKEY2) printf '%s' "$2" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//' ;;
        *) printf '%s' "$2" ;;
    esac
}

# set_param_if_empty NAME VALUE: used for the environment file and the saved configuration, which never beat a value that was given.
set_param_if_empty() {
    eval "_cur=\${$1:-}"
    [ -n "$_cur" ] || eval "$1=\$2"
}

# Reads NAME=value lines. Nothing in the file is executed: a line is split at the first =, the name must be a known
# parameter, one pair of matching quotes around the value is removed. strict: an unknown name stops the run (an env file);
# otherwise it is skipped (the saved configuration of a newer or older installer).
load_params_file() {  # load_params_file FILE strict|lenient
    _lf=$1; _lm=$2
    [ -f "$_lf" ] || die "Parameter file not found: $_lf"
    while IFS= read -r _l || [ -n "$_l" ]; do
        _l=$(printf '%s' "$_l" | sed 's/\r$//; s/^[[:space:]]*//')
        case $_l in ''|'#'*) continue ;; esac
        _l=${_l#export }
        case $_l in *=*) ;; *) [ "$_lm" = strict ] && die "Parameter file $_lf: a line without ="; continue ;; esac
        _k=${_l%%=*}
        _v=${_l#*=}
        if ! is_param "$_k"; then
            [ "$_lm" = strict ] && die "Parameter file $_lf: unknown parameter $_k"
            continue
        fi
        case $_v in
            \"*\") _v=${_v#\"}; _v=${_v%\"} ;;
            \'*\') _v=${_v#\'}; _v=${_v%\'} ;;
        esac
        set_param_if_empty "$_k" "$_v"
    done <"$_lf"
}

# The environment file must not be readable or writable by others: it can hold the node secret and a password.
check_env_file() {
    [ -f "$1" ] || die "Parameter file not found: $1"
    _em=$(stat -c '%a' "$1" 2>/dev/null) || die "Cannot read the mode of $1"
    case $_em in 600|400|0600|0400) ;; *) die "$1 must have mode 600 (it is $_em): it may hold secrets" ;; esac
    _eo=$(stat -c '%u' "$1" 2>/dev/null)
    [ "$_eo" = "$(id -u)" ] || die "$1 must be owned by the user running the installer"
}

# A secret can be given as a file: NAME_FILE=path instead of NAME (the environment, an env file or the option --secret-file
# NAME=path). The file is read here, once, before anything is validated. It must be a regular file (a link is refused: the
# caller named a file, not what it points to), owned by root or by the user running the installer, mode 600 or 400, one line
# (one final line break is removed) and not larger than SECRET_FILE_MAX. Giving NAME as well is refused as ambiguous. The
# value is never printed; the journal says only that a file was used.
resolve_secret_files() {
    for _sn in $SECRET_PARAMS; do
        eval "_sv=\${$_sn:-}; _sf=\${${_sn}_FILE:-}"
        [ -n "$_sf" ] || continue
        [ -z "$_sv" ] || die "$_sn and ${_sn}_FILE are both given: give only one of them (the file is the safer way)"
        v_path "$_sf" || die "${_sn}_FILE: expected $(param_hint "${_sn}_FILE")"
        [ ! -L "$_sf" ] || die "${_sn}_FILE: $_sf is a symbolic link: give the file itself"
        [ -e "$_sf" ] || die "${_sn}_FILE: $_sf does not exist"
        [ -f "$_sf" ] || die "${_sn}_FILE: $_sf is not a regular file"
        _sm=$(stat -c '%a' "$_sf" 2>/dev/null) || die "Cannot read the mode of $_sf"
        case $_sm in 600|400|0600|0400) ;; *) die "${_sn}_FILE: $_sf must have mode 600 or 400 (it is $_sm): it holds a secret" ;; esac
        _so=$(stat -c '%u' "$_sf" 2>/dev/null) || die "Cannot read the owner of $_sf"
        case $_so in 0|"$(id -u)") ;; *) die "${_sn}_FILE: $_sf must be owned by root or by the user running the installer" ;; esac
        _ss=$(stat -c '%s' "$_sf" 2>/dev/null) || die "Cannot read the size of $_sf"
        [ "$_ss" -gt 0 ] || die "${_sn}_FILE: $_sf is empty"
        [ "$_ss" -le "$SECRET_FILE_MAX" ] || die "${_sn}_FILE: $_sf is larger than $SECRET_FILE_MAX bytes"
        _sl=; _sx=
        { IFS= read -r _sl; IFS= read -r _sx; _sr=$?; } <"$_sf"
        { [ "$_sr" -ne 0 ] && [ -z "$_sx" ]; } || die "${_sn}_FILE: $_sf must hold one line (one final line break is allowed)"
        [ -n "$_sl" ] || die "${_sn}_FILE: $_sf is empty"
        eval "$_sn=\$_sl"
        ASKED="$ASKED $_sn"
        note "$_sn is read from ${_sn}_FILE ($_sf)"
    done
    _sl=; _sx=
}

# --secret-file NAME=PATH is the same as NAME_FILE=PATH (an option beats the environment).
secret_file_option() {
    case $1 in *=*) ;; *) die "--secret-file needs NAME=PATH, for example SECRET_KEY=/run/secrets/node-secret-key" ;; esac
    _on=${1%%=*}
    case " $SECRET_PARAMS " in *" $_on "*) ;; *) die "--secret-file: $_on is not a secret parameter (they are: $SECRET_PARAMS)" ;; esac
    eval "${_on}_FILE=\${1#*=}"
}

param_check() {
    eval "_pc=\${$1:-}"
    [ -z "$_pc" ] && return 0
    param_valid "$1" "$_pc" || die "Invalid value for $1: expected $(param_hint "$1")"
}

# Normalise, then validate, every parameter that has a value. Called once before any step.
validate_params() {
    for _p in $PARAM_NAMES SW_NONINTERACTIVE SW_VERBOSE SW_ASCII; do
        eval "_pv0=\${$_p:-}"
        [ -n "$_pv0" ] || continue
        case $_p in SW_*) ;; *) _pv1=$(param_normalize "$_p" "$_pv0"); eval "$_p=\$_pv1" ;; esac
        param_check "$_p"
    done
}

# Defaults come last: the environment, the env file and the saved configuration all beat them.
apply_defaults() {
    : "${BASE_UPGRADE:=yes}" "${DOCKER_SOURCE:=apt}" "${HAPROXY_SOURCE:=auto}" "${HAPROXY_VERSION:=$DEFAULT_HAPROXY_VERSION}"
    : "${NODE_IMAGE_TAG:=$DEFAULT_NODE_IMAGE_TAG}" "${SSH_PHASE:=all}" "${SSH_DISABLE_ROOT:=yes}" "${SSH_DISABLE_PASSWORD:=no}"
    : "${INSTALL_MODE:=new}" "${NODE_PORT:=$DEFAULT_NODE_PORT}"
}

conf_get() { sed -n "s/^$1='\\(.*\\)'\$/\\1/p" "$CONF_FILE" 2>/dev/null | head -n1; }

confirmed_panel() {
    if [ -f "$R$API_ACL_CONF" ]; then
        sed -n 's/^ALLOW_SRC="\(.*\)"$/\1/p' "$R$API_ACL_CONF"
    else
        conf_get PANEL_ALLOW_IP
    fi
}

panel_set() { printf '%s\n' "$1" | tr ' ' '\n' | LC_ALL=C sort -u; }
panel_destination_guard() {
    _confirmed_panel=$(confirmed_panel)
    if [ -e "$R$API_ACL_CONF" ] && ! v_ips "$_confirmed_panel"; then
        die "Cannot determine the confirmed panel addresses from the ACL configuration"
    fi
    if [ -n "$_confirmed_panel" ] && [ -n "${PANEL_ALLOW_IP:-}" ] &&
       [ "$(panel_set "$PANEL_ALLOW_IP")" != "$(panel_set "$_confirmed_panel")" ]; then
        die "The requested PANEL_ALLOW_IP differs from the confirmed panel addresses; run apiacl to change them"
    fi
    [ -z "$_confirmed_panel" ] || PANEL_ALLOW_IP=$_confirmed_panel
}

save_conf() {
    (
        umask 077
        # The ACL file is authoritative once deployed. The first firewall can seed a
        # default before Docker is installed; only the ACL step can rotate it.
        case ${1:-} in
            firewall) ;;
            node|full|apiacl) PANEL_ALLOW_IP=$(confirmed_panel) ;;
            *) NODE_PORT=$(conf_get NODE_PORT); PANEL_ALLOW_IP=$(confirmed_panel) ;;
        esac
        _saved_tmp=$(mktemp "$CONF_FILE.XXXXXX") || exit 1
        trap 'rm -f "$_saved_tmp"' EXIT
        trap 'exit 1' HUP INT TERM
        {
            echo "# swellwright node installer: saved parameters (the node secret is kept only in the compose file)"
            for _v in $SAVED_PARAMS; do
                eval "_x=\${$_v:-}"
                [ -n "$_x" ] && printf "%s='%s'\\n" "$_v" "$_x"
            done
            :
        } >"$_saved_tmp" && undo_write "$CONF_FILE" "$_saved_tmp" && mv -fT "$_saved_tmp" "$CONF_FILE"
    ) || {
        warn "Could not write $CONF_FILE"
        [ "${1:-}" != apiacl ]
    }
}

# ---------------------------------------------------------------- input

# Interactive input comes from the terminal through two descriptors opened once: 3 for answers, 4 for prompts.
NONINTERACTIVE=0
DEFER_PANEL_UFW=0

is_asked() { case " $ASKED " in *" $1 "*) return 0 ;; esac; return 1; }
prompt_q() { printf ' %s?%s %s' "$C_C$C_B" "$C_0" "$*" >&4; }
tty_say() { [ "$NONINTERACTIVE" = 1 ] && return 0; printf "$@" >&4; }

# ask NAME "prompt" [default] [optional]: a value that is already set is validated and used (with a terminal it is
# offered once as the default); without a terminal a missing value without a default stops the run, unless the
# value is optional. An optional value may be answered with nothing.
ask() {
    _an=$1; _ap=$2; _ad=${3:-}; _ao=${4:-}
    eval "_ac=\${$_an:-}"
    if [ -n "$_ac" ]; then
        if [ "$NONINTERACTIVE" = 1 ] || is_asked "$_an"; then param_check "$_an"; return 0; fi
        _ad=$_ac
    elif [ "$NONINTERACTIVE" = 1 ]; then
        if [ -n "$_ad" ]; then
            eval "$_an=\$_ad"
            param_check "$_an"
            return 0
        fi
        [ -n "$_ao" ] && return 0
        die "$_an is required: set it in the environment or in the --env-file file"
    fi
    while :; do
        if [ -n "$_ad" ]; then
            printf ' %s?%s %s %s[%s]%s: ' "$C_C$C_B" "$C_0" "$_ap" "$C_GR" "$_ad" "$C_0" >&4
        elif [ -n "$_ao" ]; then
            printf ' %s?%s %s %s(Enter: skip)%s: ' "$C_C$C_B" "$C_0" "$_ap" "$C_GR" "$C_0" >&4
        else
            printf ' %s?%s %s: ' "$C_C$C_B" "$C_0" "$_ap" >&4
        fi
        IFS= read -r _a <&3 || die "No input for $_an"
        [ -n "$_a" ] || _a=$_ad
        if [ -z "$_a" ]; then
            [ -n "$_ao" ] && { ASKED="$ASKED $_an"; return 0; }
            warn "A value is required"
            continue
        fi
        _a=$(param_normalize "$_an" "$_a")
        if ! param_valid "$_an" "$_a"; then warn "Not valid: expected $(param_hint "$_an")"; continue; fi
        break
    done
    eval "$_an=\$_a"
    ASKED="$ASKED $_an"
}

# confirm "question" [default y|n]: asks with a terminal; without one it answers with the default.
confirm() {
    _p=$1; _d=${2:-y}
    [ "$NONINTERACTIVE" = 1 ] && { [ "$_d" = y ]; return; }
    if [ "$_d" = y ]; then
        printf ' %s?%s %s %s[Y/n]%s: ' "$C_C$C_B" "$C_0" "$_p" "$C_GR" "$C_0" >&4
    else
        printf ' %s?%s %s %s[y/N]%s: ' "$C_C$C_B" "$C_0" "$_p" "$C_GR" "$C_0" >&4
    fi
    IFS= read -r _a <&3 || _a=
    [ -n "$_a" ] || _a=$_d
    case "$_a" in y|Y|yes|YES|Yes) return 0 ;; *) return 1 ;; esac
}

ask_domain() { ask NODE_DOMAIN "Node domain (SNI, host name, SelfSNI), for example node1.example.com"; }

# IPv4 addresses of the interfaces (global scope), one per line.
local_ips() { ip -4 -o addr show scope global 2>/dev/null | awk '{sub(/\/.*/, "", $4); print $4}'; }

ask_node_ip() {
    if [ -n "${NODE_IP:-}" ] && { is_asked NODE_IP || [ "$NONINTERACTIVE" = 1 ]; }; then return 0; fi
    ask_domain
    _ips=$(local_ips)
    _dns=$(getent ahostsv4 "$NODE_DOMAIN" 2>/dev/null | awk 'NR==1{print $1}')
    _def=
    if [ -n "$_dns" ] && printf '%s\n' "$_ips" | grep -qx "$_dns"; then _def=$_dns; fi
    [ -n "$_def" ] || _def=$(printf '%s\n' "$_ips" | head -n1)
    if [ "$NONINTERACTIVE" = 1 ] && [ -z "${NODE_IP:-}" ]; then
        # No terminal: guess only when the guess cannot be wrong (one address on the server, or the A record names one of them).
        _unamb=0
        [ "$(printf '%s\n' "$_ips" | grep -c .)" -eq 1 ] && _unamb=1
        [ -n "$_dns" ] && printf '%s\n' "$_ips" | grep -qx "$_dns" && _unamb=1
        [ "$_unamb" = 1 ] || die "NODE_IP is required: the server has no single public IPv4 address to choose"
    fi
    tty_say '   %sIPv4 addresses of the interfaces:%s %s\n' "$C_GR" "$C_0" "$(printf '%s ' $_ips)"
    if [ -n "$_dns" ]; then
        tty_say '   %sA record %s ->%s %s\n' "$C_GR" "$NODE_DOMAIN" "$C_0" "$_dns"
        printf '%s\n' "$_ips" | grep -qx "$_dns" || warn "The A record of the domain matches no address of this server"
    else
        warn "Could not resolve $NODE_DOMAIN"
    fi
    [ -n "${NODE_IP:-}" ] || NODE_IP=$_def
    param_check NODE_IP
    ask NODE_IP "Public IPv4 address for HAProxy (bind :443)" "$_def"
    check_dns_a
}

# The A record of the domain must point at NODE_IP: clients, HAProxy (by SNI) and whatever delivers certificates use the name.
check_dns_a() {
    [ -n "${NODE_DOMAIN:-}" ] && [ -n "${NODE_IP:-}" ] || return 0
    _dns=$(getent ahostsv4 "$NODE_DOMAIN" 2>/dev/null | awk '{print $1}' | sort -u | tr '\n' ' ')
    case " $_dns " in
        *" $NODE_IP "*) ok "DNS: $NODE_DOMAIN -> $NODE_IP (the A record is right)"; return 0 ;;
    esac
    warn "The A record of $NODE_DOMAIN points to: ${_dns:-<no record>}; this node is $NODE_IP"
    cat <<EOF

   ${C_Y}Add or change the A record in the DNS zone of the domain:${C_0}
       ${C_W}$NODE_DOMAIN.   A   $NODE_IP${C_0}      (TTL 300)
   If the server was replaced, delete the old A record with the old address.
   ${C_GR}Check after the DNS update:  getent ahostsv4 $NODE_DOMAIN${C_0}

EOF
    confirm "Continue without a correct A record?" y || die "Stopped: fix the A record and run the step again"
}

ask_node_port() { ask NODE_PORT "Node API port (panel to node)" "$DEFAULT_NODE_PORT"; }

ask_panel_ip() {
    ask PANEL_ALLOW_IP "Address of the panel for the node API port (several: separated by spaces)"
}

ask_ssh_port() {
    _d=$(sshd -T 2>/dev/null | awk '$1=="port"{print $2; exit}')
    ask SSH_PORT "SSH port to keep open in the firewall" "${_d:-22}"
}

# The certificate receiver is optional in `full` (an empty answer skips it) and required by the certsync step itself.
ask_certsync_pubkey() {  # ask_certsync_pubkey [optional]
    ask CERTSYNC_PUBKEY "Public key of the certificate sender (ssh-ed25519 AAAA... comment)" "" "${1:-}"
}

current_secret() {
    [ -f "$R$NODE_DIR/docker-compose.yml" ] || return 0
    sed -n 's/^[[:space:]]*-[[:space:]]*SECRET_KEY=//p' "$R$NODE_DIR/docker-compose.yml" | head -n1 | sed 's/^"//; s/"$//'
}

# The node secret is read without echo, or taken from the existing compose file (Enter), or from SECRET_KEY.
ask_secret() {
    if [ -n "${SECRET_KEY:-}" ] && { is_asked SECRET_KEY || [ "$NONINTERACTIVE" = 1 ]; }; then return 0; fi
    _cur=$(current_secret)
    if [ "$NONINTERACTIVE" = 1 ]; then
        [ -n "$_cur" ] || die "SECRET_KEY is required: set it in the environment, in the --env-file file or as SECRET_KEY_FILE"
        SECRET_KEY=$_cur
        param_check SECRET_KEY
        return 0
    fi
    while :; do
        if [ -n "$_cur" ]; then
            prompt_q "SECRET_KEY from the panel (Enter keeps the current one): "
        else
            prompt_q "SECRET_KEY from the panel (the node's compose file): "
        fi
        stty -echo <&3 2>/dev/null
        IFS= read -r _a <&3 || _a=
        stty echo <&3 2>/dev/null
        printf '\n' >&4
        _a=$(printf '%s' "$_a" | sed 's/^[[:space:]]*-\{0,1\}[[:space:]]*//; s/^SECRET_KEY=//; s/^"//; s/"$//')
        [ -n "$_a" ] || _a=$_cur
        if [ -z "$_a" ]; then warn "SECRET_KEY is required"; continue; fi
        if ! param_valid SECRET_KEY "$_a"; then warn "Not valid: expected $(param_hint SECRET_KEY)"; continue; fi
        break
    done
    SECRET_KEY=$_a
    ASKED="$ASKED SECRET_KEY"
}

# ---------------------------------------------------------------- files and packages

backup_file() {
    [ -f "$1" ] || return 0
    _bkf=$1.bak.$(date +%Y%m%d%H%M%S)
    # The copy is the installer's: uninstall removes it (and only it).
    undo_write "$_bkf" "$1"
    cp -a "$1" "$_bkf"
    return 0
}

# A file that holds a secret (the compose file of the node, with SECRET_KEY) keeps its old versions too, but differently: a
# copy is created with mode 600 (never readable by anybody else, not even for a moment), the value of SECRET_KEY is removed
# from it (a rotated key must not live on in old copies; the key is shown by the panel), and only the newest
# SECRET_BACKUPS_KEEP copies stay. Copies that older versions of the installer left with the key in them are cleaned the same way.
redact_secret() {
    awk '
        /^[[:space:]]*-[[:space:]]*SECRET_KEY="[A-Za-z0-9+\/=_.:-]+"[[:space:]]*$/ ||
        /^[[:space:]]*-[[:space:]]*SECRET_KEY="[(]removed[)]"[[:space:]]*$/ {
            sub(/SECRET_KEY=.*/, "SECRET_KEY=\"(removed)\""); lines[++n]=$0; next
        }
        /SECRET_KEY/ { unsupported=1; next }
        { lines[++n]=$0 }
        END { if (unsupported) exit 1; for (i=1; i<=n; i++) print lines[i] }'
}
backup_secret_file() {
    [ -f "$1" ] || return 0
    _bs=$1.bak.$(date +%Y%m%d%H%M%S)
    redact_compose_backup "$1" "$_bs"
}
redact_compose_backup() {
    state_ready
    _sbt=$(stage_for "$2" strict) || die "Could not stage the redacted compose backup"
    if redact_secret <"$1" >"$_sbt"; then
        if [ "$1" = "$2" ] && cmp -s "$_sbt" "$2"; then
            rm -f "$_sbt"
        else
            undo_write "$2" "$_sbt" secret
            chmod 600 "$_sbt" && mv -fT "$_sbt" "$2" || { rm -f "$_sbt"; stage_done "$_sbt"; die "Could not write the redacted compose backup"; }
        fi
        stage_done "$_sbt"
        chmod 600 "$2" || die "Could not secure the compose backup"
    else
        rm -f "$_sbt"; stage_done "$_sbt"
        if [ "$1" = "$2" ]; then rm -f "$2" || die "Could not remove an unsafe compose backup"; fi
        warn "A compose backup with an unrecognized secret layout was not kept"
    fi
}
secure_secret_backups() {
    _sb_n=0
    for _sb in "$1".bak.*; do
        if [ -L "$_sb" ]; then rm -f "$_sb" || die "Could not remove a compose backup link"; continue; fi
        [ -f "$_sb" ] || continue
        chmod 600 "$_sb" || die "Could not secure a compose backup"
        redact_compose_backup "$_sb" "$_sb"
        if [ -f "$_sb" ]; then _sb_n=$((_sb_n + 1)); fi
    done
    for _sb in "$1".bak.*; do
        [ "$_sb_n" -gt "$SECRET_BACKUPS_KEEP" ] || break
        if [ -f "$_sb" ]; then
            rm -f "$_sb" || die "Could not remove an old compose backup"
            _sb_n=$((_sb_n - 1))
        fi
    done
    return 0
}
# replace_with SRC DST: DST gets the content of SRC through a copy next to it (same mode and owner) that is renamed over it, so
# that a reader, or a run that is killed, never sees half a file. A file that cannot be renamed over (a bind mount) is
# rewritten in place.
replace_with() {
    _rw=$(mktemp "$(dirname "$2")/.$(basename "$2").sw-new.XXXXXX") || return 1
    if cp -p "$2" "$_rw" 2>/dev/null && cat "$1" >"$_rw" && mv -fT "$_rw" "$2"; then return 0; fi
    rm -f "$_rw"
    cat "$1" >"$2"
}
# Preserve the file and timestamped backup unless the generated content differs.
edit_if_changed() (
    _eic=$(mktemp) || die "mktemp failed"
    trap 'rm -f "$_eic"' EXIT
    trap 'exit 1' HUP INT TERM
    sed "$2" "$1" >"$_eic" || die "sed failed on ${1#"$R"}"
    if cmp -s "$_eic" "$1"; then exit 0; fi
    undo_write "$1" "$_eic"
    backup_file "$1"
    replace_with "$_eic" "$1" || die "Could not write ${1#"$R"}"
)

# ---------------------------------------------------------------- the state of the installer

# state_ready: the state directory exists and is safe: a directory (not a link) of root with mode 700 under safe parents, with
# its three parts. An existing directory that is not so is refused, never repaired and never followed.
state_ready() {
    [ "${_STATE_OK:-0}" = 1 ] && return 0
    for _sr in /var /var/lib; do
        node_safe_path "$_sr" dir || die "Unsafe path for the installer state: $_sr; nothing was changed"
    done
    [ -d "$R/var/lib" ] || mkdir -p "$R/var/lib" || die "Cannot create /var/lib"
    if [ ! -e "$STATE_DIR" ] && [ ! -L "$STATE_DIR" ]; then
        { (umask 077; mkdir "$STATE_DIR") && chmod 700 "$STATE_DIR"; } ||
            die "Cannot create the installer state directory ${STATE_DIR#"$R"}"
    fi
    state_dir_safe "$STATE_DIR" ||
        die "The installer state directory ${STATE_DIR#"$R"} is unsafe (it must be a directory of root:root with mode 700, not a link): nothing was changed"
    for _sr in "$PENDING_DIR" "$STAGE_DIR" "$NODE_STATE"; do
        if [ ! -e "$_sr" ] && [ ! -L "$_sr" ]; then (umask 077; mkdir "$_sr") || die "Cannot create ${_sr#"$R"}"; fi
        [ -d "$_sr" ] && [ ! -L "$_sr" ] && [ "$(stat -c %u "$_sr" 2>/dev/null)" = "$RUN_UID" ] ||
            die "Unsafe entry of the installer state: ${_sr#"$R"}; nothing was changed"
    done
    # What the installer keeps there is plain files; anything else was not put there by it.
    for _sr in "$PENDING_DIR"/* "$PENDING_DIR"/.[!.]* "$NODE_STATE"/* "$NODE_STATE"/.[!.]*; do
        [ -e "$_sr" ] || [ -L "$_sr" ] || continue
        [ -f "$_sr" ] && [ ! -L "$_sr" ] && [ "$(stat -c %h "$_sr" 2>/dev/null)" = 1 ] ||
            die "Unsafe entry of the installer state: ${_sr#"$R"}; nothing was changed"
    done
    _STATE_OK=1
}
state_dir_safe() {
    [ -d "$1" ] && [ ! -L "$1" ] || return 1
    [ "$(stat -c %u "$1" 2>/dev/null)" = "$RUN_UID" ] || return 1
    [ "$(stat -c %g "$1" 2>/dev/null)" = "$(id -g)" ] || return 1
    case $(stat -c %a "$1" 2>/dev/null) in 700|0700) return 0 ;; esac
    return 1
}
# state_clean: every changing run starts by removing the staging copies that a killed run left (one may hold a secret), and
# a hold on Docker that a killed package repair left (docker_hold_on).
state_clean() {
    state_ready
    { rm -rf "$STAGE_DIR" && (umask 077; mkdir "$STAGE_DIR"); } || die "Cannot empty ${STAGE_DIR#"$R"}"
    # The private staging directories on another file system (stage_private_dir), in the directories of root they can be in.
    for _scp in "$R$NODE_DIR" "$(dirname "$R$CERT_DIR")"; do
        [ -d "$_scp" ] && [ ! -L "$_scp" ] && [ "$(stat -c %u "$_scp" 2>/dev/null)" = "$RUN_UID" ] || continue
        stage_sweep "$_scp" || die "Cannot remove the staging copies in ${_scp#"$R"}"
    done
    if [ -e "$PENDING_DIR/docker-hold" ]; then docker_hold_off || die "The hold on Docker that an interrupted run left could not be removed"; fi
}
# state_put FILE < content: FILE, in the state directory, gets the content whole, with mode 600, by a rename.
state_put() {
    _spt=$(umask 077; mktemp "$STAGE_DIR/.put.XXXXXX") || return 1
    if cat >"$_spt" && chmod 600 "$_spt" && mv -fT "$_spt" "$1"; then return 0; fi
    rm -f "$_spt"
    return 1
}
# stage_for TARGET [strict]: a new empty file (mode 600) to write TARGET in before it is renamed over it, on the file system
# of TARGET (a rename does not cross file systems). That is the state directory when it is there. Otherwise (a separate /opt
# or /var) a file that holds a secret or lies in a directory another user owns (strict) is staged in a private directory of
# root (mode 700, .sw-stage.PID, see stage_private_dir); any other file next to TARGET (.NAME.sw-new.XXXXXX, removed by the
# next write). stage_done removes the private directory once its files are renamed.
stage_for() {
    _sf_dir=$(dirname "$1")
    _sf_dev=$(stat -c %d "$_sf_dir" 2>/dev/null)
    if [ "$(stat -c %d "$STAGE_DIR" 2>/dev/null)" = "$_sf_dev" ]; then
        (umask 077; mktemp "$STAGE_DIR/$(basename "$1").XXXXXX")
    elif [ "${2:-}" = strict ]; then
        _sf_p=$(stage_private_dir "$_sf_dir" "$_sf_dev") || return 1
        (umask 077; mktemp "$_sf_p/$(basename "$1").XXXXXX")
    else
        (umask 077; mktemp "$_sf_dir/.$(basename "$1").sw-new.XXXXXX")
    fi
}
# stage_private_dir DIR DEVICE: a directory of root with mode 700 (.sw-stage.PID) in the nearest directory on the file system
# DEVICE that only root can write: DIR itself, or its parent when another user owns DIR (the certificate directory, in which
# nothing is made by name). Nobody else can rename it or put a link in it. What a killed run left there is removed first.
stage_private_dir() {
    for _spd in "$1" "$(dirname "$1")"; do
        [ -d "$_spd" ] && [ ! -L "$_spd" ] && [ "$(stat -c %d "$_spd" 2>/dev/null)" = "$2" ] || continue
        [ "$(stat -c %u "$_spd" 2>/dev/null)" = "$RUN_UID" ] || continue
        case $(stat -c %a "$_spd" 2>/dev/null) in ''|*[2367]?|*[2367]) continue ;; esac
        stage_sweep "$_spd" || return 1
        _spd_s=$_spd/.sw-stage.$$
        [ -e "$_spd_s" ] || [ -L "$_spd_s" ] || (umask 077; mkdir "$_spd_s") || return 1
        [ -d "$_spd_s" ] && [ ! -L "$_spd_s" ] && [ "$(stat -c %u "$_spd_s" 2>/dev/null)" = "$RUN_UID" ] || return 1
        printf '%s\n' "$_spd_s"
        return 0
    done
    echo "${1#"$R"} is on another file system than ${STATE_DIR#"$R"}, and there is no directory that only root can write on its file system to stage it in" >&2
    return 1
}
# stage_sweep DIR: removes the private staging directories that killed runs left in DIR (they may hold a secret).
stage_sweep() {
    for _ssw in "$1"/.sw-stage.*; do
        [ -e "$_ssw" ] || [ -L "$_ssw" ] || continue
        [ "$_ssw" = "$1/.sw-stage.$$" ] || rm -rf "$_ssw" || return 1
    done
}
# stage_done FILE: FILE (from stage_for) is renamed or removed; its private staging directory goes when it is empty.
stage_done() {
    _sdd=$(dirname "$1")
    case ${_sdd##*/} in .sw-stage.*) rmdir "$_sdd" 2>/dev/null || : ;; esac
}

# files_sig FILE...: one line per file (its checksum, "link" for a symbolic link, which is not read, or "absent"), to tell
# whether a step changed what a service reads.
files_sig() {
    for _fs in "$@"; do
        if [ -L "$_fs" ]; then echo link; elif [ -f "$_fs" ]; then cksum <"$_fs"; else echo absent; fi
    done
}
# sig_changed SIG FILE...: prints 1 when the files no longer have the signature SIG, else 0.
sig_changed() { _sc=$1; shift; if [ "$(files_sig "$@")" = "$_sc" ]; then echo 0; else echo 1; fi; }
# config_begin UNIT: marks the configuration of UNIT as being changed until service_apply has applied it. A run killed in
# between leaves the mark (in the installer state), and the next run applies the configuration although its files no longer
# change.
config_begin() {
    state_ready
    if [ -e "$PENDING_DIR/$1" ]; then echo interrupted >"$PENDING_DIR/$1"; else : >"$PENDING_DIR/$1"; fi
}
# service_apply UNIT CHANGED reload|restart: a running unit whose configuration this run changed (CHANGED=1), or an earlier run
# changed without applying it, is reloaded (its connections stay) or restarted; an unchanged running unit is left alone; a
# unit that is not running is started. The mark of config_begin goes only when the running unit took the configuration.
service_apply() {
    _sa_ch=$2; [ ! -s "$PENDING_DIR/$1" ] || _sa_ch=1
    if ! systemctl is-active --quiet "$1" >/dev/null 2>&1; then
        systemctl start "$1" || return 1
    elif [ "$_sa_ch" != 1 ]; then
        note "unchanged and running, not restarted: $1"
    elif [ "$3" = reload ]; then
        reload_checked "$1" || return 1
    else
        systemctl restart "$1" || return 1
    fi
    rm -f "$PENDING_DIR/$1"
}
# service_workers UNIT: its main process, then one per line the processes it started (for nginx and HAProxy: the workers).
service_workers() {
    _swk=$(systemctl show -p MainPID --value "$1" 2>/dev/null)
    case $_swk in ''|0|*[!0-9]*) return 1 ;; esac
    printf '%s\n' "$_swk"
    pgrep -P "$_swk" 2>/dev/null | LC_ALL=C sort
}
# reload_checked UNIT: a reload, and the proof that the running service took the new configuration: a new worker. A reload is
# a signal: nginx and HAProxy go on with the old configuration when they cannot use the new one (a new listener that cannot
# bind), and systemctl reports success all the same. No restart is tried: it would cut every connection and fail the same way.
reload_checked() {
    _rck_old=$(service_workers "$1") || { warn "Cannot read the processes of $1: its reload cannot be checked"; return 1; }
    _rck_kids=$(printf '%s\n' "$_rck_old" | sed 1d)
    systemctl reload "$1" || return 1
    _rck_i=0
    while [ "$_rck_i" -lt "$RELOAD_WAIT" ]; do
        sleep 1
        _rck_i=$((_rck_i + 1))
        _rck_new=$(service_workers "$1") || break
        # Another main process (a restart by somebody else) runs what is on disk.
        [ "${_rck_new%%"$NL"*}" = "${_rck_old%%"$NL"*}" ] || return 0
        if printf '%s\n' "$_rck_new" | sed 1d | { if [ -n "$_rck_kids" ]; then grep -vxF -e "$_rck_kids"; else cat; fi; } |
            grep -q .; then return 0; fi
    done
    warn "$1 did not take the new configuration: no new worker in ${RELOAD_WAIT}s after the reload (journalctl -u $1; a listener that cannot bind is the usual cause). It goes on with its previous configuration; nothing was restarted, and the next run reloads it again"
    return 1
}
# append_line FILE LINE: adds a line to the end of a file. A file that does not end with a line break (the image of a hosting
# provider often writes /etc/hosts so) gets one first, or the new line would be glued to the last one (found on a real server:
# the address of the node ended up inside the line of the machine itself, and the host name of that line was garbled).
append_line() {
    if [ -s "$1" ] && [ -n "$(tail -c 1 "$1")" ]; then printf '\n' >>"$1"; fi
    printf '%s\n' "$2" >>"$1"
}

# write_file PATH [MODE [secret]] < content: writes only when the content changes, keeps a backup of the old file (secret: a
# file that holds a secret, see backup_secret_file). The new file is staged on its file system (stage_for) with its mode and renamed
# over PATH: a service never reads half a file, a running script keeps the file it started with, and a run killed in between
# leaves the old file. An unchanged file that should have mode 600 (every secret one) gets it back when it became wider.
write_file() { state_ready; write_file_inner "$@" || die "Could not write ${1#"$R"}"; }
write_file_inner() (
    _dst=$1; _mode=${2:-644}; _kind=${3:-}
    _dir=$(dirname "$_dst"); _base=$(basename "$_dst")
    _tmp=; _stage=
    trap '[ -z "$_tmp" ] || rm -f "$_tmp"; [ -z "$_stage" ] || { rm -f "$_stage"; stage_done "$_stage"; }' EXIT
    trap 'exit 1' HUP INT TERM
    # A copy next to the file that a killed run left when it had to stage there (or an older version did).
    for _left in "$_dir/.$_base.sw-new."*; do
        if [ -e "$_left" ] || [ -L "$_left" ]; then rm -f "$_left" || die "Could not remove ${_left#"$R"}"; fi
    done
    _tmp=$(umask 077; mktemp "$STAGE_DIR/.content.XXXXXX") || die "mktemp failed"
    cat >"$_tmp" || die "Could not stage ${_dst#"$R"}"
    if [ -f "$_dst" ] && [ ! -L "$_dst" ] && cmp -s "$_tmp" "$_dst"; then
        rm -f "$_tmp"; _tmp=
        if [ "$_kind" = secret ] || [ "$_mode" = 600 ]; then
            case $(stat -c %a "$_dst" 2>/dev/null) in
                "$_mode"|"0$_mode") ;;
                *) undo_file "$_dst" $_kind
                   chmod "$_mode" "$_dst" || die "Could not correct the mode of ${_dst#"$R"}"
                   note "mode $_mode again: ${_dst#"$R"}" ;;
            esac
        fi
        note "unchanged: ${_dst#"$R"}"
        return 0
    fi
    undo_mkdirs "$_dir"
    undo_write "$_dst" "$_tmp" $_kind
    if [ "$_kind" = secret ]; then backup_secret_file "$_dst"; else backup_file "$_dst"; fi
    mkdir -p "$_dir" || die "Could not create ${_dir#"$R"}"
    _strict=; [ "$_kind" != secret ] || _strict=strict
    _stage=$(stage_for "$_dst" $_strict) || die "Could not stage ${_dst#"$R"}"
    install -m "$_mode" "$_tmp" "$_stage" || die "Could not write ${_dst#"$R"}"
    mv -fT "$_stage" "$_dst" || die "Could not write ${_dst#"$R"}"
    stage_done "$_stage"; _stage=
    rm -f "$_tmp"; _tmp=
    ok "written: ${_dst#"$R"}"
)

# Restore exact pre-step files on a write or validation failure; a missing original stays missing.
with_config_backup() (
    _cb_apply=$1; shift
    state_ready
    _cb_dir=$(umask 077; mktemp -d "$STAGE_DIR/config.XXXXXX") || die "Could not stage configuration backups"
    _cb_ready=0; _cb_keep=0; _cb_ok=1
    trap '
        if [ "$_cb_ready$_cb_keep" = 10 ]; then
            _cb_i=0; _cb_ok=1
            for _cb_file do
                _cb_i=$((_cb_i + 1))
                if [ -e "$_cb_dir/$_cb_i" ] || [ -L "$_cb_dir/$_cb_i" ]; then
                    cp -aT "$_cb_dir/$_cb_i" "$_cb_file" || _cb_ok=0
                else
                    rm -f "$_cb_file" || _cb_ok=0
                fi
            done
            if [ "$_cb_ok" = 0 ]; then warn "Configuration rollback incomplete; backups: $_cb_dir"; exit 1; fi
        fi
        rm -rf "$_cb_dir"
    ' EXIT
    trap 'exit 1' HUP INT TERM
    _cb_i=0
    for _cb_file do
        _cb_i=$((_cb_i + 1))
        if [ -e "$_cb_file" ] || [ -L "$_cb_file" ]; then
            cp -a "$_cb_file" "$_cb_dir/$_cb_i" || die "Could not save ${_cb_file#"$R"}"
        fi
    done
    _cb_ready=1
    "$_cb_apply"
    _cb_result=$?
    [ "$_cb_result" != 0 ] || _cb_keep=1
    exit "$_cb_result"
)

# make_dir MODE OWNER PATH (OWNER is user:group or empty)
make_dir() {
    undo_mkdirs "$3"; undo_dirmeta "$3"
    mkdir -p "$3" || die "Could not create ${3#"$R"}"
    chmod "$1" "$3" || die "Could not set the mode of ${3#"$R"}"
    [ -z "$2" ] || chown "$2" "$3" || die "Could not change the owner of ${3#"$R"}"
}

# ---------------------------------------------------------------- the record of the server before the installation

# Uninstall puts the server back as it was before this installation first changed it. What it needs is recorded before each
# change in UNDO_DIR (inside the installer state, never emptied by a run): the record. The record is data of a fixed form, one
# fact per line (words without spaces, the line ends with " ."; a line torn by a full disk or a kill lacks it and is not read),
# never shell code, and no path is taken from anywhere but the installer itself. Each line is on disk (synced) before the change
# it describes: a run that is killed, or a full disk, leaves no change without its line; a line without its change is harmless,
# because uninstall compares what it finds with what was recorded. The first state recorded for a resource is never rewritten:
# later runs only add the content they are about to write (after). A file holds what it held before the installation, the
# content the installer wrote last, or the one before it (a run killed between the line and the write); anything else is
# somebody else's change, which a later run refuses to overwrite and uninstall keeps. Neither a secret nor a password, a host
# key or the environment of a container is recorded: a file that holds a secret and was there before is refused, not replaced.
# The lines:
#   file PATH absent USER | file PATH data NAME MODE UID GID USER   the file before (a copy in data/NAME); USER: - or the account
#                                                                   whose directory it is in (it is read and written as that account)
#   after PATH SIG                       a content the installer is about to write there (its checksum)
#   hostsedit NAME                       lines of /etc/hosts the installer changes (data/NAME: -LINE before, +LINE after)
#   dir PATH | dirmeta PATH MODE UID GID   a directory the installer created | the mode and owner of one it changed
#   unit NAME LOAD ENABLED ACTIVE        a unit before the installation        sysctl KEY VALUE   a kernel setting before it
#   sshd KEY VALUE                       what sshd -T said before the installation (the keys of UNDO_SSHD_KEYS)
#   ufw add|del RULE | ufwon ufw         a UFW rule added or removed (its words joined by ,) | UFW switched on
#   rule RULE | port PORT                an iptables rule the ACL helper puts into DOCKER-USER (words joined by ,) | its port
#   ufwrules NAME                        the rules UFW had when the installer switched it on (data/NAME)
#   undone PATH                          a rollback of the run gave PATH back the content it had before the installer wrote it
#   user NAME | uid NAME UID | group NAME GROUP   an account is created | it was, with this user ID | an account added to a group
#   create NAME | container ID           the node container may be created | it was, with this ID (it also carries the label
#                                        com.swellwright.installation with the ID of the installation)
#   netcreate NAME | network ID          the node network may be created | it was, with this ID
#   watch TAG NAME | watched TAG         an apt command that may add files begins (data/NAME: what was there) | it finished
#   unknown PATH new|changed|removed     a file such a command changed that is not known as the installer's
#   packages NAME                        the installed packages before the installation (data/NAME)
# meta (written last, so that a record without it is one whose creation was interrupted) binds the record to this server.
UNDO_DIR=$STATE_DIR/undo
UNDO_LOG=$UNDO_DIR/log
UNDO_META=$UNDO_DIR/meta
UNDO_DATA=$UNDO_DIR/data
# Uninstall has started (no installing step runs until it has finished), where its change of the access stands, and the
# network of the node it found through the node container (before it removed the container).
UNDO_BUSY=$UNDO_DIR/uninstalling
UNDO_ACCESS=$UNDO_DIR/access
UNDO_NODENET=$UNDO_DIR/node-network
# The node and the ACL of its API port are gone (an uninstall showed it): a later run does not need Docker for them again.
UNDO_NODEDONE=$UNDO_DIR/node-gone
# What stays after a complete uninstall: when, which installation, nothing else.
UNDO_RECEIPT=$STATE_DIR/receipt
UNDO_FORMAT=2
# record: this run records; legacy: an older installer left its traces without a record (nothing is recorded); off: neither.
UNDO_MODE=off
# The ID of the installation (the label of the node container), when this run records.
UNDO_ID=
# The units and the kernel settings the installation may change, recorded as they are when the record is made.
UNDO_UNITS="docker.service docker.socket containerd.service nginx.service haproxy.service fail2ban.service ufw.service systemd-journald.service systemd-timesyncd.service sw-node.service sw-node-api-acl.service sw-certs-reload.path sw-certs-reload.service"
UNDO_SYSCTLS="net.core.default_qdisc=fq net.ipv4.tcp_congestion_control=bbr net.ipv4.tcp_slow_start_after_idle=0 net.ipv4.tcp_mtu_probing=1 net.ipv4.tcp_max_syn_backlog=4096"
# The settings of sshd that decide who can log in, compared before uninstall lets the rollback of the access go.
UNDO_SSHD_KEYS="port permitrootlogin passwordauthentication kbdinteractiveauthentication pubkeyauthentication"

undo_word() { case $1 in ''|*[!A-Za-z0-9._/@+=,:-]*) return 1 ;; esac; return 0; }
undo_join() { printf '%s' "$*" | tr ' ' ,; }

# undo_put WORD...: one line of the record, on disk before the run goes on. A line that cannot be written (a full disk) ends the
# run before the change it describes.
undo_put() {
    [ "$UNDO_MODE" = record ] || return 0
    for _up in "$@"; do
        undo_word "$_up" || die "Cannot record \"$_up\" for uninstall (unexpected characters); nothing more was changed"
    done
    # A line that a full disk tore is closed first, so that it cannot run into this one.
    { if [ -s "$UNDO_LOG" ] && [ -n "$(tail -c 1 "$UNDO_LOG")" ]; then printf '\n'; fi
      printf '%s' "$1"; shift; for _up in "$@"; do printf ' %s' "$_up"; done; printf ' .\n'; } >>"$UNDO_LOG" &&
        sync -f "$UNDO_DIR" ||
        die "Could not record the state of the server before this installation in ${UNDO_DIR#"$R"} (a full disk?): nothing more was changed. Free some space and run again"
}

# undo_lines KIND: the complete lines of one kind, without the kind and the final dot.
undo_lines() {
    [ -f "$UNDO_LOG" ] || return 0
    awk -v k="$1" '$1 == k && $NF == "." && NF >= 2 { s = ""; for (i = 2; i < NF; i++) s = s (i > 2 ? " " : "") $i; print s }' "$UNDO_LOG"
}
undo_first() { undo_lines "$1" | awk -v p="$2" '$1 == p { print; exit }'; }
undo_has() { undo_lines "$1" | awk -v p="$2" '$1 == p { f = 1 } END { exit !f }'; }
# undo_pre PATH: the record of PATH as it was before the installer first wrote it (the last one: a copy is recorded again while
# the installer has not written it yet, see undo_file).
undo_pre() { undo_lines file | awk -v p="$1" '$1 == p { l = $0 } END { if (l != "") print l }'; }
# undo_last_event PATH: after or undone, whichever the record says last of PATH (nothing when neither).
undo_last_event() {
    [ -f "$UNDO_LOG" ] || return 0
    awk -v p="$1" '($1 == "after" || $1 == "undone") && $2 == p && $NF == "." { e = $1 } END { print e }' "$UNDO_LOG"
}
# undo_mark_undone PATH...: a rollback of this run gave these files back the content they had before the installer first wrote
# them: they are not the installer's any more (undo_file records them again before the next write).
undo_mark_undone() {
    [ "$UNDO_MODE" = record ] || return 0
    for _umu in "$@"; do
        undo_has after "$_umu" || continue
        undo_before "$_umu" || continue
        [ "$(undo_sig "$R$_umu" "$UB_USER" 2>/dev/null)" = "$UB_SIG" ] || continue
        [ "$(undo_last_event "$_umu")" = undone ] || undo_put undone "$_umu"
    done
}
undo_count() { undo_lines "$1" | grep -c . ; }
undo_reverse() { awk '{ l[NR] = $0 } END { for (i = NR; i > 0; i--) print l[i] }'; }
# undo_last_after PATH: the content the installer wrote last to PATH, and the one before it (a line each, empty when none).
undo_last_after() { undo_lines after | awk -v p="$1" '$1 == p { a = b; b = $2 } END { print b; print a }'; }

# undo_sig FILE [USER [TARGET]]: absent, link, other, or the checksum of the content (read as USER when it is not -). The node
# compose file (TARGET: the file FILE will become) counts without the value of its secret.
undo_sig() {
    if [ -L "$1" ]; then echo link; return 0; fi
    if [ ! -e "$1" ]; then echo absent; return 0; fi
    if [ ! -f "$1" ]; then echo other; return 0; fi
    case ${3:-$1} in
        "$R$NODE_DIR"/docker-compose.yml*) _usg=$(redact_secret <"$1" 2>/dev/null | cksum) ;;
        *) if [ "${2:--}" != - ]; then _usg=$(runuser -u "$2" -- cat "$1" | cksum); else _usg=$(cksum <"$1"); fi ;;
    esac
    printf '%s\n' "$_usg" | tr ' ' _
}

# undo_known PATH SIG: SIG is the content PATH had before the installation, the one the installer wrote there last, or the one
# before that.
undo_known() {
    _ukb=$(undo_pre "$1")
    case $_ukb in
        "$1 absent"*) [ "$2" != absent ] || return 0 ;;
        "$1 data "*) _ukd=${_ukb#"$1 data "}; _ukd=${_ukd%% *}
            [ "$(cksum <"$UNDO_DATA/$_ukd" | tr ' ' _)" != "$2" ] || return 0 ;;
    esac
    undo_last_after "$1" | grep -qxF -- "$2"
}
# undo_ours PATH: the installer has written PATH (in this installation).
undo_ours() { undo_has after "${1#"$R"}"; }

# undo_file PATH [secret|USER]: before the installer changes PATH. The state before this installation is recorded once (read as
# USER, the account whose directory it is in and which could have put a link there); a file that holds a secret (secret) is
# never copied: one that exists then is refused. A PATH that somebody else changed after the installer had written it is not
# overwritten (the run stops): uninstall could not tell that change from the installer's. /etc/hosts is the exception: the
# installer changes only its own lines there (undo_hosts_edits), and uninstall takes only those back.
undo_file() {
    [ "$UNDO_MODE" = record ] || return 0
    _ufp=${1#"$R"}; _ufu=-; _ufs=
    case ${2:-} in secret) _ufs=1 ;; '') ;; *) _ufu=$2 ;; esac
    undo_word "$_ufp" || die "Cannot record $_ufp for uninstall (unexpected characters in its name); nothing more was changed"
    if undo_has file "$_ufp"; then
        [ "$_ufp" != /etc/hosts ] || return 0
        # Recorded, but not written by the installer (a run that stopped before it), or written and then taken back to that
        # content by a rollback of the run (undone): a change since then is somebody else's, and the copy is recorded again
        # (the last one counts).
        undo_known "$_ufp" "$(undo_sig "$R$_ufp" "$_ufu")" && return 0
        if undo_has after "$_ufp" && [ "$(undo_last_event "$_ufp")" != undone ]; then
            # The certificate directory is the receiver's: a name of the installer's pair that it made a link (replaced by the
            # new pair, never followed) holds nothing of its own; the new pair is the installer's again, from nothing.
            case $_ufp in
                "$CERT_DIR"/*) if [ -L "$R$_ufp" ]; then undo_put file "$_ufp" absent "$_ufu"; return 0; fi ;;
            esac
            die "$_ufp was changed by something else after this installation had written it: the installer does not overwrite that change, which uninstall could not tell from its own. Nothing more was changed: undo that change, or keep it and do not run this step again"
        fi
    fi
    [ ! -L "$R$_ufp" ] || die "$_ufp is a symbolic link: the installer does not write through it; nothing more was changed"
    if [ ! -e "$R$_ufp" ]; then undo_put file "$_ufp" absent "$_ufu"; return 0; fi
    [ -f "$R$_ufp" ] || die "$_ufp is not a regular file; nothing more was changed"
    [ -z "$_ufs" ] || die "$_ufp was there before this installation and holds a secret, which the installer does not keep for uninstall: it is not replaced; nothing more was changed"
    _ufm=$(stat -c '%a %u %g' "$R$_ufp") || die "Cannot read the mode of $_ufp; nothing more was changed"
    _ufd=$(umask 077; mktemp "$UNDO_DATA/f.XXXXXX") || die "Cannot record $_ufp for uninstall (a full disk?); nothing more was changed"
    if [ "$_ufu" != - ]; then runuser -u "$_ufu" -- cat "$R$_ufp" >"$_ufd"; else cat "$R$_ufp" >"$_ufd"; fi ||
        { rm -f "$_ufd"; die "Cannot copy $_ufp for uninstall (a full disk?); nothing more was changed"; }
    # shellcheck disable=SC2086
    undo_put file "$_ufp" data "${_ufd##*/}" $_ufm "$_ufu"
}
# undo_wrote PATH SIG: the content (checksum SIG) the installer is about to write to PATH, recorded before it does.
undo_wrote() {
    [ "$UNDO_MODE" = record ] || return 0
    [ "$(undo_last_after "${1#"$R"}" | head -n 1)" = "$2" ] || undo_put after "${1#"$R"}" "$2"
}
# undo_write PATH CONTENT_FILE [secret|USER]: both, for a file about to get the content of CONTENT_FILE.
undo_write() {
    [ "$UNDO_MODE" = record ] || return 0
    undo_file "$1" "${3:-}"
    # The content file is the installer's own (its state, or a copy it made): it is read as root.
    undo_wrote "$1" "$(undo_sig "$2" - "$1")"
}

# undo_hosts_edits OLD NEW: the lines of /etc/hosts that become different when OLD (the file now) is replaced by NEW (the same
# lines, some changed, and maybe lines added at the end): a pair "-before" "+after" for a changed line, "+after" for an added one.
undo_hosts_edits() {
    [ "$UNDO_MODE" = record ] || return 0
    _uhe=$(umask 077; mktemp "$UNDO_DATA/h.XXXXXX") || die "Cannot record the change of /etc/hosts (a full disk?); nothing more was changed"
    awk -v old="$1" 'BEGIN { while ((getline l < old) > 0) o[++n] = l }
        { if (FNR > n) print "+" $0; else if ($0 != o[FNR]) { print "-" o[FNR]; print "+" $0 } }' "$2" >"$_uhe" ||
        { rm -f "$_uhe"; die "Cannot record the change of /etc/hosts (a full disk?); nothing more was changed"; }
    if [ -s "$_uhe" ]; then undo_put hostsedit "${_uhe##*/}"; else rm -f "$_uhe"; fi
}

# undo_step NAME: the step NAME is about to change its service (nginx, haproxy, fail2ban, docker): install its package, write its
# configuration, enable or start it. Uninstall changes the state of that service back only then (a step that stopped before
# that left the service somebody else's).
undo_step() { undo_has step "$1" || undo_put step "$1"; }
# undo_mkdirs DIR: the directories of DIR that do not exist yet, outermost first, are recorded as the installer's.
undo_mkdirs() {
    [ "$UNDO_MODE" = record ] || return 0
    _umd=${1#"$R"}; _umn=
    while [ -n "$_umd" ] && [ "$_umd" != / ] && [ ! -e "$R$_umd" ] && [ ! -L "$R$_umd" ]; do
        _umn="$_umd${_umn:+ $_umn}"; _umd=$(dirname "$_umd")
    done
    for _umd in $_umn; do undo_has dir "$_umd" || undo_put dir "$_umd"; done
}
# undo_dirmeta DIR: the mode and owner of a directory that was there before the installer changes them.
undo_dirmeta() {
    [ "$UNDO_MODE" = record ] || return 0
    _udm=${1#"$R"}
    [ -d "$R$_udm" ] && [ ! -L "$R$_udm" ] || return 0
    ! undo_has dir "$_udm" && ! undo_has dirmeta "$_udm" || return 0
    # With the directory itself (device and inode): uninstall changes that object back, never what is at the path by then.
    _udmv=$(stat -c '%a %u %g %d:%i' "$R$_udm") || die "Cannot read the mode of $_udm; nothing more was changed"
    # shellcheck disable=SC2086
    undo_put dirmeta "$_udm" $_udmv
}
# undo_user_created NAME: the account the installer has just created, with its user ID (uninstall removes only that one).
undo_user_created() {
    [ "$UNDO_MODE" = record ] || return 0
    _uuc=$(getent passwd "$1" | cut -d: -f3)
    case $_uuc in ''|*[!0-9]*) die "Cannot read the user ID of $1; nothing more was changed" ;; esac
    # The account is the one this installation created only while it carries the mark of this installation (undo_account_mark),
    # which no account made by somebody else has, and, once recorded, its user ID: an account replaced by another of the same
    # name (with the same user ID or not) is not taken over (no password is set on it, uninstall does not remove it). Also a run
    # killed between the creation and the line of its user ID.
    undo_user_marked "$1" ||
        die "The account $1 cannot be shown to be the one this installation created (it does not carry its mark): it is not taken over. Nothing more was changed"
    if undo_has uid "$1"; then
        [ "$(undo_lines uid | awk -v n="$1" '$1 == n { print $2; exit }')" = "$_uuc" ] ||
            die "The account $1 has another user ID than the one this installation created: it is not taken over. Nothing more was changed"
        return 0
    fi
    undo_put uid "$1" "$_uuc"
}
# undo_user_ours NAME: the account NAME is the one this installation created: it carries the mark of the installation and has
# the recorded user ID (none is recorded only after a run killed between the creation and that line).
undo_user_ours() {
    undo_user_marked "$1" || return 1
    _uuo=$(undo_lines uid | awk -v n="$1" '$1 == n { print $2; exit }')
    [ -z "$_uuo" ] || [ "$(getent passwd "$1" | cut -d: -f3)" = "$_uuo" ]
}
# undo_account_mark: the comment (GECOS) of an account this installation creates; it names the ID of the installation.
undo_account_mark() { [ -z "$UNDO_ID" ] || printf 'Swellwright installation %s' "$UNDO_ID"; }
# undo_user_marked NAME: the account NAME carries the mark of this installation: the comment is the mark, as useradd -c writes
# it, or the mark with the empty other fields that adduser --gecos adds (",,,"). Nothing more after it.
undo_user_marked() {
    [ -n "$UNDO_ID" ] || return 1
    case $(getent passwd "$1" | cut -d: -f5) in "$(undo_account_mark)"|"$(undo_account_mark),,,") return 0 ;; esac
    return 1
}

# undo_unit_now UNIT: "LOAD ENABLED ACTIVE" of a unit now, a word each (- when systemd does not say).
undo_unit_now() {
    _uul=$(systemctl show -p LoadState --value "$1" 2>/dev/null | head -n 1)
    _uue=$(systemctl is-enabled "$1" 2>/dev/null | head -n 1)
    _uua=$(systemctl is-active "$1" 2>/dev/null | head -n 1)
    for _uuv in "$_uul" "$_uue" "$_uua"; do
        case $_uuv in ''|*[!a-z-]*) printf '%s ' - ;; *) printf '%s ' "$_uuv" ;; esac
    done
    printf '\n'
}
# undo_sshd_now: "KEY VALUE" for each key of UNDO_SSHD_KEYS that sshd -T names (several values joined by ,), sorted.
undo_sshd_now() {
    command -v sshd >/dev/null 2>&1 || return 0
    sshd -T 2>/dev/null | awk -v keys=" $UNDO_SSHD_KEYS " 'index(keys, " " $1 " ") && NF == 2 { v[$1] = ($1 in v) ? v[$1] "," $2 : $2 }
        END { for (k in v) print k, v[k] }' | LC_ALL=C sort
}

# The public host keys (each one) and the machine ID, as checksums: the record belongs to this server.
# undo_host_keys: a line for each public SSH host key: its file name and the checksum of its content, sorted.
undo_host_keys() {
    for _uhk in "$R"/etc/ssh/ssh_host_*_key.pub; do
        [ -f "$_uhk" ] || continue
        printf '%s %s\n' "${_uhk##*/}" "$(cksum <"$_uhk" | tr ' ' _)"
    done | LC_ALL=C sort
}
# undo_host_keys_kept: every host key recorded when the installation began is still there, unchanged: those are the keys the
# operator knows the server by. More keys are fine (an upgrade of openssh-server makes the types a server lacks).
undo_host_keys_kept() {
    _uhf=$(undo_meta hostkeys)
    undo_word "$_uhf" && [ -f "$UNDO_DATA/$_uhf" ] || return 1
    _uhn=$(undo_host_keys)
    while read -r _uhk _uhc; do
        [ -n "$_uhk" ] || continue
        printf '%s\n' "$_uhn" | grep -qxF -- "$_uhk $_uhc" || return 1
    done <"$UNDO_DATA/$_uhf"
}
undo_machine_sig() {
    if [ -s "$R/etc/machine-id" ]; then cksum <"$R/etc/machine-id" | tr ' ' _; else echo none; fi
}
undo_meta() { sed -n "s/^$1 \\([A-Za-z0-9._:-]*\\)\$/\\1/p" "$UNDO_META" 2>/dev/null | head -n 1; }

# undo_safe: the record directory is the installer's: directories of root (not links) inside the safe installer state, its
# files regular files. Read only (uninstall --plan); undo_ready also creates what is missing.
undo_safe() {
    for _urd in "$STATE_DIR" "$UNDO_DIR" "$UNDO_DATA"; do
        [ -d "$_urd" ] && [ ! -L "$_urd" ] && [ "$(stat -c %u "$_urd" 2>/dev/null)" = "$RUN_UID" ] || return 1
    done
    for _urd in "$UNDO_LOG" "$UNDO_META" "$UNDO_BUSY" "$UNDO_ACCESS" "$UNDO_NODENET" "$UNDO_NODEDONE"; do
        [ ! -L "$_urd" ] && { [ ! -e "$_urd" ] || [ -f "$_urd" ]; } || return 1
    done
}
undo_ready() {
    state_ready
    for _urd in "$UNDO_DIR" "$UNDO_DATA"; do
        if [ ! -e "$_urd" ] && [ ! -L "$_urd" ]; then (umask 077; mkdir "$_urd") || die "Cannot create ${_urd#"$R"}"; fi
    done
    undo_safe || die "Unsafe entry of the installer state in ${UNDO_DIR#"$R"}; nothing was changed"
}

# undo_legacy_trace: the first file an older installer leaves that is there (nothing when there is none).
undo_legacy_trace() {
    for _ult in "$CONF_FILE" "$R$API_ACL_CONF" "$R$API_ACL_BIN" "$R$API_ACL_UNIT" "$R$NODE_START_BIN" "$R$NODE_START_UNIT" \
        "$R$NODE_DIR/docker-compose.yml" "$R/etc/sysctl.d/99-sw-net.conf" "$R/etc/systemd/journald.conf.d/99-sw.conf" \
        "$R/etc/systemd/timesyncd.conf.d/99-sw.conf" "$R/etc/modules-load.d/sw-bbr.conf" "$R/etc/fail2ban/jail.d/sw-sshd.local" \
        "$R/etc/nginx/conf.d/selfsni.conf" "$R/etc/nginx/conf.d/default-decoy.conf" "$R/etc/systemd/system/sw-certs-reload.path" \
        "$R/etc/ssh/sshd_config.d/00-sw-hardening.conf" "$R/etc/ssh/sshd_config.d/01-sw-keys-only.conf" "$R$SSH_RB_DIR" \
        "$PENDING_DIR"/* "$NODE_STATE"/*; do
        if [ -e "$_ult" ] || [ -L "$_ult" ]; then printf '%s\n' "${_ult#"$R"}"; return 0; fi
    done
}

# undo_init: before a run that changes the server changes anything. A server with a record goes on with it (it must be this
# server's, and no uninstall may be under way); one with the traces of an older installer and no record is not given a record
# afterwards (what it would call "before" is not); any other server gets a new record, complete before the first change.
undo_init() {
    UNDO_MODE=off
    if [ -e "$UNDO_META" ] || [ -L "$UNDO_META" ]; then
        undo_ready
        [ "$(undo_meta format)" = "$UNDO_FORMAT" ] ||
            die "The record of this installation (${UNDO_DIR#"$R"}) has another format than this installer reads; nothing was changed"
        [ "$(undo_meta machine)" = "$(undo_machine_sig)" ] ||
            die "The record in ${UNDO_DIR#"$R"} was made on another server (the machine ID differs): it is not this installation's; nothing was changed"
        [ ! -e "$UNDO_BUSY" ] ||
            die "This installation is being removed: an uninstall was started and has not finished. Finish it first (sh install.sh uninstall --apply); nothing was changed"
        UNDO_ID=$(undo_meta id)
        undo_word "$UNDO_ID" || die "The record of this installation (${UNDO_META#"$R"}) has no ID; nothing was changed"
        UNDO_MODE=record
        return 0
    fi
    _uit=$(undo_legacy_trace)
    if [ -n "$_uit" ]; then
        UNDO_MODE=legacy
        warn "An older version of the installer worked on this server ($_uit) and left no record of the server before it: nothing is recorded now, and uninstall cannot restore this server (README, section Uninstall)"
        return 0
    fi
    undo_ready
    # A record whose creation was interrupted (no meta yet: nothing was changed after it) is made again.
    rm -f "$UNDO_LOG" "$UNDO_BUSY" "$UNDO_ACCESS" "$UNDO_NODENET" "$UNDO_NODEDONE" && rm -rf "$UNDO_DATA" && (umask 077; mkdir "$UNDO_DATA") ||
        die "Cannot reset ${UNDO_DIR#"$R"}"
    UNDO_MODE=record
    _uiu=$(cat "$R/proc/sys/kernel/random/uuid" 2>/dev/null) || _uiu=
    undo_word "$_uiu" || _uiu=$(date +%Y%m%d%H%M%S)-$$
    for _uiv in $UNDO_UNITS; do
        # shellcheck disable=SC2046
        undo_put unit "$_uiv" $(undo_unit_now "$_uiv")
    done
    # What the uninstall of an earlier installation of this installer held stopped (its receipt) stays known: this installation
    # may start it again, and its uninstall holds it again.
    if [ -f "$UNDO_RECEIPT" ] && [ ! -L "$UNDO_RECEIPT" ]; then
        while read -r _uik _uiv; do
            [ "$_uik" = held ] || continue
            case $_uiv in docker.socket|docker.service|containerd.service) undo_put held "$_uiv" ;; esac
        done <"$UNDO_RECEIPT"
    fi
    for _uiv in $UNDO_SYSCTLS; do
        _uik=${_uiv%%=*}; _uiw=$(sysctl -n "$_uik" 2>/dev/null | head -n 1)
        undo_word "$_uiw" || _uiw=-
        undo_put sysctl "$_uik" "$_uiw"
    done
    _uis=$(undo_sshd_now)
    while read -r _uik _uiw; do
        [ -n "$_uik" ] && undo_word "$_uiw" || continue
        undo_put sshd "$_uik" "$_uiw"
    done <<EOF
$_uis
EOF
    if command -v dpkg-query >/dev/null 2>&1; then
        _uip=$(umask 077; mktemp "$UNDO_DATA/p.XXXXXX") || die "Cannot record the installed packages"
        dpkg-query -W -f '${db:Status-Abbrev} ${binary:Package}\n' 2>/dev/null | awk '$1 == "ii" { print $2 }' | LC_ALL=C sort -u >"$_uip" ||
            die "Cannot record the installed packages (a full disk?); nothing was changed"
        undo_put packages "${_uip##*/}"
    fi
    _uik=$(umask 077; mktemp "$UNDO_DATA/k.XXXXXX") && undo_host_keys >"$_uik" ||
        die "Cannot record the SSH host keys (a full disk?); nothing was changed"
    _uim=$(umask 077; mktemp "$UNDO_DIR/.meta.XXXXXX") || die "Cannot write ${UNDO_META#"$R"}"
    { printf 'format %s\nid %s\nartifact %s\nmachine %s\nhostkeys %s\nstarted %s\n' "$UNDO_FORMAT" "$_uiu" "$INSTALLER_VERSION" \
        "$(undo_machine_sig)" "${_uik##*/}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$_uim" && mv -fT "$_uim" "$UNDO_META" &&
        sync -f "$UNDO_DIR"; } || { rm -f "$_uim"; die "Could not write the record of this installation (a full disk?); nothing was changed"; }
    UNDO_ID=$_uiu
    rm -f "$UNDO_RECEIPT"
    note "The state of the server before this installation is recorded (uninstall: sh install.sh uninstall --plan)"
}

# The UFW rules a run adds and removes. A rule that was there already is not the installer's (uninstall keeps it).
# ufw_added: the added rules of UFW without their comments (a comment does not change what a rule lets through).
ufw_added() {
    _uad0=$(LC_ALL=C ufw show added 2>/dev/null) || return 1
    printf '%s\n' "$_uad0" | sed "s/ comment '[^']*'$//"
}
ufw_has() { ufw_added | grep -qxF "ufw allow $*"; }
# ufw_families_differ RULE...: for a rule PORT/PROTO, UFW (with IPv6 on) allows it in one address family but not in the other
# (its rule files, which hold each family): ufw allow would add, or ufw delete remove, a rule uninstall cannot tell apart.
ufw_families_differ() {
    [ $# -eq 1 ] || return 1
    case $1 in [0-9]*/tcp|[0-9]*/udp) ;; *) return 1 ;; esac
    [ -f "$R/etc/ufw/user.rules" ] && [ -f "$R/etc/ufw/user6.rules" ] || return 1
    grep -q '^IPV6=yes' "$R/etc/default/ufw" 2>/dev/null || return 1
    _ufd4=0; _ufd6=0
    grep -q "^### tuple ### allow ${1#*/} ${1%/*} 0\.0\.0\.0/0 any 0\.0\.0\.0/0 in\( \|$\)" "$R/etc/ufw/user.rules" && _ufd4=1
    grep -q "^### tuple ### allow ${1#*/} ${1%/*} ::/0 any ::/0 in\( \|$\)" "$R/etc/ufw/user6.rules" && _ufd6=1
    [ "$_ufd4" != "$_ufd6" ]
}
# ufw_exposure: what an active UFW keeps closed or open by rule: its added rules ("rule ...") and the TCP ports that listen on an
# address that is not loopback ("port ADDRESS N" for TCP, "port ADDRESS N/udp" for UDP), sorted.
ufw_exposure() {
    _uxr=$(LC_ALL=C ufw show added 2>/dev/null) || return 1
    _uxl=$(ss -tln 2>/dev/null) || return 1
    # UDP too: a UDP listener that came later would be exposed by ufw disable as much as a TCP one ("port N/udp").
    _uxu=$(ss -ulnp 2>/dev/null) || return 1
    # Except the client socket of systemd-timesyncd: it takes a new port of the local range (ip_local_port_range) after every
    # restart, and timesyncd has no server mode. Such a socket is not counted only when it is in that range and every process
    # that holds it is the main process of that unit (as systemd says: a process name can be anybody's). Not systemd-resolved:
    # DNSStubListenerExtra can make it serve on any port; nor networkd, whose DHCP client is on the fixed port 68.
    _uxs=$(systemctl show -p MainPID --value systemd-timesyncd.service 2>/dev/null | head -n 1)
    case $_uxs in ''|0|*[!0-9]*) _uxs= ;; esac
    _uxg=$(sysctl -n net.ipv4.ip_local_port_range 2>/dev/null | head -n 1)
    { printf '%s\n' "$_uxr" | sed -n 's/^\(ufw .*\)$/rule \1/p'
      for _uxp in tcp udp; do
          if [ "$_uxp" = tcp ]; then printf '%s\n' "$_uxl"; else printf '%s\n' "$_uxu"; fi | awk -v s="$([ "$_uxp" = tcp ] || echo /udp)" \
              -v sys="$([ "$_uxp" = tcp ] || printf '%s' "$_uxs")" -v range="$_uxg" '
              BEGIN { n = split(sys, x, " "); for (i = 1; i <= n; i++) own[x[i]] = 1
                      lo = -1; if (split(range, r, " ") == 2 && r[1] ~ /^[0-9]+$/ && r[2] ~ /^[0-9]+$/) { lo = r[1] + 0; hi = r[2] + 0 } }
              # The socket is a client of the system: in the local range, held by main processes of those units only.
              function system_client(p,   u, k, q) {
                  if (n == 0 || lo < 0 || p + 0 < lo || p + 0 > hi) return 0
                  u = $0; if (!sub(/.*users:\(/, "", u)) return 0
                  k = 0
                  while (match(u, /pid=[0-9]+/)) {
                      q = substr(u, RSTART + 4, RLENGTH - 4); if (!(q in own)) return 0
                      k++; u = substr(u, RSTART + RLENGTH)
                  }
                  return k > 0
              }
              NR > 1 && $4 ~ /:[0-9]+$/ {
                  a = $4; p = a; sub(/.*:/, "", p); h = substr(a, 1, length(a) - length(p) - 1); sub(/%.*/, "", h)
                  if (h ~ /^127\./ || h == "[::1]" || h == "::1" || h ~ /^\[::ffff:127\./) next
                  if (s != "" && system_client(p)) next
                  print "port " h " " p s }'
      done
    } | LC_ALL=C sort -u
}
# undo_plan_frees WHAT: --plan predicts that --apply stops a listener of the installation before the access (the node container,
# nginx, HAProxy): its TCP ports (UNDO_PLAN_FREE) do not count as new listeners when the plan judges whether UFW goes off, as
# --apply sees them gone by then. Only the prediction: --apply reads the listeners again.
UNDO_PLAN_FREE=
undo_plan_frees() {
    [ "$UNDO_RUN" = plan ] || return 0
    case $1 in
        node) _upf=$(conf_get NODE_PORT) ;;
        nginx.service) _upf=80 ;;
        haproxy.service) _upf=443 ;;
        *) return 0 ;;
    esac
    case $_upf in ''|*[!0-9]*) return 0 ;; esac
    UNDO_PLAN_FREE="$UNDO_PLAN_FREE $_upf"
}
# undo_ufw_new_exposure: what ufw_exposure shows now that was not there when the installer switched UFW on and is not a rule
# of the installation (each on a line; nothing when there is none). Fails when it cannot be read or was not recorded.
undo_ufw_new_exposure() {
    _uxn=$(undo_lines ufwrules | head -n 1)
    [ -n "$_uxn" ] && [ -f "$UNDO_DATA/$_uxn" ] || return 1
    _uxo=$(undo_lines ufw | awk '$1 == "add" { r = $2; gsub(/,/, " ", r); print "rule ufw allow " r }')
    _uxc=$(ufw_exposure) || return 1
    printf '%s\n' "$_uxc" | grep . | grep -vxF -f "$UNDO_DATA/$_uxn" | { if [ -n "$_uxo" ]; then grep -vxF -- "$_uxo"; else cat; fi; } |
        awk -v free=" $UNDO_PLAN_FREE " '!($1 == "port" && NF == 3 && index(free, " " $3 " "))' || :
}
# ufw_other_action RULE...: UFW has a deny, reject or limit rule for the same traffic, which ufw allow would replace.
# Exit code 2 when the rules cannot be read (that is no proof that there is none).
# Any deny, reject or limit rule that names the port of RULE in any form (with log, a direction, an address, a list, a range or
# the name of the service) counts; one of an application profile, whose ports are not read, counts too.
ufw_other_action() {
    _uoa=$(ufw_added) || return 2
    _uop=; case ${1:-} in [0-9]*/*) _uop=${1%%/*} ;; esac
    [ -n "$_uop" ] || _uop=$(printf '%s\n' "$*" | awk '{ for (i = 1; i < NF; i++) if ($i == "port") { print $(i + 1); exit } }')
    printf '%s\n' "$_uoa" | awk -v s="$*" -v p="$_uop" '
        function names(t,   n, i, x, r) {
            sub(/\/[a-z]+$/, "", t)
            if ((t == "ssh" && p == 22) || (t == "http" && p == 80) || (t == "https" && p == 443)) return 1
            n = split(t, x, ",")
            for (i = 1; i <= n; i++) {
                if (x[i] ~ /^[0-9]+$/ && x[i] + 0 == p + 0) return 1
                if (x[i] ~ /^[0-9]+:[0-9]+$/) { split(x[i], r, ":"); if (p + 0 >= r[1] + 0 && p + 0 <= r[2] + 0) return 1 }
            }
            return 0
        }
        $1 == "ufw" && ($2 == "deny" || $2 == "reject" || $2 == "limit") {
            r = $0; sub(/^ufw [a-z]+ /, "", r); if (r == s) f = 1
            if (p != "") for (i = 3; i <= NF; i++) if ($i == "app" || $i ~ /["\047]/ || names($i)) f = 1
        } END { exit !f }'
}
ufw_add() {
    if [ "$UNDO_MODE" = record ] && ufw_families_differ "$@"; then
        die "UFW allows $* in one address family (IPv4 or IPv6) but not in the other: ufw allow would add a rule uninstall cannot tell apart from the one that is there. Nothing more was changed: allow it in both, or remove it"
    fi
    if [ "$UNDO_MODE" = record ] && ! ufw_has "$@"; then
        # Uninstall could not give back a rule that ufw allow replaces.
        ufw_other_action "$@"
        case $? in
            1) ;;
            2) die "Cannot read the rules of UFW (ufw show added), so it is not shown that ufw allow $* replaces none: nothing more was changed" ;;
            *) die "UFW has a deny, reject or limit rule for $*, which ufw allow would replace (uninstall could not give it back): nothing more was changed. Remove that rule, or allow it yourself" ;;
        esac
        undo_put ufw add "$(undo_join "$@")"
    fi
    q ufw allow "$@"
}
ufw_del() {
    if [ "$UNDO_MODE" = record ] && ufw_families_differ "$@"; then
        die "UFW allows $* in one address family (IPv4 or IPv6) but not in the other: uninstall could not put back what ufw delete removes. Nothing more was changed: allow it in both, or remove it"
    fi
    if [ "$UNDO_MODE" = record ] && ufw_has "$@"; then
        # A rule of before the installation comes back at the end of the rules: only one that is the last now comes back where
        # it was (a rule the installation added goes as it came).
        if ! undo_lines ufw | grep -qxF -- "add $(undo_join "$@")" &&
            [ "$(ufw_added | grep '^ufw ' | tail -n 1)" != "ufw allow $*" ]; then
            die "UFW rule allow $* was there before this installation and is not the last rule: uninstall could not put it back where it is, so it is not removed; nothing more was changed. Remove it yourself if it should go"
        fi
        undo_put ufw del "$(undo_join "$@")"
    fi
    q ufw delete allow "$@"
}

# undo_watch_begin TAG DIR...: before an apt command that adds files of its own choosing (add-apt-repository): what the
# directories hold (names and checksums, never copies: a source may carry credentials). undo_watch_end TAG PATTERN: a file
# that appeared with a name that matches PATTERN is the installer's; any other file that appeared, changed or went is named by
# uninstall as not known (it is not touched).
undo_watch_begin() {
    [ "$UNDO_MODE" = record ] || return 0
    _uwt=$1; _uwpat=$2; shift 2
    # One that a killed run did not finish stays as it is: what appeared since it began is not known to be its command's (a
    # file of somebody else may have appeared meanwhile), so uninstall names it when anything changed there.
    _uwd=$(umask 077; mktemp "$UNDO_DATA/w.XXXXXX") || die "Cannot record the apt sources (a full disk?); nothing more was changed"
    printf 'p %s\n' "$_uwpat" >"$_uwd" || die "Cannot record the apt sources (a full disk?); nothing more was changed"
    for _uwdir in "$@"; do
        for _uwf in "$_uwdir"/* "$_uwdir"/.[!.]*; do
            [ -e "$_uwf" ] || [ -L "$_uwf" ] || continue
            printf 'f %s %s\n' "$(undo_sig "$_uwf")" "${_uwf#"$R"}" >>"$_uwd" ||
                die "Cannot record the apt sources (a full disk?); nothing more was changed"
        done
        printf 'd - %s\n' "${_uwdir#"$R"}" >>"$_uwd" || die "Cannot record the apt sources (a full disk?); nothing more was changed"
    done
    undo_put watch "$_uwt" "${_uwd##*/}"
}
undo_watch_end() {
    [ "$UNDO_MODE" = record ] || return 0
    _uwe=$(undo_lines watch | awk -v t="$1" '$1 == t { n = $2 } END { print n }')
    [ -n "$_uwe" ] || return 0
    _uwd=$UNDO_DATA/$_uwe
    set -- "$1" "${2:-$(sed -n 's/^p //p' "$_uwd" | head -n 1)}"
    [ -n "$2" ] || die "The record of an apt command ($1) has no pattern; nothing more was changed"
    for _uwdir in $(awk '$1 == "d" { print $3 }' "$_uwd"); do
        for _uwf in "$R$_uwdir"/* "$R$_uwdir"/.[!.]*; do
            [ -e "$_uwf" ] || [ -L "$_uwf" ] || continue
            _uwp=${_uwf#"$R"}
            undo_word "$_uwp" || { warn "An apt command added a file with an unexpected name in $_uwdir: uninstall will not know it"; continue; }
            _uwb=$(awk -v p="$_uwp" '$1 == "f" && $3 == p { print $2; exit }' "$_uwd")
            _uwn=$(undo_sig "$_uwf")
            if [ -z "$_uwb" ]; then
                # shellcheck disable=SC2254
                case ${_uwp##*/} in
                    $2) undo_has file "$_uwp" || undo_put file "$_uwp" absent -; undo_wrote "$_uwp" "$_uwn" ;;
                    *) undo_put unknown "$_uwp" new ;;
                esac
            elif [ "$_uwb" != "$_uwn" ]; then
                undo_put unknown "$_uwp" changed
            fi
        done
    done
    for _uwp in $(awk '$1 == "f" { print $3 }' "$_uwd"); do
        [ -e "$R$_uwp" ] || [ -L "$R$_uwp" ] || { ! undo_word "$_uwp" || undo_put unknown "$_uwp" removed; }
    done
    undo_put watched "$1" "$_uwe"
}
# undo_watch_finished NAME: the watch of data/NAME was finished (undo_watch_end).
undo_watch_finished() { undo_lines watched | awk -v n="$1" '$2 == n { f = 1 } END { exit !f }'; }
# undo_watch_changed NAME: something in the directories of the unfinished watch data/NAME appeared, changed or went since it began.
undo_watch_changed() {
    _uwd=$UNDO_DATA/$1
    [ -f "$_uwd" ] || return 0
    for _uwdir in $(awk '$1 == "d" { print $3 }' "$_uwd"); do
        for _uwf in "$R$_uwdir"/* "$R$_uwdir"/.[!.]*; do
            [ -e "$_uwf" ] || [ -L "$_uwf" ] || continue
            # A file the installation recorded itself, with what it wrote there (written by a step, or taken by a finished
            # watch), goes back with it; one with only the intent (killed before its content was recorded) does not.
            undo_has after "${_uwf#"$R"}" && continue
            [ "$(awk -v p="${_uwf#"$R"}" '$1 == "f" && $3 == p { print $2; exit }' "$_uwd")" = "$(undo_sig "$_uwf")" ] || return 0
        done
    done
    for _uwp in $(awk '$1 == "f" { print $3 }' "$_uwd"); do
        undo_has after "$_uwp" && continue
        [ -e "$R$_uwp" ] || [ -L "$R$_uwp" ] || return 0
    done
    return 1
}

# Is somebody else working with the packages? The lock files say it (fuser, from psmisc: on Ubuntu and a usual Debian). The
# names of processes do not: the watcher of unattended-upgrades (unattended-upgrade-shutdown) and PackageKit's daemon run
# for as long as the machine is up, or minutes after an upgrade, and hold no lock; waiting for them made every apt call of
# the installer wait for up to 15 minutes (found on a fresh Ubuntu 24.04 server). Without fuser the names of the programs
# that do the work are used, and a run of unattended-upgrade is told apart by its command line.
apt_busy() {
    if command -v fuser >/dev/null 2>&1; then
        fuser "$R/var/lib/dpkg/lock-frontend" "$R/var/lib/dpkg/lock" "$R/var/lib/apt/lists/lock" "$R/var/cache/apt/archives/lock" >/dev/null 2>&1
        return
    fi
    pgrep -x apt >/dev/null 2>&1 || pgrep -x apt-get >/dev/null 2>&1 || pgrep -x dpkg >/dev/null 2>&1 \
        || pgrep -f '/usr/bin/unattended-upgrade( |$)' >/dev/null 2>&1 \
        || pgrep -x packagekitd >/dev/null 2>&1 || pgrep -f apt.systemd.daily >/dev/null 2>&1
}

# A fresh Ubuntu starts unattended-upgrades and holds the dpkg lock for a while: wait (up to 15 minutes), do not fail with
# "Could not get lock". apt itself also waits (DPkg::Lock::Timeout).
apt_wait() {
    _aw=0
    while apt_busy; do
        [ "$_aw" -eq 0 ] && note "waiting for another apt or dpkg process (usually unattended-upgrades) to release the lock ..."
        if [ "$_aw" -ge "${APT_WAIT_MAX:-900}" ]; then note "the dpkg lock was not released in $_aw s, going on"; return 1; fi
        sleep "${APT_WAIT_STEP:-5}"; _aw=$((_aw + ${APT_WAIT_STEP:-5}))
    done
    [ "$_aw" -gt 0 ] && note "the lock was released after $_aw s"
    return 0
}

# A dpkg run that was interrupted (a reboot, a kill, a lost session during apt) leaves packages unpacked or half configured,
# and apt refuses to work until `dpkg --configure -a` has finished them (found on a real server). Once no other package manager
# is at work, dpkg --audit tells whether that is so; then the installer says so and finishes the configuration itself. A state
# that dpkg cannot finish stops the run. While another package manager still holds the lock, its own work is not mistaken for
# an interruption: apt waits for the lock itself (DPkg::Lock::Timeout). Every entry point comes here (apt_step, and the steps docker
# and full before their checks of Docker, which an interrupted installation of Docker itself would stop), and the node is made
# safe first: the repair may start or restart Docker (node_safe_for_packages). A repair with Docker held stopped is over only
# when Docker is known to be safe and, after an interrupted installation of Docker, active (docker_after_hold).
apt_ready() {
    apt_wait || return 0
    # The report of dpkg --audit is its standard output (its exit code also says 1 for a finding on newer dpkg); a warning
    # of dpkg on its error output is no unfinished package.
    _audit=$(dpkg --audit 2>/dev/null) || :
    if [ -z "$_audit" ]; then
        # A run killed after its repair, before Docker was started: that start is finished now (docker_after_hold).
        if [ -e "$DOCKER_START_MARK" ]; then
            state_ready
            note "An earlier run repaired the packages with Docker held stopped and was stopped before Docker was started: that is finished now"
            docker_after_hold "$(cat "$DOCKER_START_MARK")"
        fi
        return 0
    fi
    printf '%s\n' "$_audit" | sed 's/^/dpkg --audit: /' >>"$LOG_FILE" 2>/dev/null
    warn "An earlier package installation was interrupted (dpkg --audit lists unfinished packages): finishing it with dpkg --configure -a"
    state_ready
    node_safe_for_packages
    _ar_hold=$NODE_HOLD_DOCKER
    if [ "$_ar_hold" != 0 ]; then
        printf '%s\n' "$_audit" | state_put "$DOCKER_START_MARK" || die "Cannot write ${PENDING_DIR#"$R"}"
        docker_hold_on
    fi
    if ! run_cmd "Finishing the interrupted package configuration (dpkg --configure -a)" dpkg --force-confold --configure -a; then
        [ "$_ar_hold" = 0 ] || docker_hold_off
        apt_busy && die "Another package manager started while dpkg --configure -a was about to run; nothing was repaired: run the installer again"
        die "dpkg --configure -a failed: finish the package configuration by hand (journal: $LOG_FILE)"
    fi
    [ "$_ar_hold" = 0 ] || docker_hold_off || die "The hold on Docker could not be removed"
    _ar_before=$_audit
    _audit=$(dpkg --audit 2>/dev/null) || :
    if [ -n "$_audit" ]; then
        printf '%s\n' "$_audit" | sed 's/^/dpkg --audit: /' >>"$LOG_FILE" 2>/dev/null
        die "dpkg still lists unfinished packages after dpkg --configure -a: repair them by hand (dpkg --audit; journal: $LOG_FILE)"
    fi
    ok "The interrupted package configuration is finished"
    if [ "$_ar_hold" = 0 ]; then rm -f "$DOCKER_START_MARK"; else docker_after_hold "$_ar_before"; fi
}
# dpkg_unfinished: dpkg --audit lists unfinished packages (an interrupted run of apt or dpkg).
dpkg_unfinished() { [ -n "$(dpkg --audit 2>/dev/null)" ]; }
# apt_step "description" COMMAND...: an apt command (apt_get or apt_run) after apt_ready, with the screen of run_cmd.
apt_step() { _as=$1; shift; apt_ready; run_cmd "$_as" "$@"; }

has_vendor_apt_repo() { [ -f "$R/etc/apt/sources.list.d/docker.list" ] || [ -f "$R/etc/apt/sources.list.d/nginx.list" ]; }
apt_update_checked() { apt-get -o DPkg::Lock::Timeout=600 -o APT::Update::Error-Mode=any update; }
apt_get() {
    if has_vendor_apt_repo; then
        secure_apt_repos || return 1
        # APT may otherwise keep using old indices on a partial update, even after the unsafe keyring was replaced.
        # Repeat the strict refresh on retry too: a previous run may have stopped just after replacing the keyring.
        apt_update_checked || return 1
        [ "$*" != update ] || return 0
    fi
    apt-get -o DPkg::Lock::Timeout=600 "$@"
}
apt_run() {
    if has_vendor_apt_repo; then secure_apt_repos && apt_update_checked || return 1; fi
    "$@"
}

apt_install() { apt_step "Installing packages: $*" apt_get install -y -o Dpkg::Options::=--force-confold "$@" || die "Could not install: $*"; }

# After a kernel update (the base step) the server needs a reboot.
reboot_hint() {
    if [ -f "$R/var/run/reboot-required" ]; then
        warn "A reboot is needed (a kernel update is installed; running kernel: $(uname -r)). Reboot after the installation and check:"
        warn "docker ps, systemctl is-active haproxy nginx fail2ban sw-node-api-acl, and that the node is online in the panel."
    fi
}

# gpg_fprs FILE [PRIVATE_HOME]: print the primary fingerprints, one per line.
# Even --show-keys needs a writable GnuPG home on a clean host.
gpg_fprs() (
    _gpg_home=${2:-}
    if [ -z "$_gpg_home" ]; then
        _gpg_home=$(mktemp -d) || return 1
        trap 'rm -rf "$_gpg_home"' EXIT
        trap 'exit 1' HUP INT TERM
    fi
    _gpg_out=$(gpg --no-options --batch --no-autostart --homedir "$_gpg_home" --show-keys --with-colons "$1" 2>/dev/null) || return 1
    printf '%s\n' "$_gpg_out" | awk -F: '$1=="pub"{p=1;next} p&&$1=="fpr"{print $10;p=0}'
)

# gpg_only_fprs FILE "FPR1 FPR2" [PRIVATE_HOME]: success only for a nonempty keyring containing exclusively pinned keys.
# APT trusts every key of the keyring a source names, so one pinned key beside an unknown one is not enough.
gpg_only_fprs() {
    [ -f "$1" ] || return 1
    _gf=$(gpg_fprs "$1" "${3:-}") || return 1
    [ -n "$_gf" ] || return 1
    for _gk in $_gf; do
        case " $2 " in *" $_gk "*) ;; *) return 1 ;; esac
    done
    return 0
}

# fetch_key URL DEST "FPRS" armored|binary: downloads a signing key over HTTPS (never plain HTTP), and installs at DEST a
# keyring with only the primary keys that have a pinned fingerprint, and their subkeys: another key in the download is left
# out (and named in the journal). The keyring is exported from a temporary GnuPG home, checked, written next to DEST and
# renamed over it, so APT never reads a half-written or an unchecked file.
fetch_key() (
    case $1 in https://*) ;; *) echo "signing key: $1 is not an https address" >&2; return 1 ;; esac
    _kt=
    _kh=
    _ke=
    trap 'rm -f "$_kt" "$_ke"; rm -rf "$_kh"' EXIT
    trap 'exit 1' HUP INT TERM
    _kt=$(mktemp) || return 1
    _kh=$(mktemp -d) || return 1
    fetch_key_into "$@"
)

# The work of fetch_key; its temporary files ($_kt the download, $_kh the GnuPG home, $_ke the new keyring) are removed by it.
fetch_key_into() {
    _kok=0
    for _try in 1 2; do
        : >"$_kt"
        if curl -q --proto '=https' --tlsv1.2 -fsS --connect-timeout 10 -m 40 -o "$_kt" "$1"; then _kok=1; break; fi
        echo "signing key: download attempt $_try of $1 failed" >&2
        [ "$_try" = 2 ] || sleep 3
    done
    [ "$_kok" = 1 ] || return 1
    _ka=
    _kfps=$(gpg_fprs "$_kt" "$_kh") || return 1
    for _gk in $_kfps; do
        case " $3 " in
            *" $_gk "*) _ka="$_ka $_gk" ;;
            *) echo "signing key: $1 also holds the key $_gk, which is not pinned: it is left out of the keyring" >&2 ;;
        esac
    done
    [ -n "$_ka" ] || { echo "signing key: $1 holds no key with a pinned fingerprint" >&2; return 1; }
    undo_mkdirs "$(dirname "$2")"
    mkdir -p "$(dirname "$2")" || return 1
    _ke=$(mktemp "$(dirname "$2")/.$(basename "$2").XXXXXX") || { _ke=; return 1; }
    gpg --batch --quiet --no-autostart --homedir "$_kh" --import "$_kt" || return 1
    _karm=; [ "$4" = armored ] && _karm=--armor
    # shellcheck disable=SC2086
    gpg --batch --quiet --no-autostart --homedir "$_kh" $_karm --export $_ka >"$_ke" || return 1
    gpg_only_fprs "$_ke" "$3" "$_kh" || { echo "signing key: the keyring made from $1 does not hold exactly the pinned keys" >&2; return 1; }
    undo_write "$2" "$_ke"
    chmod 644 "$_ke" || return 1
    mv -fT "$_ke" "$2" || return 1
    _ke=
    return 0
}

# ---------------------------------------------------------------- preflight

# net_check LABEL URL: reachable means that some HTTP answer came back.
net_check() {
    _nc=$(curl -s -m 8 -o /dev/null -w '%{http_code}' "$2" 2>/dev/null)
    case "$_nc" in ''|000) res warn "$1" "$2 is not reachable" ;; *) res ok "$1" "$2 answers" ;; esac
}

step_preflight() {
    title "Preflight checks"
    R_OK=0; R_WARN=0; R_FAIL=0
    case "${ID:-}:${VERSION_ID:-}" in
        ubuntu:22.04|ubuntu:24.04|debian:12) res ok "Operating system" "${PRETTY_NAME:-$ID}" ;;
        *) res warn "Operating system" "${PRETTY_NAME:-unknown}: written for Debian 12 and Ubuntu 22.04 / 24.04" ;;
    esac
    if command -v apt-get >/dev/null 2>&1; then res ok "Package manager" "apt"; else res fail "Package manager" "apt-get not found: only Debian and Ubuntu are supported"; fi
    case "$(uname -m)" in
        x86_64|aarch64) res ok "Architecture" "$(uname -m)" ;;
        *) res warn "Architecture" "$(uname -m): the node image may not exist for it" ;;
    esac
    _mem=$(awk '/^MemTotal:/{printf "%d", $2/1024}' /proc/meminfo 2>/dev/null)
    if [ "${_mem:-0}" -ge 900 ]; then res ok "Memory" "${_mem} MB, CPUs: $(nproc 2>/dev/null)"; else res warn "Memory" "${_mem:-?} MB (1 GB or more is recommended)"; fi
    _free=$(df -Pm / 2>/dev/null | awk 'NR==2{print $4}')
    if [ "${_free:-0}" -ge 3000 ]; then res ok "Free space on /" "${_free} MB"; else res warn "Free space on /" "${_free:-?} MB (3 GB or more is recommended)"; fi
    net_check "Internet: Docker" "https://download.docker.com/linux/ubuntu/gpg"
    net_check "Internet: nginx repository" "https://nginx.org/keys/nginx_signing.key"
    if [ "$(haproxy_source)" = ppa ]; then net_check "Internet: HAProxy PPA" "https://ppa.launchpadcontent.net/vbernat/haproxy-${HAPROXY_VERSION:-$DEFAULT_HAPROXY_VERSION}/ubuntu/"; fi
    if [ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = yes ]; then res ok "Time synchronisation" "NTP works"; else res warn "Time synchronisation" "not synchronised (REALITY tolerates a skew of 60 s); the system step sets up NTP"; fi
    _busy=$(ss -tlnp 2>/dev/null | awk 'NR>1 && $4 ~ /:(80|443)$/ {print $4 " " $6}' | grep -Ev 'nginx|haproxy|docker-proxy' | head -n2 | tr '\n' ';')
    if [ -z "$_busy" ]; then res ok "Ports 80 and 443" "free, or held by the components of the node"; else res warn "Ports 80 and 443" "in use: $_busy"; fi
    if docker_held_owed; then
        res warn "Docker service" "stopped by the uninstall of the earlier installation: the steps docker and full start it again once what it would start is known to be safe"
    elif ! docker_service_active && { command -v docker >/dev/null 2>&1 || node_state_on_disk || ! docker_is_fresh; }; then
        res fail "Docker service" "docker.service is not active; the Docker socket was not used"
    fi
    if [ -f "$R/var/run/reboot-required" ]; then res warn "Pending reboot" "required (a kernel update is already installed)"; else res ok "Pending reboot" "none"; fi
    res_summary
    [ "$R_FAIL" -eq 0 ] || return 2
    return 0
}

# ---------------------------------------------------------------- steps

step_base() {
    title "Base packages and system upgrade"
    apt_step "Updating the package lists" apt_get update || die "apt-get update failed"
    if [ "$BASE_UPGRADE" = yes ]; then
        apt_step "Upgrading the installed packages (apt upgrade)" apt_get -y -o Dpkg::Options::=--force-confold upgrade || die "apt-get upgrade failed"
    else
        note "BASE_UPGRADE=no: the installed packages are not upgraded"
    fi
    apt_install curl ca-certificates gnupg rsync openssl ufw iproute2 procps
}

# BBR and a network profile, a journal size limit, NTP with fallback servers. fq takes effect for interfaces after a reboot;
# bbr applies to new connections at once.
step_system() {
    title "System tuning: sysctl (BBR), journald, NTP"
    for _sys_dir in "$R/etc/systemd/journald.conf.d" "$R/etc/systemd/timesyncd.conf.d" "$R/etc/modules-load.d" "$R/etc/sysctl.d"; do
        undo_mkdirs "$_sys_dir"; mkdir -p "$_sys_dir"
    done
    # A service is restarted only when this run changed its configuration (a rerun restarts nothing).
    _sys_sig=$(files_sig "$R/etc/systemd/journald.conf.d/99-sw.conf")
    config_begin systemd-journald || die "Cannot write $PENDING_DIR"
    printf '[Journal]\nSystemMaxUse=200M\n' | write_file "$R/etc/systemd/journald.conf.d/99-sw.conf"
    _sys_ch=$(sig_changed "$_sys_sig" "$R/etc/systemd/journald.conf.d/99-sw.conf")
    q service_apply systemd-journald "$_sys_ch" restart
    # The limit applies as the journal grows; nothing that is in it already is deleted (uninstall could not bring it back).
    # The Ubuntu NTP server is unreachable from some networks (UDP 123 filtered), so there are fallback servers.
    _sys_sig=$(files_sig "$R/etc/systemd/timesyncd.conf.d/99-sw.conf")
    config_begin systemd-timesyncd || die "Cannot write $PENDING_DIR"
    printf '[Time]\nNTP=time.cloudflare.com 0.pool.ntp.org 1.pool.ntp.org 2.pool.ntp.org\nFallbackNTP=ntp.ubuntu.com\n' \
        | write_file "$R/etc/systemd/timesyncd.conf.d/99-sw.conf"
    _sys_ch=$(sig_changed "$_sys_sig" "$R/etc/systemd/timesyncd.conf.d/99-sw.conf")
    q service_apply systemd-timesyncd "$_sys_ch" restart
    echo tcp_bbr | write_file "$R/etc/modules-load.d/sw-bbr.conf"
    q modprobe tcp_bbr
    write_file "$R/etc/sysctl.d/99-sw-net.conf" <<'EOF'
# Network profile of a Remnawave node. Server-side TCP Fast Open is deliberately not enabled.
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.ipv4.tcp_slow_start_after_idle = 0
net.ipv4.tcp_mtu_probing = 1
net.ipv4.tcp_max_syn_backlog = 4096
EOF
    q sysctl -q -p "$R/etc/sysctl.d/99-sw-net.conf"
    kv "TCP congestion control" "$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null)"
    kv "Queue discipline" "$(sysctl -n net.core.default_qdisc 2>/dev/null) (interfaces after a reboot)"
    kv "NTP synchronised" "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)"
}

# fail2ban for SSH: a node sees tens of thousands of failed logins a day. Loopback, the panel and the extra list are never banned.
step_fail2ban() {
    title "fail2ban for SSH"
    ask_ssh_port; save_conf
    if ! command -v fail2ban-client >/dev/null 2>&1; then
        undo_step fail2ban
        apt_install fail2ban python3-systemd
    elif ! python3 -c 'import systemd.journal' >/dev/null 2>&1; then
        apt_install python3-systemd
    fi
    _ign="127.0.0.1/8 ::1"
    [ -z "${PANEL_ALLOW_IP:-}" ] || _ign="$_ign $PANEL_ALLOW_IP"
    [ -z "${FAIL2BAN_IGNORE_EXTRA:-}" ] || _ign="$_ign $FAIL2BAN_IGNORE_EXTRA"
    _f2b_sig=$(files_sig "$R/etc/fail2ban/jail.d/sw-sshd.local")
    undo_step fail2ban
    config_begin fail2ban || die "Cannot write $PENDING_DIR"
    write_file "$R/etc/fail2ban/jail.d/sw-sshd.local" <<EOF
[DEFAULT]
ignoreip = $_ign
bantime = 1h
findtime = 10m
maxretry = 5
backend = systemd

[sshd]
enabled = true
port = $SSH_PORT
EOF
    q systemctl enable fail2ban
    service_apply fail2ban "$(sig_changed "$_f2b_sig" "$R/etc/fail2ban/jail.d/sw-sshd.local")" restart || die "fail2ban did not start"
    sleep 2
    fail2ban-client status sshd 2>&1 | head -n 8 | dimcat
}

# undo_hostname NAME: /etc/hostname is recorded before hostnamectl gives the server the name NAME (it writes the file).
undo_hostname() {
    [ "$UNDO_MODE" = record ] || return 0
    _uhn=$(umask 077; mktemp "$STAGE_DIR/.hostname.XXXXXX") || die "mktemp failed"
    printf '%s\n' "$1" >"$_uhn" || { rm -f "$_uhn"; die "Could not stage the host name"; }
    undo_write "$R/etc/hostname" "$_uhn"
    rm -f "$_uhn"
}
# hostname_set NAME: the static and running host name; the pretty name stays what it was.
hostname_set() {
    # With --static and --transient only those two change: the pretty name is left untouched (hostnamectl(1)), so no moment
    # exists in which it is gone and uninstall has nothing of it to give back.
    hostnamectl set-hostname --static --transient "$1"
}
# hosts_append LINE: /etc/hosts gets LINE at its end (append_line), in a copy renamed over it.
hosts_append() {
    _hat=$(mktemp) || die "mktemp failed"
    if [ -f "$R/etc/hosts" ]; then cat "$R/etc/hosts" >"$_hat" || { rm -f "$_hat"; die "Could not read /etc/hosts"; }; fi
    append_line "$_hat" "$1"
    hosts_write "$_hat"
}
# hosts_write FILE: /etc/hosts gets the content of FILE (which is removed), its old content in a backup.
hosts_write() {
    undo_file "$R/etc/hosts"
    undo_hosts_edits "$R/etc/hosts" "$1"
    undo_write "$R/etc/hosts" "$1"
    backup_file "$R/etc/hosts"
    replace_with "$1" "$R/etc/hosts" || { rm -f "$1"; die "Could not write /etc/hosts"; }
    rm -f "$1"
}

step_hostname() {
    title "Host name and /etc/hosts"
    ask_domain; ask_node_ip; save_conf
    undo_hostname "$NODE_DOMAIN"
    hostname_set "$NODE_DOMAIN" || die "hostnamectl failed"
    _short=${NODE_DOMAIN%%.*}
    # Is there already a line of this address that names the domain (a comment ends the names)?
    if awk -v ip="$NODE_IP" -v d="$NODE_DOMAIN" '$1 == ip { for (i = 2; i <= NF; i++) { if ($i ~ /^#/) break; if ($i == d) f = 1 } } END { exit !f }' "$R/etc/hosts" 2>/dev/null; then
        note "/etc/hosts already has $NODE_IP $NODE_DOMAIN"
    else
        hosts_append "$NODE_IP $NODE_DOMAIN $_short"
        ok "added to /etc/hosts: $NODE_IP $NODE_DOMAIN $_short"
    fi
    kv "hostname" "$(hostname)"
    kv "hostname -f" "$(hostname -f 2>/dev/null)"
}

# ss_sshd_addrs local|peer: the local or the peer address:port of every established TCP connection that belongs to sshd (the
# open SSH sessions), one per line. Read from the kernel (ss), not from the environment: sudo drops SSH_CONNECTION.
ss_sshd_addrs() {
    _ssa=$(ss -Htnp state established 2>/dev/null) || return 1
    printf '%s\n' "$_ssa" | awk -v want="$1" '
        /[,(]"sshd(-session|-auth)?",pid=/ {
            k = 0
            for (i = 1; i <= NF; i++) if ($i ~ /:[0-9]+$/) { k++; if ((want == "local" && k == 1) || (want == "peer" && k == 2)) { print $i; break } }
        }'
}

# ssh_ports: the ports the firewall keeps open for SSH, one per line: SSH_PORT, every port sshd listens on (sshd -T lists each
# Port line) and the local port of every open SSH session; SSH_CONNECTION adds its port when the environment still has it.
ssh_ports() {
    _spl=$(ss_sshd_addrs local) || return 1
    {
        printf '%s\n' "${SSH_PORT:-}"
        sshd -T 2>/dev/null | awk '$1 == "port" { print $2 }'
        printf '%s\n' "$_spl" | sed 's/.*://'
        _spc=${SSH_CONNECTION:-}; [ -z "$_spc" ] || printf '%s\n' "${_spc##* }"
    } | while IFS= read -r _spp; do v_port "$_spp" && printf '%s\n' "$_spp"; done | sort -un
}

# ssh_origins: the addresses the open SSH sessions come from (the way the operator reaches this server), one per line.
ssh_origins() {
    _spo=$(ss_sshd_addrs peer) || return 1
    printf '%s\n' "$_spo" | sed 's/:[0-9]*$//; s/^\[//; s/\]$//; s/^::ffff://' | LC_ALL=C grep -E '^[0-9A-Fa-f:.]+$' | sort -u
}

# no_ssh_port_overlap: stops when the node API port is also an SSH port (the firewall would restrict SSH to the panel).
no_ssh_port_overlap() {
    for _sp in $1; do
        [ "$_sp" != "$NODE_PORT" ] || die "The node API port $NODE_PORT is also an SSH port: the firewall would close SSH to everybody but the panel. Choose another NODE_PORT"
    done
}

# A failed deletion can be harmless when there was no rule to delete; read UFW's own list to distinguish it.
remove_public_ufw_rule() {
    ufw_del "$NODE_PORT/tcp" && return 0
    _ufw_added=$(LC_ALL=C ufw show added 2>/dev/null) || return 1
    printf '%s\n' "$_ufw_added" | awk -v port="$NODE_PORT/tcp" '
        NF == 3 && $1 == "ufw" && $2 == "allow" && $3 == port { found=1 }
        END { exit found }'
}

sync_ufw_panel_rules() {
    for _ufw_ip in $PANEL_ALLOW_IP; do
        ufw_add from "$_ufw_ip" to any port "$NODE_PORT" proto tcp ||
            die "UFW could not allow the panel on port $NODE_PORT"
    done
    remove_public_ufw_rule || die "UFW could not remove the unrestricted rule for port $NODE_PORT"
    _ufw_added=$(LC_ALL=C ufw show added 2>/dev/null) || die "Could not read the UFW rule list"
    _ufw_previous=$(printf '%s\n' "$_ufw_added" | awk -v p="$NODE_PORT" '
        NF == 10 && $1 == "ufw" && $2 == "allow" && $3 == "from" && $5 == "to" &&
            $6 == "any" && $7 == "port" && $8 == p && $9 == "proto" && $10 == "tcp" { print $4 }
        NF == 10 && $1 == "ufw" && $2 == "allow" && $3 == "proto" && $4 == "tcp" &&
            $5 == "from" && $7 == "to" && $8 == "any" && $9 == "port" && $10 == p { print $6 }')
    for _ufw_old in $_ufw_previous; do
        _ufw_old=${_ufw_old%/32}
        v_ipv4 "$_ufw_old" || continue
        case " $PANEL_ALLOW_IP " in *" $_ufw_old "*) continue ;; esac
        ufw_del from "$_ufw_old" to any port "$NODE_PORT" proto tcp ||
            die "UFW could not remove an old panel rule for port $NODE_PORT"
    done
}

# UFW: SSH first, so that enabling the firewall cannot cut the session. The node API port is opened for the panel only.
step_firewall() {
    title "Firewall (UFW)"
    ask_ssh_port; ask_node_port; ask_panel_ip
    node_port_guard
    panel_destination_guard
    command -v ufw >/dev/null 2>&1 || apt_install ufw
    # Every port sshd serves and the port of every open session, whatever SSH_PORT says; a rule that cannot be added stops the
    # run before the firewall is switched on.
    _ssh_ports=$(ssh_ports) || die "Could not read open SSH sessions; UFW was not changed"
    no_ssh_port_overlap "$_ssh_ports"
    # The state before any change: only "Status: inactive" shows that UFW was off (uninstall would switch it off again); an
    # error of ufw status shows nothing, and UFW is then not changed at all.
    _fws=$(ufw_state)
    [ "$_fws" != unknown ] || die "Cannot read the state of UFW (ufw status): UFW was not changed"
    for _sp in $_ssh_ports; do
        [ "$_sp" = "$SSH_PORT" ] || warn "SSH also uses port $_sp (sshd or an open session), not only $SSH_PORT: keeping $_sp open as well"
        ufw_add "$_sp/tcp" || die "UFW could not allow SSH on port $_sp: the firewall is not switched on (see the journal $LOG_FILE)"
    done
    ufw_add 80/tcp && ufw_add 443/tcp || die "UFW could not allow HTTP and HTTPS"
    # The node API port only for the panel: the panel's rules first, then an older rule that opened it to everyone is removed.
    if [ "${DEFER_PANEL_UFW:-0}" != 1 ]; then sync_ufw_panel_rules; fi
    # Rules added to an active UFW take effect at once; enabling it again would reload every rule for nothing.
    if [ "$_fws" = active ]; then
        note "UFW is already on: not enabled again"
    else
        if [ "$UNDO_MODE" = record ] && ! undo_has ufwon ufw; then
            # What UFW would keep closed once uninstall switches it off again: its rules and the listening ports now. Something
            # added later (a rule, a listener) is not exposed by uninstall: UFW then stays on.
            _fwx=$(umask 077; mktemp "$UNDO_DATA/u.XXXXXX") || die "Cannot record the rules of UFW (a full disk?); UFW was not changed"
            ufw_exposure >"$_fwx" || { rm -f "$_fwx"; die "Cannot read the rules of UFW and the listening ports; UFW was not changed"; }
            undo_put ufwrules "${_fwx##*/}"
            undo_put ufwon ufw
        fi
        q ufw --force enable || die "UFW could not be enabled (see the journal $LOG_FILE)"
    fi
    save_conf firewall
    if [ "${DEFER_PANEL_UFW:-0}" = 1 ]; then
        ok "UFW is on: SSH $SSH_PORT, 80, 443; node API rules left unchanged until apiacl"
    else
        ok "UFW is on: SSH $SSH_PORT, 80, 443, node API port $NODE_PORT only for $PANEL_ALLOW_IP"
    fi
    ufw status | sed -n '1,14p' | dimcat
    warn "UFW does not close a port that Docker publishes: the step for the node API port adds the DOCKER-USER chain rules"
}

# api_acl_helper_script: the helper that applies and verifies the node API ACL (/usr/local/sbin/sw-node-api-acl.sh).
api_acl_helper_script() {
    printf '#!/bin/sh\nRE_PORT=%s\nRE_IPV4_LIST=%s\nCONF=%s\nSAVED=%s\nLOCK=%s\n' \
        "'$RE_PORT'" "'$RE_IPV4_LIST'" "'$R$API_ACL_CONF'" "'$CONF_FILE'" "'$R/run/sw-node-api-acl.lock'"
    cat <<'EOF'
# Applies and verifies the restriction of the node API port (published by Docker) to the panel.
# Written by the Swellwright node installer; its settings are in /etc/sw-node-api-allow.conf.
#
# The allowed sources RETURN (they leave DOCKER-USER, Docker's own rules go on), then a DROP for everybody else, at the top of
# DOCKER-USER. apply deletes the old rules for the port and inserts the new ones in one iptables-restore transaction (all or
# nothing): the port is never without its DROP, and a failed or interrupted run leaves the previous rules in force.
set -f
fail() { printf '%s\n' "$*" >&2; exit 1; }
valid_values() {
    case $NODE_PORT$ALLOW_SRC in *'
'*) return 1 ;; esac
    printf '%s\n' "$NODE_PORT" | grep -Eq "$RE_PORT" &&
    printf '%s\n' "$ALLOW_SRC" | grep -Eq "$RE_IPV4_LIST"
}
load_config() {
    [ -r "$CONF" ] || fail "cannot read $CONF"
    NODE_PORT=$(sed -n 's/^NODE_PORT=//p' "$CONF")
    ALLOW_SRC=$(sed -n 's/^ALLOW_SRC="\(.*\)"$/\1/p' "$CONF")
    [ "$(wc -l <"$CONF" | tr -d ' ')" = 2 ] && valid_values || fail "invalid node API ACL configuration"
}
panel_set() { printf '%s\n' "$1" | tr ' ' '\n' | LC_ALL=C sort -u; }
TMP=
STAGED=
trap 'rm -f "$TMP" "$STAGED"' EXIT
trap 'exit 1' HUP INT TERM
exec 7>>"$LOCK" && flock 7 || fail "cannot lock the node API ACL"

# Only the exact shapes the installer has written, including legacy unmarked rules.
owned() {
  rules=$(iptables -w 10 -S DOCKER-USER 2>/dev/null) || return 1
  printf '%s\n' "$rules" | awk -v p="$NODE_PORT" '
    $1 == "-A" && $2 == "DOCKER-USER" {
      if ($3 == "-s" && $4 ~ /^[0-9.]+(\/32)?$/) { i=5; target="RETURN" }
      else { i=3; target="DROP" }
      if (NF != i+9 || $i != "-p" || $(i+1) != "tcp" || $(i+2) != "-m" || $(i+3) != "conntrack" ||
          $(i+8) != "-j" || $(i+9) != target) next
      orig="--ctorigdstport " p; dir="--ctdir ORIGINAL"
      a=$(i+4) " " $(i+5); b=$(i+6) " " $(i+7)
      if ((a == orig && b == dir) || (a == dir && b == orig)) { sub(/^-A /, "-D "); print }
    }'
}
commit() {
  iptables-restore --wait 10 --noflush <"$TMP" || { echo "iptables-restore refused the new rules: the previous rules are unchanged" >&2; return 1; }
}

verify_forward() {
  forward=$(iptables -w 10 -S FORWARD) || return 1
  [ "$(printf '%s\n' "$forward" | awk '$1 == "-A" {print; exit}')" = '-A FORWARD -j DOCKER-USER' ] ||
    { echo "FORWARD does not begin with an unconditional jump to DOCKER-USER" >&2; return 1; }
}
verify() {
  verify_forward || return 1
  rules=$(iptables -w 10 -S DOCKER-USER) || return 1
  # Check the exact effective prefix, including order. Either listing order of the two conntrack options is valid.
  printf '%s\n' "$rules" | awk -v p="$NODE_PORT" -v src="$ALLOW_SRC" '
    BEGIN { n=split(src, ip, " "); a=" --ctorigdstport " p " --ctdir ORIGINAL"; b=" --ctdir ORIGINAL --ctorigdstport " p }
    $1 == "-A" {
      if (++i > n+1) next
      prefix="-A DOCKER-USER"
      if (i <= n) { prefix=prefix " -s " ip[i]; sub(" -s " ip[i] "/32 ", " -s " ip[i] " "); target=" -j RETURN" }
      else target=" -j DROP"
      prefix=prefix " -p tcp -m conntrack"
      if ($0 != prefix a target && $0 != prefix b target) bad=1
    }
    END { exit (bad || i < n+1) ? 1 : 0 }
  ' || { echo "node API ACL read-back does not match the required rules" >&2; return 1; }
}

apply_rules() {
    [ -z "$TMP" ] || rm -f "$TMP"
    TMP=$(mktemp) || return 1
    {
      echo "*filter"
      owned || return 1
      pos=1
      for ip in $ALLOW_SRC; do
        echo "-I DOCKER-USER $pos -s $ip -p tcp -m conntrack --ctorigdstport $NODE_PORT --ctdir ORIGINAL -j RETURN"
        pos=$((pos + 1))
      done
      echo "-I DOCKER-USER $pos -p tcp -m conntrack --ctorigdstport $NODE_PORT --ctdir ORIGINAL -j DROP"
      echo "COMMIT"
    } >"$TMP" || return 1
    commit || return 1
    verify || return 2
}
update() {
    # A candidate exists only in this process until the rules have been applied and read back.
    old_src=${3:-}
    if [ -e "$CONF" ]; then
        load_config
        [ "$NODE_PORT" = "$1" ] || fail "node API ACL port does not match the expected port"
        old_src=$ALLOW_SRC
    fi
    NODE_PORT=$1 ALLOW_SRC=$2
    valid_values || fail "invalid candidate node API ACL configuration"
    if [ -n "$old_src" ] && [ "$(panel_set "$old_src")" = "$(panel_set "$ALLOW_SRC")" ]; then
        ALLOW_SRC=$old_src
    fi
    ALLOW_SRC=$(printf '%s\n' "$ALLOW_SRC" | awk '{for (i=1; i<=NF; i++) if (!seen[$i]++) {printf "%s%s", sep, $i; sep=" "}}')
    verify_forward || return 1
    STAGED=$(mktemp "$CONF.XXXXXX") || return 1
    printf 'ALLOW_SRC="%s"\nNODE_PORT=%s\n' "$ALLOW_SRC" "$NODE_PORT" >"$STAGED" &&
        chmod 644 "$STAGED" || return 1
    if cmp -s "$CONF" "$STAGED" && verify 2>/dev/null; then return 0; fi
    apply_rules
    result=$?
    if [ "$result" = 0 ] && mv -fT "$STAGED" "$CONF"; then return 0; fi
    if [ "$result" != 1 ] && [ -n "$old_src" ]; then
        ALLOW_SRC=$old_src
        valid_values && apply_rules || echo "could not verify restoration of the previous node API ACL" >&2
    fi
    return 1
}

if [ "${1:-}" = update ]; then
    update "${2:-}" "${3:-}" "${4:-}"
    exit $?
fi
load_config
if [ "$#" -ge 2 ] && [ "$2" != "$NODE_PORT" ]; then
    fail "node API ACL port does not match the expected port"
fi
if [ "$#" -ge 3 ] && [ "$(panel_set "$3")" != "$(panel_set "$ALLOW_SRC")" ]; then
    fail "node API ACL sources do not match the confirmed panel addresses"
fi
case "${1:-apply}" in
  apply) apply_rules || exit 1 ;;
  reconcile)
    saved_port=$(sed -n "s/^NODE_PORT='\\(.*\\)'$/\\1/p" "$SAVED") ||
        fail "cannot read the saved node API port"
    [ "$saved_port" = "$NODE_PORT" ] || fail "node API ACL port does not match the saved port"
    verify 2>/dev/null || apply_rules || exit 1
    ;;
  status) iptables -S DOCKER-USER ;;
  config) : ;;
  verify) verify ;;
  *) echo "usage: $0 apply|status|config|verify|reconcile"; exit 2 ;;
esac
EOF
}

# Docker publishes the node port with DNAT, around UFW. The rules at the top of DOCKER-USER: the allowed sources RETURN
# (they leave DOCKER-USER, Docker's own rules go on), everything else is dropped. Both --ctorigdstport (the port before DNAT)
# and --ctdir ORIGINAL are needed, or reply packets are dropped too. A unit applies them after docker.service. When the
# panel's address changes, run this step again with the new PANEL_ALLOW_IP.
#
# The rules are replaced without a moment in which the port is open: one iptables-restore transaction (all or nothing)
# deletes the old rules for the port and inserts the new ones. A run that fails or is interrupted leaves the previous rules in
# force. Rules for another port (NODE_PORT changed) are left alone: the container may still publish that port.
step_apiacl() {
    title "Node API port open to the panel only (DOCKER-USER and UFW)"
    command -v docker >/dev/null 2>&1 || die "Docker is not installed: run the docker step first"
    ask_node_port; ask_panel_ip
    node_port_guard
    node_lifecycle backend || die "The Docker firewall backend is not supported"
    _ssh_ports=$(ssh_ports) || die "Could not read open SSH sessions; the node API rules were not changed"
    no_ssh_port_overlap "$_ssh_ports"
    api_acl_helper_script | write_file "$R$API_ACL_BIN" 755 || die "Could not install the node API ACL helper"

    undo_acl_rules "$NODE_PORT" "$PANEL_ALLOW_IP"
    undo_acl_conf "$NODE_PORT" "$PANEL_ALLOW_IP"
    "$R$API_ACL_BIN" update "$NODE_PORT" "$PANEL_ALLOW_IP" "$(confirmed_panel)" ||
        die "Could not apply and verify the candidate node API ACL; saved panel addresses and UFW were not changed"
    undo_wrote "$R$API_ACL_CONF" "$(undo_sig "$R$API_ACL_CONF")"
    PANEL_ALLOW_IP=$(confirmed_panel)
    save_conf apiacl || die "ACL verified, but its installer configuration mirror could not be written; retry apiacl"

    api_acl_service_unit | write_file "$R$API_ACL_UNIT" 644 || die "Could not install the node API ACL unit"
    q systemctl daemon-reload && q systemctl enable sw-node-api-acl.service || die "Could not register the node API firewall service"
    docker_service_active || die "docker.service is not active; the ACL service was not started"
    systemctl start sw-node-api-acl.service || die "sw-node-api-acl.service did not start"
    # What the kernel now does with a connection to the port, not merely that some rule names it.
    _acl=$(api_acl_check "$NODE_PORT" "$PANEL_ALLOW_IP")
    case $_acl in
        ok*) ok "Node API port $NODE_PORT: ${_acl#ok }" ;;
        warn*) warn "Node API port $NODE_PORT: ${_acl#warn }" ;;
        *) die "The node API port $NODE_PORT is not restricted as expected: ${_acl#fail } (journal: $LOG_FILE)" ;;
    esac

    if command -v ufw >/dev/null 2>&1 && ufw status | grep -q '^Status: active'; then
        sync_ufw_panel_rules
        ufw status | grep "$NODE_PORT" | dimcat
    fi
    warn "If the external address of the panel changes it loses the node (users keep working): run this step again with the new PANEL_ALLOW_IP"
}

# undo_acl_rules PORT SOURCES: the rules the ACL helper is about to put at the top of DOCKER-USER, recorded as the installer's (in
# the form iptables -S lists them). Before the first of them: a rule for the port that is there already is not the installer's,
# and the helper would replace it, so the step stops instead.
undo_acl_rules() {
    [ "$UNDO_MODE" = record ] || return 0
    # The port, for uninstall: whether something that stays publishes it decides whether the ACL may go.
    undo_has port "$1" || undo_put port "$1"
    if [ "$(undo_count rule)" = 0 ]; then
        _uar=$(iptables -w 10 -S DOCKER-USER 2>/dev/null) || _uar=
        if printf '%s\n' "$_uar" | grep -qF -- "--ctorigdstport $1 "; then
            die "DOCKER-USER already has rules for port $1 that this installation did not add, and the ACL helper would replace them: nothing was changed. Remove them, or choose another NODE_PORT"
        fi
    fi
    for _uai in $2 ''; do
        if [ -n "$_uai" ]; then
            _uaw=$(undo_join "-A DOCKER-USER -s $_uai -p tcp -m conntrack --ctorigdstport $1 --ctdir ORIGINAL -j RETURN")
        else
            _uaw=$(undo_join "-A DOCKER-USER -p tcp -m conntrack --ctorigdstport $1 --ctdir ORIGINAL -j DROP")
        fi
        undo_lines rule | grep -qxF -- "$_uaw" || undo_put rule "$_uaw"
    done
}

# undo_acl_conf PORT SOURCES: the configuration the ACL helper writes (its update, with the sources in their order, each once)
# is recorded as the installer's before the helper writes it. When the sources are the saved ones in another order, the helper
# keeps the file: its content is recorded after it has run.
undo_acl_conf() {
    [ "$UNDO_MODE" = record ] || return 0
    undo_file "$R$API_ACL_CONF"
    _uac=$(printf '%s\n' "$2" | awk '{for (i=1; i<=NF; i++) if (!seen[$i]++) {printf "%s%s", sep, $i; sep=" "}}')
    undo_wrote "$R$API_ACL_CONF" "$(printf 'ALLOW_SRC="%s"\nNODE_PORT=%s\n' "$_uac" "$1" | cksum | tr ' ' _)"
}

api_acl_service_unit() {
    cat <<'EOF'
[Unit]
Description=Restrict the Remnawave node API port to the panel (DOCKER-USER)
After=docker.service
Requires=docker.service
PartOf=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/sw-node-api-acl.sh reconcile

[Install]
WantedBy=docker.service
EOF
}

# api_acl_check PORT "ALLOWED": what the rules of DOCKER-USER, and of the chains it jumps to, do with an original-direction
# node API port from an address that is not allowed. One line: "ok DETAIL" when such a connection is certainly dropped and only
# allowed addresses get through before the drop; "warn DETAIL" when that holds but an allowed address has no rule that lets it
# through; "fail DETAIL" otherwise. With ALLOWED empty (not known), the addresses that get through are named, not judged.
# Rules are read conservatively: a condition the check does not understand may match (so an ACCEPT or RETURN with it may let
# the connection through) and may not match (so a DROP with it proves nothing). A connection that leaves DOCKER-USER is
# forwarded by Docker's own rules.
api_acl_check() {
    _aa_forward=$(iptables -S FORWARD 2>/dev/null) || { echo "fail cannot read the FORWARD chain"; return 0; }
    [ "$(printf '%s\n' "$_aa_forward" | awk '$1 == "-A" {print; exit}')" = '-A FORWARD -j DOCKER-USER' ] ||
        { echo "fail FORWARD does not begin with an unconditional jump to DOCKER-USER"; return 0; }
    _aa_all=$(iptables -S DOCKER-USER 2>/dev/null) || { echo "fail there is no DOCKER-USER chain (iptables -S fails)"; return 0; }
    _aa_seen=" DOCKER-USER "; _aa_new=$_aa_all; _aa_depth=0
    while [ -n "$_aa_new" ] && [ "$_aa_depth" -lt 8 ]; do
        _aa_depth=$((_aa_depth + 1)); _aa_next=
        for _aa_t in $(printf '%s\n' "$_aa_new" | awk '$1 == "-A" { for (i = 3; i < NF; i++) if ($i == "-j" || $i == "-g") print $(i + 1) }' | sort -u); do
            case $_aa_t in ACCEPT|DROP|RETURN|REJECT|LOG|NFLOG|MARK|CONNMARK) continue ;; esac
            case $_aa_seen in *" $_aa_t "*) continue ;; esac
            _aa_seen="$_aa_seen$_aa_t "
            _aa_r=$(iptables -S "$_aa_t" 2>/dev/null) || continue
            _aa_all="$_aa_all$NL$_aa_r"; _aa_next="$_aa_next$NL$_aa_r"
        done
        _aa_new=$_aa_next
    done
    printf '%s\n' "$_aa_all" | awk -v port="$1" -v allowed=" $2 " "$API_ACL_AWK"
}
API_ACL_AWK='
function portin(spec, p,   a) {
    if (index(spec, ":")) { split(spec, a, ":"); return (p + 0 >= a[1] + 0 && p + 0 <= a[2] + 0) }
    return (spec + 0 == p + 0)
}
# rmatch(i): 0 the rule cannot match a new connection to the port; 2 it matches every one; 3 only those from the address SRC;
# 1 it may or may not (a condition this check does not read). TGT is its target.
function rmatch(i,   n, t, k, tok, unk, q, neg) {
    n = split(rl[i], t, " "); SRC = ""; TGT = ""; GOTO = 0; unk = 0; q = 0; neg = 0
    # A comment (quoted text, escapes) is not parsed: the target is the last -j or -g (a target comes last), and the rule
    # may match (so an ACCEPT or RETURN with a comment is never certified, and a DROP with one proves nothing).
    if (index(rl[i], " --comment ")) {
        for (k = n - 1; k >= 3; k--) if (t[k] == "-j" || t[k] == "-g") { TGT = t[k + 1]; GOTO = (t[k] == "-g"); break }
        return 1
    }
    for (k = 3; k <= n; k++) {
        tok = t[k]
        if (q) { if (tok ~ /"$/) q = 0; continue }
        if (tok == "-j" || tok == "-g") { TGT = t[k + 1]; GOTO = (tok == "-g"); break }
        if (tok == "!") { neg = 1; continue }
        if (tok == "-m") { k++; continue }
        # A negated condition (! -p udp, ! --ctstate NEW ...) is not read: the rule may match.
        if (neg) { unk = 1; neg = 0; if (k < n && t[k + 1] !~ /^-/) k++; continue }
        if (tok == "-p") { k++; if (t[k] != "tcp" && t[k] != "6" && t[k] != "all" && t[k] != "0") return 0; continue }
        if (tok == "-s") { k++; if (t[k] != "0.0.0.0/0") SRC = t[k]; continue }
        if (tok == "--ctorigdstport") { k++; if (!portin(t[k], port)) return 0; continue }
        if (tok == "--ctdir") { k++; if (t[k] != "ORIGINAL") return 0; continue }
        # A translated destination port is not the original port, and the policy must also cover established flows.
        if (tok == "--comment") { k++; if (t[k] ~ /^"/ && t[k] !~ /^".*"$/) q = 1; continue }
        unk = 1
        if (k < n && t[k + 1] !~ /^-/ && t[k + 1] != "!") k++
    }
    if (unk) return 1
    if (SRC != "") return 3
    return 2
}
function pass(s) { sub(/\/32$/, "", s); if (index(passes " ", " " s " ") == 0) passes = passes " " s }
# walk(c, sure, d): "drop" (certainly dropped), "open" (may get through; WHY says how) or "back" (leaves the chain c to the
# one that jumped to it). sure: every connection reaches c (a DROP here then proves something).
function walk(c, sure, d,   i, x, m, tg, sr, r) {
    if (d > 8) { WHY = "the chains jump too deep to be read"; return "open" }
    for (i = 1; i <= cnt[c]; i++) {
        x = id[c, i]; m = rmatch(x); tg = TGT; sr = SRC
        if (m == 0) continue
        # A goto returns past the rules that follow it: not followed, never certified.
        if (GOTO) { WHY = "a goto (-g) is not followed by this check: " rl[x]; return "open" }
        # A target this check does not know may end the chain in a way it cannot tell: not certified.
        if (tg != "" && !(tg in has) && tg !~ /^(ACCEPT|RETURN|DROP|REJECT|LOG|NFLOG|MARK|CONNMARK|TRACE|NOTRACK|CT|CLASSIFY|TCPMSS|DSCP|TOS|AUDIT)$/) {
            WHY = "a rule with a target this check does not read: " rl[x]; return "open"
        }
        if (tg == "ACCEPT" || (tg == "RETURN" && c == "DOCKER-USER")) {
            if (m == 3) { pass(sr); continue }
            WHY = "let through by: " rl[x]; return "open"
        }
        if (tg == "RETURN") {
            # Some sources go back to the chain that jumped here; this check does not follow them there: it does not certify.
            if (m == 3) { WHY = "a rule sends some sources back to the chain that jumped to " c ", which this check does not follow: " rl[x]; return "open" }
            if (m == 2) return "back"
            WHY = "a rule that may send it back cannot be read: " rl[x]; return "open"
        }
        if (tg == "DROP" || tg == "REJECT") { if (m == 2 && sure) { DROPPED = rl[x]; return "drop" } continue }
        if (tg in has) {
            r = walk(tg, sure && m == 2, d + 1)
            if (m == 3) { if (r == "open") pass(sr); continue }
            if (r == "open") return r
            if (r == "drop" && m == 2) return r
        }
    }
    if (c == "DOCKER-USER") { WHY = "no rule of DOCKER-USER drops it (it leaves the chain and Docker forwards it)"; return "open" }
    return "back"
}
$1 == "-N" { has[$2] = 1 }
$1 == "-A" { has[$2] = 1; cnt[$2]++; id[$2, cnt[$2]] = NR; rl[NR] = $0 }
END {
    if (!("DOCKER-USER" in has)) { print "fail there is no DOCKER-USER chain"; exit }
    passes = ""
    if (walk("DOCKER-USER", 1, 0) != "drop") { print "fail open to everybody: " WHY; exit }
    known = (allowed !~ /^ *$/)
    bad = ""; n = split(passes, ps, " ")
    for (i = 1; i <= n; i++) if (known && index(allowed, " " ps[i] " ") == 0) bad = bad " " ps[i]
    if (bad != "") { print "fail also open to" bad " (not in PANEL_ALLOW_IP)"; exit }
    who = (passes == "") ? "nobody" : substr(passes, 2)
    miss = ""
    if (known) { n = split(allowed, al, " "); for (i = 1; i <= n; i++) if (index(passes " ", " " al[i] " ") == 0) miss = miss " " al[i] }
    if (miss != "") { print "warn only " who " get through, everything else is dropped; nothing lets" miss " through (the panel cannot reach the node)"; exit }
    print "ok only " who " get through, everything else is dropped"
}'

# Repair sources managed by this installer before any installer-driven APT call can use a legacy keyring or HTTP URL.
secure_apt_repos() {
    if [ -f "$R/etc/apt/sources.list.d/docker.list" ]; then vendor_apt_repo docker || return 1; fi
    if [ -f "$R/etc/apt/sources.list.d/nginx.list" ]; then vendor_apt_repo nginx || return 1; fi
}

# Print the codename, or explain why the repository cannot be configured. Run before announcing repository setup.
vendor_apt_release() {
    case "${ID:-}" in
        debian) _release=${VERSION_CODENAME:-} ;;
        ubuntu) _release=${UBUNTU_CODENAME:-${VERSION_CODENAME:-}} ;;
        *)
            case "$1" in
                docker) echo "Docker's apt repository is set up for Debian and Ubuntu only (this is ${ID:-unknown})" >&2 ;;
                nginx) echo "The nginx.org repository is set up for Debian and Ubuntu only (this is ${ID:-unknown})" >&2 ;;
            esac
            return 1 ;;
    esac
    [ -n "$_release" ] || { echo "Cannot tell the release name from /etc/os-release" >&2; return 1; }
    printf '%s\n' "$_release"
}

vendor_apt_repo() {
    # A source with a user and password in its address (a private mirror) is neither replaced nor copied (for uninstall or as a
    # backup): the installer would keep a credential it must not hold. Checked before anything changes.
    if grep -Eq '://[^/[:space:]]*@' "$R/etc/apt/sources.list.d/$1.list" 2>/dev/null; then
        echo "/etc/apt/sources.list.d/$1.list holds an address with credentials (a private mirror): the installer does not replace or copy it. Nothing was changed: remove it or point it to the vendor's repository yourself" >&2
        return 1
    fi
    # A credential can also be a part of the path (a token): only a source of the vendor's public repository (the form of its
    # instructions, the one of an earlier run of the installer) is replaced, and copied for uninstall.
    if [ -e "$R/etc/apt/sources.list.d/$1.list" ] || [ -L "$R/etc/apt/sources.list.d/$1.list" ]; then
        case "$1" in
            docker) _ak_re='https?://download\.docker\.com/linux/(ubuntu|debian)/? [a-z]+ stable' ;;
            nginx) _ak_re='https?://nginx\.org/packages/(mainline/)?(ubuntu|debian)/? [a-z]+ nginx' ;;
            *) return 1 ;;
        esac
        if [ ! -f "$R/etc/apt/sources.list.d/$1.list" ] ||
            grep -Ev '^[[:space:]]*(#.*)?$' "$R/etc/apt/sources.list.d/$1.list" 2>/dev/null |
                grep -Evxq "deb(-src)? (\[[A-Za-z0-9=/._, -]*\] )?${_ak_re}[[:space:]]*"; then
            echo "/etc/apt/sources.list.d/$1.list is not a source of the vendor's public repository (a private mirror, whose address may hold a credential): the installer does not replace or copy it. Nothing was changed: remove it or point it to the vendor's repository yourself" >&2
            return 1
        fi
    fi
    _cn=${2:-}
    [ -n "$_cn" ] || _cn=$(vendor_apt_release "$1") || return 1
    case "$1" in
        docker)
            _ak_path=/etc/apt/keyrings/docker.asc
            _ak_url="https://download.docker.com/linux/$ID/gpg"
            _ak_pins=$DOCKER_KEY_FPRS; _ak_format=armored
            _ak_arch=$(dpkg --print-architecture) || return 1
            _ak_list="deb [arch=$_ak_arch signed-by=$_ak_path] https://download.docker.com/linux/$ID $_cn stable" ;;
        nginx)
            _ak_path=/usr/share/keyrings/nginx-archive-keyring.gpg
            _ak_url=https://nginx.org/keys/nginx_signing.key
            _ak_pins=$NGINX_KEY_FPRS; _ak_format=binary
            _ak_list="deb [signed-by=$_ak_path] https://nginx.org/packages/$ID $_cn nginx" ;;
        *) return 1 ;;
    esac
    if ! gpg_only_fprs "$R$_ak_path" "$_ak_pins"; then
        if ! fetch_key "$_ak_url" "$R$_ak_path" "$_ak_pins" "$_ak_format"; then
            case "$1" in docker) echo "Could not get Docker's signing key with the expected fingerprint" >&2 ;;
                nginx) echo "Could not get the nginx.org signing key with an expected fingerprint" >&2 ;;
            esac
            return 1
        fi
    fi
    _ak_file="$R/etc/apt/sources.list.d/$1.list"
    if [ "$(cat "$_ak_file" 2>/dev/null)" != "$_ak_list" ]; then
        printf '%s\n' "$_ak_list" | write_file "$_ak_file" || return 1
    fi
}

docker_apt_repo() {
    _docker_release=$(vendor_apt_release docker 2>&1) || die "$_docker_release"
    run_cmd "Preparing the Docker repository and pinned keyring" vendor_apt_repo docker "$_docker_release" ||
        die "Could not prepare Docker's apt repository with the expected signing key (journal: $LOG_FILE)"
}

step_docker() {
    title "Docker"
    DOCKER_RESUME=1
    # An interrupted installation or upgrade of Docker itself leaves it stopped, which the checks below refuse: it is finished
    # first, once the node is safe for it (apt_ready). Without Docker the installation below repairs first anyway.
    if command -v docker >/dev/null 2>&1 && ! docker_service_active; then undo_step docker; apt_ready; fi
    # Do not bring up a stopped daemon with an existing uninspected node on disk.
    node_port_guard
    if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
        ok "Docker is already installed: $(docker --version)"
        undo_step docker
        systemctl enable docker.service || die "Could not enable Docker for boot"
    elif command -v docker >/dev/null 2>&1; then
        die "Docker is installed without the compose plugin: install docker-compose-plugin (or remove the old Docker package) and run the step again"
    else
        docker_apt_repo
        undo_step docker
        apt_install docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
        # This installation installed Docker (not only took it on): only then may its uninstall hold it for a later one.
        undo_has dockerpkg docker || undo_put dockerpkg docker
        systemctl enable --now docker || die "docker did not start"
    fi
    kv "Docker" "$(docker --version)"
    kv "Docker Compose" "$(docker compose version)"
}

# self_signed DIR KEY KEY_MODE CERT DAYS SUBJECT [OWNER [openssl options]]: a new self-signed key and certificate, made in the
# installer state with their final modes and owner and renamed into place, the certificate last (a run killed in between
# leaves no certificate, so the next run makes the pair again instead of trusting half of one). Nothing is written, changed or
# followed by its name inside DIR: the certificate directory belongs to the user who delivers the certificates, who could put
# a link there. A DIR on another file system than the installer state has the pair staged on its own file system, in a private
# directory of root outside DIR when it has an OWNER (stage_for).
self_signed() (
    _ss_dir=$1; _ss_key=$2; _ss_kmode=$3; _ss_crt=$4; _ss_days=$5; _ss_subj=$6; _ss_owner=${7:-}
    shift 6; [ $# -eq 0 ] || shift
    _ss_k=; _ss_c=
    trap 'rm -f "$_ss_k" "$_ss_c"; [ -z "$_ss_k$_ss_c" ] || stage_done "${_ss_k:-$_ss_c}"' EXIT
    trap 'exit 1' HUP INT TERM
    state_ready
    [ ! -L "$_ss_dir" ] || exit 1
    mkdir -p "$_ss_dir" || exit 1
    _ss_strict=; [ -z "$_ss_owner" ] || _ss_strict=strict
    if [ -z "$_ss_owner" ]; then
        # Copies that a killed run of an older version left next to the files (one holds a private key).
        for _ss_left in "$_ss_dir/.$_ss_key.sw-new."* "$_ss_dir/.$_ss_crt.sw-new."*; do
            if [ -e "$_ss_left" ] || [ -L "$_ss_left" ]; then rm -f "$_ss_left" || exit 1; fi
        done
    fi
    _ss_k=$(stage_for "$_ss_dir/$_ss_key" $_ss_strict) || exit 1
    _ss_c=$(stage_for "$_ss_dir/$_ss_crt" $_ss_strict) || exit 1
    openssl req -x509 -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -days "$_ss_days" -subj "$_ss_subj" "$@" \
        -keyout "$_ss_k" -out "$_ss_c" >/dev/null 2>&1 || exit 1
    [ -s "$_ss_k" ] && [ -s "$_ss_c" ] || exit 1
    chmod "$_ss_kmode" "$_ss_k" && chmod 644 "$_ss_c" || exit 1
    [ -z "$_ss_owner" ] || chown "$_ss_owner" "$_ss_k" "$_ss_c" || exit 1
    # The pair is the installer's: uninstall removes it while it is unchanged (a delivered certificate is not the installer's).
    _ss_as=; [ -z "$_ss_owner" ] || [ "${_ss_owner%%:*}" = root ] || _ss_as=${_ss_owner%%:*}
    undo_write "$_ss_dir/$_ss_key" "$_ss_k" $_ss_as && undo_write "$_ss_dir/$_ss_crt" "$_ss_c" $_ss_as || exit 1
    # Unlinking a name follows no link.
    rm -f "$_ss_dir/$_ss_crt" && mv -fT "$_ss_k" "$_ss_dir/$_ss_key" || exit 1
    _ss_k=
    mv -fT "$_ss_c" "$_ss_dir/$_ss_crt" || exit 1
    stage_done "$_ss_c"; _ss_c=
)

# A temporary self-signed certificate keeps nginx able to start until the real one is delivered to CERT_DIR.
ensure_cert() {
    if [ -s "$R$CERT_DIR/$CERT_FILE" ] && [ -s "$R$CERT_DIR/$KEY_FILE" ]; then return 0; fi
    undo_pair_guard "$R$CERT_DIR" "$CERT_FILE" "$KEY_FILE"
    # A directory that is not there yet is the installation's (recorded before it is made): a later certsync step finds it so.
    undo_mkdirs "$R$CERT_DIR"
    ask_domain
    warn "There is no certificate in $CERT_DIR yet: creating a temporary self-signed one (it is replaced when the real one is delivered)"
    _ec_owner=; if id "$CERT_USER" >/dev/null 2>&1; then _ec_owner="$CERT_USER:"; fi
    # Only the root process of nginx (the master) reads the key; the sender keeps the same mode (rsync --chmod=D755,F640). The
    # pair is never staged in the directory while it belongs to the sender (self_signed). A directory of the sender that is a
    # file system of its own (a separate volume) has no place of root's on it: the sender makes the pair there itself.
    _ec_dev=$(stat -c %d "$R$CERT_DIR" 2>/dev/null)
    if [ -n "$_ec_owner" ] && [ "$(stat -c %u "$R$CERT_DIR" 2>/dev/null)" != "$RUN_UID" ] &&
       [ "$(stat -c %d "$STAGE_DIR" 2>/dev/null)" != "$_ec_dev" ] && [ "$(stat -c %d "$(dirname "$R$CERT_DIR")" 2>/dev/null)" != "$_ec_dev" ]; then
        undo_file "$R$CERT_DIR/$KEY_FILE" "$CERT_USER"; undo_file "$R$CERT_DIR/$CERT_FILE" "$CERT_USER"
        self_signed_as_receiver "$R$CERT_DIR" "$KEY_FILE" "$CERT_FILE" 30 "/CN=$NODE_DOMAIN" ||
            die "Could not create the temporary certificate in $CERT_DIR (as $CERT_USER)"
        # The receiver made the pair, so its content is known only now: a run killed just before this line leaves a pair
        # that uninstall does not take for the installer's (it stays, and uninstall says so).
        undo_wrote "$R$CERT_DIR/$KEY_FILE" "$(undo_sig "$R$CERT_DIR/$KEY_FILE" "$CERT_USER")"
        undo_wrote "$R$CERT_DIR/$CERT_FILE" "$(undo_sig "$R$CERT_DIR/$CERT_FILE" "$CERT_USER")"
        return 0
    fi
    self_signed "$R$CERT_DIR" "$KEY_FILE" 640 "$CERT_FILE" 30 "/CN=$NODE_DOMAIN" "${_ec_owner:-root:}" ||
        die "Could not create the temporary certificate in $CERT_DIR"
}
# undo_pair_guard DIR CERT KEY: before a temporary pair is made in DIR because one of the two files is missing or empty: the
# other one, when it is there and is not the installer's, belongs to somebody (a delivery that is under way, a pair of another
# service), and the installer stops instead of replacing it.
undo_pair_guard() {
    [ "$UNDO_MODE" = record ] || return 0
    for _upg in "$1/$2" "$1/$3"; do
        if { [ -e "$_upg" ] || [ -L "$_upg" ]; } && ! undo_ours "$_upg"; then
            die "${_upg#"$R"} is there but its pair is missing or empty, and it is not this installation's: the installer does not replace it with a temporary pair. Nothing more was changed: complete the pair or remove it"
        fi
    done
}
# self_signed_as_receiver DIR KEY CERT DAYS SUBJECT: the pair of self_signed (key mode 640, certificate 644, the certificate
# renamed in last), made in DIR by the receiver itself (runuser): a link it put there leads nowhere it could not write anyway.
self_signed_as_receiver() {
    # shellcheck disable=SC2016
    runuser -u "$CERT_USER" -- sh -c 'umask 077; cd "$1" || exit 1; k=$(mktemp .sw-key.XXXXXX) || exit 1; c=$(mktemp .sw-crt.XXXXXX) || { rm -f "$k"; exit 1; }; if openssl req -x509 -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -days "$4" -subj "$5" -keyout "$k" -out "$c" >/dev/null 2>&1 && [ -s "$k" ] && [ -s "$c" ] && chmod 640 "$k" && chmod 644 "$c" && rm -f "$3" && mv -f "$k" "$2" && mv -f "$c" "$3"; then exit 0; fi; rm -f "$k" "$c"; exit 1' sh "$1" "$2" "$3" "$4" "$5"
}
# certsync_keys HOME < line: the authorized_keys of the receiver get the line. Its home is its own, and it could put a link
# there: .ssh and the file are made and changed by the receiver itself (runuser), so a link leads nowhere it could not write
# anyway; root does nothing there by name. An unchanged file is not written again.
certsync_keys() {
    _ckt=$(mktemp) || die "mktemp failed"
    cat >"$_ckt" || { rm -f "$_ckt"; die "Could not stage the authorized_keys of $CERT_USER"; }
    if [ "$UNDO_MODE" = record ]; then
        [ -e "$1/.ssh" ] || [ -L "$1/.ssh" ] || { undo_has dir "${1#"$R"}/.ssh" || undo_put dir "${1#"$R"}/.ssh"; }
        undo_file "$1/.ssh/authorized_keys" "$CERT_USER" && undo_wrote "$1/.ssh/authorized_keys" "$(undo_sig "$_ckt")"
    fi
    # shellcheck disable=SC2016
    _ck=$(runuser -u "$CERT_USER" -- sh -c 'umask 077; cd "$1" || exit 1; t=$(mktemp .sw-keys.XXXXXX) || exit 1; if ! cat >"$t" || ! { [ -d .ssh ] || mkdir .ssh; } || ! chmod 700 .ssh; then rm -f "$t"; exit 1; fi; if [ -f .ssh/authorized_keys ] && cmp -s "$t" .ssh/authorized_keys; then rm -f "$t"; chmod 600 .ssh/authorized_keys && echo unchanged; else mv -f "$t" .ssh/authorized_keys && echo written; fi' sh "$1" <"$_ckt") ||
        { rm -f "$_ckt"; die "Could not write the authorized_keys of $CERT_USER"; }
    rm -f "$_ckt"
    case $_ck in
        unchanged) note "unchanged: ${1#"$R"}/.ssh/authorized_keys" ;;
        written) ok "written: ${1#"$R"}/.ssh/authorized_keys" ;;
        *) die "Could not write the authorized_keys of $CERT_USER" ;;
    esac
}
# The receiving end of certificate delivery: a user who can only write into CERT_DIR, through rrsync, with a restricted key.
# certs_all_ours: every file in CERT_DIR is one this installation wrote and nobody changed since (its temporary pair).
certs_all_ours() {
    for _cao in "$R$CERT_DIR"/* "$R$CERT_DIR"/.[!.]*; do
        [ -e "$_cao" ] || [ -L "$_cao" ] || continue
        [ -f "$_cao" ] && [ ! -L "$_cao" ] && undo_has after "${_cao#"$R"}" || return 1
        undo_fate "${_cao#"$R"}"; [ "$UF" = back ] || return 1
    done
}
step_certsync() {
    title "Certificate receiver (restricted rsync key)"
    ask_domain; ask_certsync_pubkey; save_conf
    # Its parent belongs to root, so the directory itself cannot be swapped; a link there is refused.
    [ ! -L "$R$CERT_DIR" ] || die "$CERT_DIR is a symbolic link: refused"
    # A directory that was there with files in it, before this installation first set it up, is somebody's: it is not given to
    # the receiver (whose next delivery could replace them); this is refused before any change (the rsync package, the account).
    # A rerun finds the directory recorded and goes on; an installation of an earlier version keeps no record and is not refused.
    if [ "$UNDO_MODE" = record ] && [ -d "$R$CERT_DIR" ] && ! undo_has dir "$CERT_DIR" && ! undo_has dirmeta "$CERT_DIR" &&
        ! certs_all_ours; then
        die "$CERT_DIR was there before this installation and holds files: the installer does not give it to $CERT_USER (a delivery could replace them). Nothing more was changed: move them away, or deliver into it yourself"
    fi
    command -v rsync >/dev/null 2>&1 || apt_install rsync
    command -v rrsync >/dev/null 2>&1 || die "rrsync not found (expected /usr/bin/rrsync from the rsync package)"

    if id "$CERT_USER" >/dev/null 2>&1; then
        # A receiver this installation did not create is somebody's: its keys are not replaced.
        [ "$UNDO_MODE" != record ] || undo_has user "$CERT_USER" ||
            die "The account $CERT_USER was there before this installation: the installer does not take it over (its keys would be replaced). Nothing more was changed"
        undo_user_created "$CERT_USER"
    else
        undo_has user "$CERT_USER" || undo_put user "$CERT_USER"
        undo_mkdirs "$R/home/$CERT_USER"
        useradd -r -m -c "$(undo_account_mark)" -s /bin/bash "$CERT_USER" || die "useradd $CERT_USER failed"
        undo_user_created "$CERT_USER"
    fi
    _home=$(getent passwd "$CERT_USER" | cut -d: -f6)
    [ -n "$_home" ] || die "Cannot find the home directory of $CERT_USER"
    make_dir 755 "$CERT_USER:" "$R$CERT_DIR"
    command -v runuser >/dev/null 2>&1 || die "runuser not found (expected /usr/sbin/runuser from util-linux)"
    printf 'command="rrsync %s/",restrict %s\n' "$CERT_DIR" "$CERTSYNC_PUBKEY" | certsync_keys "$_home"

    # What the sender delivers keeps the mode it was sent with: nothing in CERT_DIR is changed by its name.
    ensure_cert
    log "Deliver the certificate of $NODE_DOMAIN (files $CERT_FILE and $KEY_FILE) to $CERT_DIR over SSH as $CERT_USER with the private key of the public key you gave"
    warn "The sender connects to this node by the name $NODE_DOMAIN: its A record must point to this server"
}

step_nginx() {
    title "nginx (nginx.org): SelfSNI site and default site"
    ask_domain; save_conf
    undo_service_pre nginx.service "$R/etc/nginx/conf.d/default.conf"

    _nginx_release=$(vendor_apt_release nginx 2>&1) || die "$_nginx_release"
    run_cmd "Preparing the nginx.org repository and pinned keyring" vendor_apt_repo nginx "$_nginx_release" ||
        die "Could not prepare the nginx.org repository with an expected signing key (journal: $LOG_FILE)"
    printf 'Package: *\nPin: origin nginx.org\nPin-Priority: 900\n\n' | write_file "$R/etc/apt/preferences.d/99nginx"
    undo_step nginx
    apt_install nginx
    undo_web_base nginx
    kv "nginx" "$(nginx -v 2>&1)"

    # What nginx reads: a change reloads it, an unchanged running nginx is left alone (the certificates only change together
    # with their key, the key is never read into the installer).
    _ngx_files="$R/etc/nginx/conf.d/default.conf $R/etc/nginx/conf.d/selfsni.conf $R/etc/nginx/conf.d/default-decoy.conf $R$CERT_DIR/$CERT_FILE $R/etc/nginx/ssl-default/default.crt"
    # shellcheck disable=SC2086
    _ngx_sig=$(files_sig $_ngx_files)
    config_begin nginx || die "Cannot write $PENDING_DIR"
    ensure_cert

    if [ ! -s "$R/etc/nginx/ssl-default/default.key" ] || [ ! -s "$R/etc/nginx/ssl-default/default.crt" ]; then
        undo_pair_guard "$R/etc/nginx/ssl-default" default.crt default.key
        undo_mkdirs "$R/etc/nginx/ssl-default"
        self_signed "$R/etc/nginx/ssl-default" default.key 600 default.crt 3650 "/CN=localhost" "" \
            -addext "subjectAltName=DNS:localhost" || die "Could not create the certificate of the default site"
    fi
    undo_foreign_guard nginx.service "$R/etc/nginx/conf.d/default.conf"
    with_config_backup nginx_write_config "$R/etc/nginx/conf.d/default.conf" \
        "$R/etc/nginx/conf.d/selfsni.conf" "$R/etc/nginx/conf.d/default-decoy.conf" ||
        die "nginx configuration was not applied"
    # shellcheck disable=SC2086
    nginx_enable_services "$(sig_changed "$_ngx_sig" $_ngx_files)"
}

nginx_write_config() {
    write_file "$R/etc/nginx/conf.d/default.conf" <<EOF
server {
    listen 80;
    server_name $NODE_DOMAIN;
    return 301 https://\$host\$request_uri;
}
EOF

    write_file "$R/etc/nginx/conf.d/selfsni.conf" <<EOF
# SelfSNI: the REALITY fallback over a unix socket. xver=1 means PROXY protocol.
server {
    listen unix:$NGINX_SOCK ssl proxy_protocol;
    http2 on;
    server_name $NODE_DOMAIN;

    ssl_certificate     $CERT_DIR/$CERT_FILE;
    ssl_certificate_key $CERT_DIR/$KEY_FILE;
    ssl_protocols       TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers on;
    ssl_session_cache    shared:SSL:1m;
    ssl_session_timeout  1d;
    ssl_session_tickets  off;

    real_ip_header      proxy_protocol;
    set_real_ip_from    unix:;

    root $SITE_ROOT;
    index index.html;
    location / {
        try_files \$uri \$uri/ =404;
    }
}
EOF

    # The default site: HTTPS without SNI or with a foreign SNI (HAProxy -> 127.0.0.1:$DECOY_PORT with PROXY protocol) and port 80
    # with a foreign Host. A connection that is simply dropped is a recognisable sign; a plain 404 is not. No server_name:
    # default_server takes everything. server_names_hash_bucket_size 64: on some virtual CPUs nginx picks a cache line of 32
    # and cannot build the hash with two servers.
    write_file "$R/etc/nginx/conf.d/default-decoy.conf" <<EOF
server_names_hash_bucket_size 64;

# HTTPS without SNI or with a foreign SNI (HAProxy -> 127.0.0.1:$DECOY_PORT, PROXY protocol v1)
server {
    listen 127.0.0.1:$DECOY_PORT ssl proxy_protocol default_server;
    http2 on;
    ssl_certificate     /etc/nginx/ssl-default/default.crt;
    ssl_certificate_key /etc/nginx/ssl-default/default.key;
    ssl_protocols       TLSv1.2 TLSv1.3;
    ssl_session_tickets off;
    real_ip_header      proxy_protocol;
    set_real_ip_from    127.0.0.1;
    server_tokens       off;
    return 404;
}

# Port 80 with a foreign Host (a request by IP): 404, the name of the node is not revealed
server {
    listen 80 default_server;
    server_tokens off;
    return 404;
}
EOF

    _o=$(nginx -t 2>&1) || { printf '%s\n' "$_o" | dimcat; die "nginx -t: configuration error"; }
    ok "nginx -t: the configuration is valid"
}

nginx_enable_services() {
    undo_mkdirs "$R$SITE_ROOT"
    mkdir -p "$R$SITE_ROOT"
    if [ ! -f "$R$SITE_ROOT/index.html" ]; then
        echo '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Welcome</title></head><body><h1>Welcome</h1></body></html>' \
            | write_file "$R$SITE_ROOT/index.html"
    fi

    # nginx does not notice a certificate that was replaced on disk: reload it when the files in CERT_DIR change.
    _ngx_units=$(files_sig "$R/etc/systemd/system/sw-certs-reload.service" "$R/etc/systemd/system/sw-certs-reload.path")
    config_begin sw-certs-reload.path || die "Cannot write $PENDING_DIR"
    write_file "$R/etc/systemd/system/sw-certs-reload.service" <<EOF
[Unit]
Description=Reload nginx after the certificate in $CERT_DIR changed

[Service]
Type=oneshot
ExecStartPre=/bin/sleep 5
ExecStart=/bin/sh -c 'nginx -t && systemctl reload nginx'
EOF
    write_file "$R/etc/systemd/system/sw-certs-reload.path" <<EOF
[Unit]
Description=Watch $CERT_DIR for a new certificate

[Path]
PathChanged=$CERT_DIR
Unit=sw-certs-reload.service

[Install]
WantedBy=multi-user.target
EOF
    if [ "$(sig_changed "$_ngx_units" "$R/etc/systemd/system/sw-certs-reload.service" "$R/etc/systemd/system/sw-certs-reload.path")" = 1 ] ||
       [ -s "$PENDING_DIR/sw-certs-reload.path" ]; then
        q systemctl daemon-reload
    fi
    q systemctl enable --now sw-certs-reload.path && rm -f "$PENDING_DIR/sw-certs-reload.path"

    q systemctl enable nginx
    # A changed configuration is reloaded: nginx keeps its connections (a restart would cut every client of the node).
    service_apply nginx "${1:-1}" reload || die "nginx did not take its configuration (start or reload failed)"
    # A reload is asynchronous: give the new master a moment to create the socket.
    for _ngx_try in 1 2 3; do [ ! -S "$R$NGINX_SOCK" ] || break; sleep 1; done
    if [ -S "$R$NGINX_SOCK" ]; then ok "SelfSNI socket exists: $NGINX_SOCK"; else warn "The socket $NGINX_SOCK did not appear"; fi
}

# undo_foreign_guard UNIT FILE: the service ran or started at boot before this installation, and FILE (what it serves) is not
# the installer's: it belongs to somebody, and the installer stops before it replaces it.
undo_foreign_guard() {
    [ "$UNDO_MODE" = record ] || return 0
    # shellcheck disable=SC2046
    set -- "$1" "$2" $(undo_unit_pre "$1")
    [ "${4:-}" = loaded ] && { [ "${5:-}" = enabled ] || [ "${6:-}" = active ]; } || return 0
    if [ -e "$2" ] && ! undo_ours "$2"; then
        die "${1%.service} was in use before this installation and ${2#"$R"} is not this installation's: the installer does not replace it. Nothing more was changed"
    fi
}

# undo_unit_pre UNIT: the record of UNIT before the installation changed it: the one its step took right before its first change
# (svc), else the one of the start of the record (a service installed in between by somebody else is theirs).
undo_unit_pre() {
    _uup=$(undo_first svc "$1"); [ -n "$_uup" ] || _uup=$(undo_first unit "$1")
    printf '%s\n' "$_uup"
}
# undo_service_pre UNIT FILE: before the first change of its step (its apt source, its package, its configuration), the state
# of UNIT now; then undo_foreign_guard for FILE, the live configuration, before anything is written.
undo_service_pre() {
    [ "$UNDO_MODE" = record ] || return 0
    if ! undo_has step "${1%.service}" && ! undo_has svc "$1"; then
        # shellcheck disable=SC2046
        undo_put svc "$1" $(undo_unit_now "$1")
    fi
    undo_foreign_guard "$1" "$2"
}
# undo_web_list NAME: the files and links in /etc/NAME, a line each: the path and its checksum (or L:target), sorted. Fails when
# they cannot be listed (that shows nothing about them).
undo_web_list() {
    [ -d "$R/etc/$1" ] || return 0
    _uwll=$(find "$R/etc/$1" \( -type f -o -type l \) -print) || return 1
    printf '%s\n' "$_uwll" | LC_ALL=C sort | while IFS= read -r _uwl; do
        [ -n "$_uwl" ] || continue
        if [ -L "$_uwl" ]; then printf '%s L:%s\n' "${_uwl#"$R"}" "$(readlink "$_uwl")"
        else printf '%s %s\n' "${_uwl#"$R"}" "$(cksum <"$_uwl" | tr ' ' _)"; fi
    done
}
# undo_web_base NAME: once, right after the installation brought the package of NAME (nginx or haproxy), or found it there, and
# before it writes its own files: what /etc/NAME holds then, so that uninstall tells configuration added later by somebody else
# apart. Also when the package was there before: a restore that would stop or disable it (it was stopped or not starting at
# boot before) must not stop what serves somebody else's configuration either (undo_web_serving).
undo_web_base() {
    [ "$UNDO_MODE" = record ] || return 0
    undo_has webbase "$1" && return 0
    _uwbf=$(umask 077; mktemp "$UNDO_DATA/w.XXXXXX") || die "Cannot record the files of $1 (a full disk?); nothing more was changed"
    undo_web_list "$1" >"$_uwbf" || { rm -f "$_uwbf"; die "Cannot record the files of $1; nothing more was changed"; }
    undo_put webbase "$1" "${_uwbf##*/}"
}
# undo_web_foreign NAME: what in /etc/NAME is not the installer's and was not there when it brought the package (the paths, each
# after a space; nothing when there is none), or "unknown: WHY" when that cannot be told apart.
undo_web_foreign() {
    _uwfb=$(undo_first webbase "$1" | awk '{ print $2 }')
    if [ -z "$_uwfb" ] || [ ! -f "$UNDO_DATA/$_uwfb" ]; then
        echo "unknown: what /etc/$1 held when the installation brought $1 is not recorded"; return 0
    fi
    for _uwfa in $(undo_lines after | awk -v d="/etc/$1/" 'index($1, d) == 1 { print $1 }' | LC_ALL=C sort -u); do
        undo_fate "$_uwfa"
        case $UF in keep|bad) echo "unknown: $_uwfa, which the installation wrote, was changed by something else"; return 0 ;; esac
    done
    _uwfl=$(undo_web_list "$1") || { echo "unknown: the files in /etc/$1 cannot be listed"; return 0; }
    printf '%s\n' "$_uwfl" | grep . | grep -vxF -f "$UNDO_DATA/$_uwfb" | while read -r _uwfp _uwfs; do
        undo_has after "$_uwfp" || printf ' %s' "$_uwfp"
    done
}
haproxy_source() {
    case "$HAPROXY_SOURCE" in
        auto) if [ "${ID:-}" = ubuntu ]; then echo ppa; else echo distro; fi ;;
        *) echo "$HAPROXY_SOURCE" ;;
    esac
}

step_haproxy() {
    title "HAProxy"
    ask_domain; ask_node_ip; save_conf
    undo_service_pre haproxy.service "$R/etc/haproxy/haproxy.cfg"

    _hsrc=$(haproxy_source)
    if [ "$_hsrc" = ppa ]; then
        [ "${ID:-}" = ubuntu ] || die "The HAProxy PPA is for Ubuntu: use HAPROXY_SOURCE=distro on ${ID:-this system}"
        if ! haproxy -v 2>/dev/null | grep -qF "version $HAPROXY_VERSION."; then
            command -v add-apt-repository >/dev/null 2>&1 || apt_install software-properties-common
            undo_watch_begin ppa '*vbernat*haproxy*' "$R/etc/apt/sources.list.d" "$R/etc/apt/trusted.gpg.d" "$R/etc/apt/keyrings"
            apt_step "Adding the HAProxy $HAPROXY_VERSION repository (PPA vbernat)" apt_run add-apt-repository -y "ppa:vbernat/haproxy-$HAPROXY_VERSION" || die "add-apt-repository failed"
            undo_watch_end ppa
            apt_step "Updating the package lists" apt_get update || die "apt-get update failed"
            undo_step haproxy
            apt_install "haproxy=$HAPROXY_VERSION.*"
        fi
    else
        command -v haproxy >/dev/null 2>&1 || { undo_step haproxy; apt_install haproxy; }
    fi
    kv "HAProxy" "$(haproxy -v | head -n1)"
    undo_web_base haproxy

    _hap_sig=$(files_sig "$R/etc/haproxy/haproxy.cfg")
    undo_foreign_guard haproxy.service "$R/etc/haproxy/haproxy.cfg"
    undo_step haproxy
    config_begin haproxy || die "Cannot write $PENDING_DIR"
    with_config_backup haproxy_write_config "$R/etc/haproxy/haproxy.cfg" || die "HAProxy configuration was not applied"
    q systemctl enable haproxy
    # A changed configuration is reloaded (open connections stay); an unchanged running HAProxy is left alone.
    service_apply haproxy "$(sig_changed "$_hap_sig" "$R/etc/haproxy/haproxy.cfg")" reload ||
        die "haproxy did not take its configuration (start or reload failed)"
}

haproxy_write_config() {
    write_file "$R/etc/haproxy/haproxy.cfg" <<EOF
# /etc/haproxy/haproxy.cfg
# Remnawave node: HAProxy on the public IP:443 -> Xray on 127.0.0.1:443

global
    log /dev/log local0
    log /dev/log local1 notice
    chroot /var/lib/haproxy
    user haproxy
    group haproxy
    daemon
    maxconn 50000

defaults
    log global
    mode tcp
    option tcplog
    option dontlognull
    timeout connect  5s
    timeout client   30s
    timeout server   30s
    timeout tunnel   1h

# Front end on the public IP of the node
frontend https_in
    bind $NODE_IP:443
    mode tcp
    option tcplog
    tcp-request inspect-delay 5s
    tcp-request content accept if { req_ssl_hello_type 1 }
    # The domain that carries VLESS/REALITY (the SNI the panel gives to clients)
    use_backend xray_vless if { req_ssl_sni -i $NODE_DOMAIN }
    # A foreign SNI, or a ClientHello without SNI: the default site (nginx, 404), not a dropped connection
    default_backend decoy_default

backend xray_vless
    mode tcp
    server xray 127.0.0.1:443 check

backend decoy_default
    mode tcp
    server nginx_default 127.0.0.1:$DECOY_PORT send-proxy
EOF

    _o=$(haproxy -c -f "$R/etc/haproxy/haproxy.cfg" 2>&1) || { printf '%s\n' "$_o" | dimcat; die "haproxy -c: configuration error"; }
    ok "haproxy -c: the configuration is valid"
}

docker_service_active() { systemctl is-active --quiet docker.service >/dev/null 2>&1; }
docker_is_fresh() {
    [ ! -e "$R/var/lib/docker" ] && [ ! -L "$R/var/lib/docker" ] &&
        [ "$(systemctl show -p LoadState --value docker.service 2>/dev/null)" = not-found ]
}

node_docker() (
    docker_service_active || return 1
    unset DOCKER_HOST DOCKER_CONTEXT DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH DOCKER_API_VERSION
    unset COMPOSE_REMOVE_ORPHANS
    docker --host unix:///var/run/docker.sock "$@"
)

# One implementation for installer prechecks, unit execution and read-only verification.
node_lifecycle_script() {
    cat <<'EOF'
#!/bin/sh
set -eu
PATH=${PATH:-/usr/sbin:/usr/bin:/sbin:/bin}
export PATH
mode=$1
root=${2:-}
saved=${3:-}
requested=${4:-}
compose=$root/opt/remnanode/docker-compose.yml
acl=$root/usr/local/sbin/sw-node-api-acl.sh
receipt=$root/run/sw-node/container
name=remnanode
network=${name}_default
socket=unix:///var/run/docker.sock
unset DOCKER_HOST DOCKER_CONTEXT DOCKER_TLS DOCKER_TLS_VERIFY DOCKER_CERT_PATH DOCKER_API_VERSION
d() {
    systemctl is-active --quiet docker.service >/dev/null 2>&1 || return 1
    docker --host "$socket" "$@"
}
fail() { printf 'Node startup: %s\n' "$*" >&2; exit 1; }

saved_param() { sed -n "s/^$1='\\(.*\\)'$/\\1/p" "$root/etc/swellwright-node-installer.conf"; }
supported_backend() {
    info=$(d info --format '{{.OSType}} {{.LiveRestoreEnabled}} {{json .SecurityOptions}}' 2>/dev/null) ||
        fail "cannot inspect the local Docker daemon"
    case $info in
        *rootless*|*userns*) fail "rootless or user namespace Docker is not supported" ;;
        'linux false '*) ;;
        *) fail "only local Linux Docker with live-restore disabled is supported" ;;
    esac
    # Older daemon versions may omit the driver value, but the CLI must support inspecting
    # it. In all cases require Docker's IPv4 NAT hook as well as a DOCKER-USER prefix.
    backend=$(d info --format '{{with .FirewallBackend}}{{.Driver}}{{end}}' 2>/dev/null) ||
        fail "cannot determine Docker's firewall backend with this client"
    case $backend in ''|iptables) ;; *) fail "Docker must use the IPv4 iptables firewall backend" ;; esac
    nat=$(iptables -w 10 -t nat -S PREROUTING 2>/dev/null) ||
        fail "cannot read the Docker IPv4 iptables NAT hook"
    printf '%s\n' "$nat" | grep -qxF -- '-A PREROUTING -m addrtype --dst-type LOCAL -j DOCKER' ||
        fail "cannot find the Docker IPv4 iptables NAT hook"
    iptables -w 10 -t nat -S DOCKER >/dev/null 2>&1 || fail "cannot read the Docker IPv4 NAT chain"
}

valid_id() { [ "${#1}" -eq 64 ] && case $1 in *[!0-9a-f]*) false ;; *) true ;; esac; }
find_node() {
    cid=$(d ps -a --no-trunc --filter 'name=^/remnanode$' --format '{{.ID}}' 2>/dev/null) ||
        fail "cannot determine whether the node container exists on the local Docker daemon"
    [ -z "$cid" ] || valid_id "$cid" || fail "unexpected node container identity"
}
inspect() { d container inspect -f "$1" "$cid" 2>/dev/null || fail "cannot inspect the selected node container"; }
node_state() { inspect '{{.State.Status}}'; }
restart_policy() { inspect '{{.HostConfig.RestartPolicy.Name}}'; }
bindings() {
    # Only bound ports are printed; Docker also lists unbound EXPOSE entries from the image.
    captured=$(inspect "$1") || return 1
    printf '%s\n' "$captured" | LC_ALL=C sort
}
inspect_network() {
    net=$(d network inspect -f '{{.Driver}}|{{.Scope}}|{{.Internal}}|{{.EnableIPv6}}|{{json .Options}}|{{index .Labels "com.docker.compose.project"}}|{{index .Labels "com.docker.compose.network"}}' "$network" 2>/dev/null) ||
        fail "cannot inspect the node bridge network"
    case $net in 'bridge|local|false|false|{}|remnanode|default'|'bridge|local|false|false|null|remnanode|default') ;;
        *) fail "the node requires the default IPv4-only Compose bridge network" ;;
    esac
}

inspect_node() {
    [ -n "$saved" ] || fail "existing node has no saved NODE_PORT; ownership or topology cannot be verified"
    owner=$(inspect '{{.Name}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{index .Config.Labels "com.docker.compose.project.config_files"}}|{{index .Config.Labels "com.docker.compose.project.working_dir"}}|{{index .Config.Labels "com.docker.compose.oneoff"}}|{{.HostConfig.NetworkMode}}|{{.HostConfig.PublishAllPorts}}')
    [ "$owner" = "/$name|$name|$name|$compose|${compose%/*}|False|$network|false" ] ||
        fail "the existing node has unrecognized ownership or topology; no container was changed"
    case $(inspect '{{.Config.Image}}') in
        remnawave/node:*) ;;
        *) fail "the existing node does not use the installer node image" ;;
    esac
    state=$(node_state)
    case $state in created|exited|running) ;; *) fail "the existing node is not in a supported state";; esac
    # Select NODE_PORT inside Docker's formatter. No other environment values leave Docker.
    port=$(inspect '{{range .Config.Env}}{{if ge (len .) 10}}{{if eq (slice . 0 10) "NODE_PORT="}}{{println (json (slice . 10))}}{{end}}{{end}}{{end}}')
    [ "$port" = "\"$saved\"" ] || fail "container NODE_PORT does not match the saved port"
    expected="443/tcp|127.0.0.1|443
$saved/tcp|0.0.0.0|$saved"
    expected=$(printf '%s\n' "$expected" | LC_ALL=C sort)
    format='{{range $port, $bindings := .HostConfig.PortBindings}}{{range $bindings}}{{printf "%s|%s|%s\n" $port .HostIp .HostPort}}{{end}}{{end}}'
    [ "$(bindings "$format")" = "$expected" ] ||
        fail "configured Docker bindings do not match the saved IPv4 ports"
    attached=$(inspect '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}')
    case "$state|$attached" in "created|"|"exited|"|*"|$network") ;;
        *) fail "the node has unexpected network attachments" ;;
    esac
    if [ "$state" = running ]; then
        format='{{range $port, $bindings := .NetworkSettings.Ports}}{{range $bindings}}{{printf "%s|%s|%s\n" $port .HostIp .HostPort}}{{end}}{{end}}'
        [ "$(bindings "$format")" = "$expected" ] ||
            fail "running Docker bindings do not match the saved IPv4 ports"
    fi
    inspect_network
    policy=$(restart_policy)
    case $policy in always|unless-stopped|no|'') ;; *) fail "the existing node has an unrecognized restart policy" ;; esac
}

isolated_project() {
    project_ids=$(d ps -a --no-trunc --filter 'label=com.docker.compose.project=remnanode' --format '{{.ID}}' 2>/dev/null) ||
        fail "cannot inspect the node Compose project"
    [ "$project_ids" = "$cid" ] || fail "the node Compose project contains unrecognized containers"
    networks=$(d network ls --filter 'name=^remnanode_default$' --format '{{.Name}}' 2>/dev/null) ||
        fail "cannot inspect the network of the node Compose project"
    [ -n "$networks" ] || { [ -z "$cid" ] || fail "the node Compose network is absent"; return 0; }
    [ "$networks" = "$network" ] || fail "the node Compose network is ambiguous"
    [ -n "$cid" ] || inspect_network
    members=$(d network inspect -f '{{range $id, $_ := .Containers}}{{println $id}}{{end}}' "$network" 2>/dev/null) ||
        fail "cannot inspect node bridge members"
    [ -z "$members" ] || [ "$members" = "$cid" ] || fail "the node bridge is shared with other containers"
}

case $mode in
    backend) supported_backend ;;
    probe|disarm|retire)
        find_node
        if [ -z "$cid" ]; then
            [ ! -e "$receipt" ] || fail "a stop receipt remains but the recorded node cannot be found"
            isolated_project
            exit 0
        fi
        supported_backend
        inspect_node
        isolated_project
        if [ "$mode" = probe ] && [ "$saved" != "$requested" ]; then
            fail "Changing the node API port is not supported"
        fi
        # disarm: Docker no longer restarts the node by itself (it keeps running); retire: also stopped.
        if [ "$mode" != probe ]; then
            if [ -e "$receipt" ]; then
                read -r supervised <"$receipt" && [ "$supervised" = "$cid" ] ||
                    fail "the stop receipt does not identify the selected node"
            fi
            case $policy in
                always|unless-stopped)
                    d update --restart=no "$cid" >/dev/null 2>&1 || fail "cannot disable the old node restart policy"
                    [ "$(restart_policy)" = no ] || fail "the old node restart policy is still enabled"
                    ;;
            esac
        fi
        if [ "$mode" = retire ]; then
            if [ "$state" = running ]; then
                d container stop "$cid" >/dev/null 2>&1 || fail "cannot stop the old node"
            fi
            case $(node_state) in exited|created) ;; *) fail "the old node did not stop" ;; esac
            rm -f "$receipt" || fail "cannot clear the verified stop receipt"
        fi
        ;;
    start|verify)
        [ -n "$saved" ] || saved=$(saved_param NODE_PORT)
        case $saved in ''|*[!0-9]*) fail "missing or invalid saved NODE_PORT" ;; esac
        [ "$saved" = "$(saved_param NODE_PORT)" ] || fail "requested and saved NODE_PORT do not match"
        supported_backend
        find_node
        [ -n "$cid" ] || fail "no prepared node container; run the installer node step"
        inspect_node
        case $policy in no|'') ;; *) fail "Docker autonomous restart is enabled" ;; esac
        if [ "$mode" = verify ]; then
            [ "$state" = running ] || fail "the guarded node is not running"
            [ -r "$receipt" ] && read -r supervised <"$receipt" && [ "$supervised" = "$cid" ] ||
                fail "the startup service does not record this running container"
            "$acl" verify "$saved"
            exit
        fi
        [ "$state" != running ] || fail "the node is already running outside this start attempt"
        if [ -e "$receipt" ]; then
            read -r supervised <"$receipt" && [ "$supervised" = "$cid" ] ||
                fail "the stop receipt does not identify the selected node"
        fi
        "$acl" apply "$saved" || fail "the API ACL was not verified; the node was not started"
        printf 'Node startup: verified IPv4 ACL for TCP port %s before publication\n' "$saved"
        # Publish only the exact inspected container, never start anything by a reusable name.
        printf '%s\n' "$cid" >"$receipt" || fail "cannot record the selected container"
        d container start "$cid" >/dev/null 2>&1 || fail "Docker could not start the prepared node"
        # ExecStop stops the container first. If systemd then terminates the still-waiting
        # shell, exit cleanly without treating a killed Docker client as a container error.
        trap 'exit 0' TERM
        systemd-notify --ready --pid="$$" || fail "cannot notify systemd that the node started"
        d container wait "$cid" >/dev/null 2>&1 &
        wait "$!"
        ;;
    stop)
        # No receipt means no authority to stop anything, not proof of container state.
        [ -e "$receipt" ] || exit 0
        read -r cid <"$receipt" && valid_id "$cid" || fail "invalid node runtime identity"
        systemctl is-active --quiet docker.service >/dev/null 2>&1 ||
            fail "docker.service is not active; retained the node stop receipt"
        case $(node_state) in
            running) d container stop "$cid" >/dev/null 2>&1 || fail "cannot stop the guarded node" ;;
            created|exited) ;;
            *) fail "guarded node is not in a supported state" ;;
        esac
        case $(node_state) in created|exited) ;; *) fail "the guarded node did not stop" ;; esac
        rm -f "$receipt"
        ;;
    *) fail "unrecognized lifecycle action" ;;
esac
EOF
}

node_lifecycle() { node_lifecycle_script | sh -s -- "$1" "$R" "${2:-}" "${3:-}"; }

node_safe_path() (
    _path=$R$1
    [ ! -L "$_path" ] || return 1
    [ -e "$_path" ] || return 0
    if [ "$2" = dir ]; then
        [ -d "$_path" ] || return 1
    else
        [ -f "$_path" ] && [ "$(stat -c %h "$_path")" = 1 ] || return 1
    fi
    # RUN_UID is necessarily root outside the unprivileged fake-root harness.
    [ "$(stat -c %u "$_path")" = "$RUN_UID" ] || return 1
    _mode=$(stat -c %a "$_path") || return 1
    case $_mode in
        *[!0-7]*|*[2367]?|*[2367]) return 1 ;;
        [0-7][0-7]|[0-7][0-7][0-7]|[0-7][0-7][0-7][0-7]) return 0 ;;
        *) return 1 ;;
    esac
)

# node_known_unit UNIT_PATH: 0 the unit is unknown to systemd and absent, or loaded from exactly a file the installer writes,
# without drop-ins; 2 the file on disk is the installer's own but systemd has not loaded it yet (a run was killed between
# writing the unit and daemon-reload); 1 anything else.
node_known_unit() (
    _unit=$1
    _loaded=$(systemctl show -p LoadState -p FragmentPath -p DropInPaths -p NeedDaemonReload "${_unit##*/}" 2>/dev/null)
    _load=$(printf '%s\n' "$_loaded" | sed -n 's/^LoadState=//p')
    _fragment=$(printf '%s\n' "$_loaded" | sed -n 's/^FragmentPath=//p')
    _dropins=$(printf '%s\n' "$_loaded" | sed -n 's/^DropInPaths=//p')
    [ -z "$_dropins" ] || return 1
    if [ ! -e "$R$_unit" ]; then
        [ "$_load" = not-found ] && [ -z "$_fragment" ]
        return
    fi
    case $_unit in
        "$NODE_START_UNIT")
            node_service_unit | cmp -s "$R$_unit" - ||
                node_service_unit | sed '/^RuntimeDirectoryPreserve=yes$/d' | cmp -s "$R$_unit" - || return 1 ;;
        "$API_ACL_UNIT")
            api_acl_service_unit | cmp -s "$R$_unit" - ||
                api_acl_service_unit | sed 's/ reconcile$/ apply/; s/^WantedBy=docker.service$/WantedBy=multi-user.target/' |
                    cmp -s "$R$_unit" - || return 1 ;;
        *) return 1 ;;
    esac
    printf '%s\n' "$_loaded" | grep -qxF 'NeedDaemonReload=no' && [ "$_load" = loaded ] && [ "$_fragment" = "$_unit" ] && return 0
    # Not loaded at all yet, or loaded from this very file before it was replaced.
    if [ "$_load" = not-found ] || { [ "$_load" = loaded ] && [ "$_fragment" = "$_unit" ]; }; then return 2; fi
    return 1
)

node_host_paths() (
    for _dir in /opt "$NODE_DIR" /etc /etc/systemd /etc/systemd/system /usr /usr/local /usr/local/sbin /run /run/sw-node; do
        node_safe_path "$_dir" dir || { echo "Unsafe node path: $_dir" >&2; return 1; }
    done
    for _file in "$NODE_DIR/docker-compose.yml" "$API_ACL_CONF" "$API_ACL_BIN" \
        "$API_ACL_UNIT" "$NODE_START_BIN" "$NODE_START_UNIT" /run/sw-node/container /run/sw-node-api-acl.lock; do
        node_safe_path "$_file" file || { echo "Unsafe node path: $_file" >&2; return 1; }
    done
    for _backup in "$R$NODE_DIR"/docker-compose.yml.bak.*; do
        _file=${_backup#"$R"}
        node_safe_path "$_file" file || { echo "Unsafe node path: $_file" >&2; return 1; }
    done
    # With the argument repair (a step that changes the node), a unit file of the installer's own that systemd has not loaded
    # yet is loaded; read-only callers only report it. Nothing is loaded while any unit is unknown.
    _unloaded=
    for _unit_file in "$API_ACL_UNIT" "$NODE_START_UNIT"; do
        node_known_unit "$_unit_file"; _known=$?
        if [ "$_known" = 2 ] && [ "${1:-}" = repair ]; then _unloaded="$_unloaded ${_unit_file##*/}"; continue; fi
        [ "$_known" = 0 ] || { echo "Unknown node unit: ${_unit_file##*/}" >&2; return 1; }
    done
    if [ -n "$_unloaded" ]; then
        echo "Loading$_unloaded: an earlier run wrote it but was stopped before systemd loaded it" >&2
        systemctl daemon-reload >/dev/null 2>&1 || { echo "systemctl daemon-reload failed" >&2; return 1; }
        for _unit_file in "$API_ACL_UNIT" "$NODE_START_UNIT"; do
            node_known_unit "$_unit_file" || { echo "Unknown node unit: ${_unit_file##*/}" >&2; return 1; }
        done
    fi
    if { [ -f "$R$API_ACL_UNIT" ] && [ ! -x "$R$API_ACL_BIN" ]; } ||
       { [ -f "$R$NODE_START_UNIT" ] && [ ! -x "$R$NODE_START_BIN" ]; }; then
        echo "Cannot verify node units: an installed helper is missing or not executable" >&2
        return 1
    fi
)

node_state_on_disk() (
    for _node_path in "$NODE_DIR/docker-compose.yml" "$API_ACL_CONF" "$API_ACL_UNIT" "$NODE_START_UNIT" /run/sw-node/container; do
        if [ -e "$R$_node_path" ] || [ -L "$R$_node_path" ]; then return 0; fi
    done
    [ -e "$NODE_PHASE" ]
)

node_port_guard() {
    node_host_paths repair || die "Could not verify node path and unit ownership; nothing was changed"
    _saved_node_port=$(conf_get NODE_PORT)
    if node_state_on_disk; then
        [ -n "$_saved_node_port" ] || die "The existing node has no saved NODE_PORT; do not change the node configuration"
        [ "$NODE_PORT" = "$_saved_node_port" ] || die "Changing the node API port is not supported; nothing was changed"
        [ ! -e "$R$API_ACL_CONF" ] || [ "$(sed -n 's/^NODE_PORT=//p' "$R$API_ACL_CONF")" = "$_saved_node_port" ] ||
            die "The node API ACL port does not match the saved port; nothing was changed"
    fi
    if command -v docker >/dev/null 2>&1; then
        if ! docker_service_active && [ "${DOCKER_RESUME:-0}" = 1 ] && docker_held_owed; then docker_held_resume; fi
        docker_service_active || die "docker.service is not active; the Docker socket was not used (the installer does not start a Docker it did not just repair or that an uninstall of this installer stopped (the steps docker and full start that one): once what it would start is known to be safe, systemctl enable --now docker, then run again)"
        node_lifecycle probe "$_saved_node_port" "$NODE_PORT" || die "Could not verify existing node ownership or topology; nothing was changed"
    elif node_state_on_disk; then
        die "Docker is unavailable; cannot verify the existing node configuration"
    elif ! docker_is_fresh; then
        die "Cannot verify a fresh Docker bootstrap: a service is present or its state is unknown"
    fi
}

# node_safe_for_packages: before anything that may start or restart Docker (a package repair, the package steps of full).
# Docker itself restarts a node with the restart policy always or unless-stopped, before any ACL: such a node loses that policy
# first (it keeps running). A node that runs stays running only behind a verified ACL: the ACL is applied again when it is not
# in place, and a node that is still not behind it is stopped (the node step starts it again behind its ACL). An existing
# guarded unit and its helper are brought up to date without a restart. With Docker not active nothing can be inspected or
# disarmed: NODE_HOLD_DOCKER=1 then tells a repair to keep Docker stopped (docker_hold_on) unless Docker is certainly fresh.
node_safe_for_packages() {
    NODE_HOLD_DOCKER=0
    node_host_paths repair || die "Could not verify node path and unit ownership; nothing was changed"
    if ! command -v docker >/dev/null 2>&1 || ! docker_service_active; then
        if node_state_on_disk || ! docker_is_fresh; then NODE_HOLD_DOCKER=1; fi
        return 0
    fi
    [ ! -e "$R$NODE_START_UNIT" ] || node_install_service
    _nsp_port=$(conf_get NODE_PORT)
    node_lifecycle disarm "$_nsp_port" || die "Could not disarm the existing node; nothing was changed"
    _nsp_cid=$(node_cid) || die "Cannot read the node container; nothing was changed"
    [ -n "$_nsp_cid" ] || return 0
    _nsp_state=$(node_docker container inspect -f '{{.State.Status}}' "$_nsp_cid" 2>/dev/null) ||
        die "Cannot inspect the node container; nothing was changed"
    [ "$_nsp_state" = running ] || return 0
    node_behind_acl "$_nsp_port" && return 0
    # Only this installer's own helper applies the ACL again: it replaces the rules in one transaction. The helper of 1.0.x
    # deletes them first and inserts them after (a moment without the DROP), and cannot verify them.
    if [ -x "$R$API_ACL_BIN" ] && [ -f "$R$API_ACL_CONF" ] && api_acl_helper_script | cmp -s - "$R$API_ACL_BIN" &&
       "$R$API_ACL_BIN" apply "$_nsp_port" >>"$LOG_FILE" 2>&1 && node_behind_acl "$_nsp_port"; then
        ok "The API ACL of the running node is in place again"
        return 0
    fi
    warn "The running node is not behind a verified API ACL: it is stopped before the packages change (the node step starts it again behind its ACL)"
    node_stop_old
}
node_behind_acl() { [ -x "$R$API_ACL_BIN" ] && "$R$API_ACL_BIN" verify "$1" >>"$LOG_FILE" 2>&1; }

# A package repair may finish an interrupted installation of Docker, whose script starts Docker, and Docker starts at once what
# it restarts by itself, before any ACL. While the node cannot be inspected (Docker not active), the repair runs with a
# policy-rc.d that the package scripts ask before they start a service: Docker and containerd are not started, anything else
# is. The file is the installer's only while its mark is in the installer state; the next run removes a file a killed run left.
POLICY_RC=$R/usr/sbin/policy-rc.d
docker_hold_script() {
    cat <<'EOF'
#!/bin/sh
# Written by the Swellwright node installer for one package repair (dpkg --configure -a): package scripts do not start Docker
# until the installer has checked the node. The installer removes this file; a run that was killed leaves it to the next run.
for _a in "$@"; do
    case $_a in docker|docker.service|docker.socket|containerd|containerd.service) exit 101 ;; esac
done
exit 0
EOF
}
docker_hold_on() {
    if [ -e "$POLICY_RC" ] || [ -L "$POLICY_RC" ]; then
        { [ -f "$POLICY_RC" ] && [ ! -L "$POLICY_RC" ] && docker_hold_script | cmp -s - "$POLICY_RC"; } ||
            die "/usr/sbin/policy-rc.d exists and is not the installer's: Docker cannot be held stopped for the repair, which could start the node before its ACL. Nothing was repaired: finish the repair by hand with the node kept from starting (README: \"Docker stays stopped after a package repair\")"
    fi
    : >"$PENDING_DIR/docker-hold" || die "Cannot write ${PENDING_DIR#"$R"}"
    mkdir -p "$R/usr/sbin" || die "Cannot create /usr/sbin"
    docker_hold_script | write_file "$POLICY_RC" 755
    note "Docker is held stopped during the repair (/usr/sbin/policy-rc.d): the node is not known to be safe yet"
}
docker_hold_off() {
    if [ -f "$POLICY_RC" ] && [ ! -L "$POLICY_RC" ] && docker_hold_script | cmp -s - "$POLICY_RC"; then
        rm -f "$POLICY_RC" || { warn "Could not remove /usr/sbin/policy-rc.d: remove it by hand (it keeps package scripts from starting Docker)"; return 1; }
    fi
    rm -f "$PENDING_DIR/docker-hold"
}
# docker_after_hold AUDIT: Docker was held stopped during the repair. What a stopped Docker would start by itself has to be known
# to be safe (docker_disk_safe), or the run stops here: the package steps that follow could start Docker (an upgrade of it),
# and Docker the node before its ACL. When the repair finished an interrupted installation of Docker itself (AUDIT, what dpkg
# --audit listed before it, names a Docker package), Docker is started now. The mark DOCKER_START_MARK (written before the
# repair) stays until then, so that a run killed in between has the next one finish it.
DOCKER_START_MARK=$PENDING_DIR/docker-start
docker_after_hold() {
    if docker_service_active || ! command -v docker >/dev/null 2>&1; then rm -f "$DOCKER_START_MARK"; return 0; fi
    docker_disk_safe ||
        die "Docker stays stopped after the repair: $DOCKER_DISK_WHY. Nothing else was installed or upgraded: apt could start Docker, and Docker the node before its ACL. Make the node safe with Docker stopped (README: \"Docker stays stopped after a package repair\"), then run the installer again"
    if ! printf '%s\n' "$1" | grep -Eq '^[[:space:]]*(docker-ce|docker-ce-cli|containerd\.io)([[:space:]]|$)'; then
        rm -f "$DOCKER_START_MARK"; return 0
    fi
    run_cmd "Starting Docker after the repair (a guarded node starts only behind its ACL)" systemctl start docker.service ||
        die "Docker did not start after the repair (journalctl -u docker.service)"
    docker_service_active || die "Docker is not active after its start (journalctl -u docker.service)"
    rm -f "$DOCKER_START_MARK"
}
# undo_held_units: for the receipt, a line "held UNIT" for each unit of Docker that this uninstall leaves stopped and disabled
# because the installation brought it (its package was not there before, or an earlier uninstall had held it so): a later
# installation may start it again (docker_held_resume). A Docker that was there before stays as it was, and is not named.
undo_held_units() {
    undo_has step docker || return 0
    # Only a Docker this installation installed (or one an earlier uninstall held, which its record took over).
    undo_has dockerpkg docker || undo_has held docker.service || return 0
    for _uhu in docker.socket docker.service containerd.service; do
        # shellcheck disable=SC2046
        set -- $(undo_first unit "$_uhu")
        [ "${2:-}" != loaded ] || undo_has held "$_uhu" || continue
        # Only what this uninstall itself stopped or disabled (undo_held_note), not a Docker found so.
        [ -f "$UNDO_DIR/held-$_uhu" ] || continue
        # shellcheck disable=SC2046
        set -- $(undo_unit_now "$_uhu")
        [ "$1" = loaded ] && [ "$2" = disabled ] && [ "$3" != active ] || continue
        printf '\nheld %s' "$_uhu"
    done
}
# undo_held_note UNIT: --apply stopped or disabled UNIT of Docker (kept until the record goes, through partial runs).
undo_held_note() {
    [ "$UNDO_RUN" = apply ] || return 0
    case $1 in docker.socket|docker.service|containerd.service) undo_put_note "$UNDO_DIR/held-$1" stopped || : ;; esac
}
# docker_held_owed: Docker is stopped and disabled as the uninstall of an earlier installation left it (the receipt, or the
# record that took it over from the receipt), and no run has started it since. Not a Docker that was enabled or started since.
docker_held_owed() {
    command -v docker >/dev/null 2>&1 && ! docker_service_active || return 1
    [ "$(systemctl is-enabled docker.service 2>/dev/null | head -n 1)" = disabled ] || return 1
    if [ -e "$UNDO_META" ]; then
        undo_has held docker.service && ! undo_has heldstarted docker.service
    else
        [ -f "$UNDO_RECEIPT" ] && [ ! -L "$UNDO_RECEIPT" ] && grep -qx 'held docker.service' "$UNDO_RECEIPT"
    fi
}
# docker_held_resume: the steps docker and full start such a Docker again, once what it would start by itself is known to be
# safe, as after a repair (docker_disk_safe), and no container of somebody else would start with it (a restart policy).
docker_held_resume() {
    docker_disk_safe ||
        die "docker.service is not active (the uninstall of the earlier installation stopped it), and it is not started: $DOCKER_DISK_WHY. Once what it would start is known to be safe, systemctl enable --now docker, then run again"
    docker_disk_others ||
        die "docker.service is not active (the uninstall of the earlier installation stopped it), and it is not started: $DOCKER_DISK_WHY. Once that is resolved, systemctl enable --now docker, then run again"
    _dhu=docker.service
    for _dhv in docker.socket containerd.service; do undo_has held "$_dhv" && _dhu="$_dhv $_dhu"; done
    # The responsibility first: a run killed after the start leaves a Docker that the uninstall of this installation holds again.
    undo_step docker
    # shellcheck disable=SC2086
    systemctl enable $_dhu || die "Could not enable Docker for boot"
    run_cmd "Starting Docker again (the uninstall of the earlier installation stopped it; nothing would start with it by itself)" \
        systemctl start docker.service || die "Docker did not start (journalctl -u docker.service)"
    docker_service_active || die "Docker is not active after its start (journalctl -u docker.service)"
    undo_put heldstarted docker.service
}
# docker_disk_others: no container in the store of a stopped Docker but the node would start by itself (a restart policy other
# than no). Run after docker_disk_safe, which reads the store and the node. DOCKER_DISK_WHY says why not.
docker_disk_others() {
    DOCKER_DISK_WHY=
    for _dd in "$R/var/lib/docker/containers"/*; do
        [ -d "$_dd" ] || continue
        ! grep -qF '"Name":"/remnanode"' "$_dd/config.v2.json" || continue
        grep -qE '"RestartPolicy":\{"Name":"(no)?"' "$_dd/hostconfig.json" || {
            DOCKER_DISK_WHY="a container that is not the installer's (${_dd##*/}) has a restart policy: Docker would start it by itself"; return 1; }
    done
    return 0
}
# docker_disk_safe: what a stopped Docker starts by itself is known without its socket: no container named remnanode in its
# store has a restart policy other than no (Docker would start it before any ACL), and a node of this installer on disk has its
# guard (the units, verified by node_host_paths), which starts it only behind its ACL. DOCKER_DISK_WHY says why not.
docker_disk_safe() {
    DOCKER_DISK_WHY=
    if node_state_on_disk && { [ ! -f "$R$NODE_START_UNIT" ] || [ ! -f "$R$API_ACL_UNIT" ]; }; then
        DOCKER_DISK_WHY="the node on disk has no guarded startup of this installer"; return 1
    fi
    # The store is /var/lib/docker unless daemon.json or the command line of dockerd (the unit and its drop-ins) say otherwise;
    # what cannot be read is unknown too.
    if [ -e "$R/etc/docker/daemon.json" ] || [ -L "$R/etc/docker/daemon.json" ]; then
        if [ -L "$R/etc/docker/daemon.json" ] || [ ! -r "$R/etc/docker/daemon.json" ] ||
           grep -Eq '"(data-root|graph)"' "$R/etc/docker/daemon.json"; then
            DOCKER_DISK_WHY="Docker may keep its containers in a place the installer does not read (daemon.json)"; return 1
        fi
    fi
    _dd_exec=$(systemctl show -p ExecStart --value docker.service 2>/dev/null) || _dd_exec=
    case $_dd_exec in
        *dockerd*) ;;
        *) DOCKER_DISK_WHY="the command line of dockerd cannot be read (systemctl show docker.service)"; return 1 ;;
    esac
    if printf '%s\n' "$_dd_exec" | grep -Eq -- '--data-root|--graph|--config-file|[[:space:]]-g([[:space:]=]|$)'; then
        DOCKER_DISK_WHY="Docker may keep its containers in a place the installer does not read (the command line of dockerd)"; return 1
    fi
    # systemd expands $VAR and ${VAR} only when it starts dockerd (an override with $DOCKER_OPTS, say): what they carry is
    # unknown here. The unit of Docker's packages has none.
    case $_dd_exec in *'$'*)
        DOCKER_DISK_WHY="Docker may keep its containers in a place the installer does not read (a variable on the command line of dockerd)"; return 1 ;;
    esac
    [ ! -L "$R/var/lib/docker" ] && [ ! -L "$R/var/lib/docker/containers" ] ||
        { DOCKER_DISK_WHY="the container store of Docker is a symbolic link"; return 1; }
    for _dd in "$R/var/lib/docker/containers"/*; do
        [ -e "$_dd" ] || [ -L "$_dd" ] || continue
        if [ ! -d "$_dd" ] || [ -L "$_dd" ] || [ ! -r "$_dd/config.v2.json" ] || [ ! -r "$_dd/hostconfig.json" ]; then
            DOCKER_DISK_WHY="a container of Docker cannot be read"; return 1
        fi
        grep -qF '"Name":"/remnanode"' "$_dd/config.v2.json" || continue
        grep -qE '"RestartPolicy":\{"Name":"(no)?"' "$_dd/hostconfig.json" || {
            DOCKER_DISK_WHY="the node container has a restart policy with which Docker would start it before its ACL"; return 1; }
    done
    return 0
}

node_compose() {
    # Compose only validates and creates. Do not echo a parser error that could contain the node key.
    node_docker compose -f "$R$NODE_DIR/docker-compose.yml" --env-file /dev/null \
        --project-name "$NODE_CONTAINER" "$@" >/dev/null 2>&1
}
# node_compose_hash FILE: the hash Compose gives the node service of FILE, which it records on the container it creates
# (com.docker.compose.config-hash). A file Compose cannot read has none. Errors are not shown: they could contain the key.
node_compose_hash() {
    node_docker compose -f "$1" --env-file /dev/null --project-name "$NODE_CONTAINER" config --hash "$NODE_CONTAINER" 2>/dev/null |
        awk -v s="$NODE_CONTAINER" '$1 == s && NF == 2 { h = $2 } END { if (h == "") exit 1; print h }'
}
# node_compose_ref FILE: the image reference of the node service of a compose file this installer wrote.
node_compose_ref() {
    sed -n 's/^    image: \(remnawave\/node:[0-9A-Za-z_.-]*\)$/\1/p' "$1" | awk 'NR == 1 { r = $0 } END { if (r == "") exit 1; print r }'
}
node_cid() { node_docker ps -a --no-trunc --filter "name=^/$NODE_CONTAINER\$" --format '{{.ID}}' 2>/dev/null; }
# node_ids CID: the image ID and the Compose hash of a container ("IMAGE HASH"), what a replacement compares.
node_ids() { node_docker container inspect -f '{{.Image}} {{index .Config.Labels "com.docker.compose.config-hash"}}' "$1" 2>/dev/null; }
node_image_id() { node_docker image inspect -f '{{.Id}}' "remnawave/node:$NODE_IMAGE_TAG" 2>/dev/null; }

# The image comes from this server's image store when it is there, and from the registry only when it is not (the policy
# "missing"): a rerun works without the registry, and never moves a node to whatever the tag points to today. A tag is not
# a digest pin: to take a tag that was published again, pull it by hand (docker pull) and run node again.
# NODE_IMAGE_ID is then the ID of the image that was checked: the replacement uses it, and never asks again.
node_image_ready() {
    NODE_IMAGE_ID=$(node_image_id) || NODE_IMAGE_ID=
    if [ -n "$NODE_IMAGE_ID" ]; then
        ok "The image remnawave/node:$NODE_IMAGE_TAG is on this server: not pulled again"
        return 0
    fi
    run_cmd "Pulling the image remnawave/node:$NODE_IMAGE_TAG" node_docker pull "remnawave/node:$NODE_IMAGE_TAG" ||
        die "The image remnawave/node:$NODE_IMAGE_TAG could not be pulled; the running node was not changed"
    NODE_IMAGE_ID=$(node_image_id) || NODE_IMAGE_ID=
    [ -n "$NODE_IMAGE_ID" ] || die "The image remnawave/node:$NODE_IMAGE_TAG is not on this server after the pull; the running node was not changed"
}

# The compose file of the replacement, in the installer state until it is published.
node_write_candidate() {
    if [ -z "$UNDO_ID" ]; then
        state_put "$NODE_CANDIDATE" <<EOF
$(node_candidate_text)
EOF
    else
        # The container of an installation that is recorded carries its ID: uninstall removes only a container that has it.
        state_put "$NODE_CANDIDATE" <<EOF
$(node_candidate_text)
    labels:
      com.swellwright.installation: "$UNDO_ID"
EOF
    fi
}
node_candidate_text() {
    cat <<EOF
services:
  $NODE_CONTAINER:
    container_name: $NODE_CONTAINER
    hostname: $NODE_CONTAINER
    image: remnawave/node:$NODE_IMAGE_TAG
    restart: "no"
    logging:
      driver: json-file
      options:
        max-size: "20m"
        max-file: "3"
    cap_add:
      - NET_ADMIN
    ulimits:
      nofile:
        soft: 1048576
        hard: 1048576
    environment:
      - NODE_PORT=$NODE_PORT
      - SNI_VERIFICATION=true
      - SECRET_KEY="$SECRET_KEY"
    ports:
      - "127.0.0.1:443:443"
      - "0.0.0.0:$NODE_PORT:$NODE_PORT"
    volumes:
      - /dev/shm:/dev/shm
EOF
}

node_publish_compose() {
    write_file "$R$NODE_DIR/docker-compose.yml" 600 secret <"$NODE_CANDIDATE"
    # Also when nothing changed: copies that an older installer left still hold a key.
    secure_secret_backups "$R$NODE_DIR/docker-compose.yml"
}

# node_phase: the phase of a replacement that a run did not finish (replacing, restoring), or nothing.
node_phase() {
    [ -e "$NODE_PHASE" ] || [ -L "$NODE_PHASE" ] || return 0
    _nph=$(cat "$NODE_PHASE" 2>/dev/null) || die "Cannot read ${NODE_PHASE#"$R"}"
    case $_nph in
        replacing|restoring) printf '%s\n' "$_nph" ;;
        *) die "${NODE_PHASE#"$R"} names no known phase of a node replacement; nothing was changed" ;;
    esac
}
# node_state_drop: the replacement is over; its way back is no longer needed. The phase goes first: a run killed in between
# leaves files without a phase, which mean nothing and are replaced by the next replacement.
node_state_drop() { rm -f "$NODE_PHASE" && rm -f "$NODE_PREV_IDS" "$NODE_PREV_YML"; }

# node_intent CID: 1 when the node is meant to run, else 0; fails when the container cannot be inspected. A guarded node is
# meant to run while its service is active, starting, in the pause before a restart (RestartSec: its container has exited and
# is about to start again) or enabled for boot; a node without the guard while its container runs.
node_intent() {
    if [ -e "$R$NODE_START_UNIT" ]; then
        case $(systemctl show -p ActiveState --value sw-node.service 2>/dev/null) in
            active|activating|reloading) echo 1; return 0 ;;
        esac
        if systemctl is-enabled sw-node.service >/dev/null 2>&1; then echo 1; return 0; fi
    fi
    [ -n "$1" ] || { echo 0; return 0; }
    _nin=$(node_docker container inspect -f '{{.State.Status}}' "$1" 2>/dev/null) || return 1
    if [ "$_nin" = running ]; then echo 1; else echo 0; fi
}

# node_record_previous IDS INTENT: the way back of a replacement, in the installer state before anything changes: the compose
# file that describes the container (Compose gives it the hash that the container records, and it names a node image), the image
# ID of the container (still in the image store) and whether the node was meant to run. Fails when there is no such way back.
node_record_previous() {
    _nrp_img=${1%% *}; _nrp_hash=${1#* }
    [ -n "$_nrp_img" ] && [ -n "$_nrp_hash" ] && [ "$_nrp_hash" != "$1" ] || return 1
    [ -f "$R$NODE_DIR/docker-compose.yml" ] || return 1
    [ "$(node_compose_hash "$R$NODE_DIR/docker-compose.yml")" = "$_nrp_hash" ] || return 1
    node_compose_ref "$R$NODE_DIR/docker-compose.yml" >/dev/null || return 1
    [ "$(node_docker image inspect -f '{{.Id}}' "$_nrp_img" 2>/dev/null)" = "$_nrp_img" ] || return 1
    state_put "$NODE_PREV_YML" <"$R$NODE_DIR/docker-compose.yml" &&
        printf '%s %s %s\n' "$_nrp_img" "$_nrp_hash" "$2" | state_put "$NODE_PREV_IDS"
}

# node_ready_probe PORT: "CID PID STARTED" of a node that runs now under its active guard with its API port listening (a
# listening socket in the network namespace of the container: what Docker publishes on the host accepts connections even when
# nothing listens behind it). Fails otherwise.
node_ready_probe() {
    systemctl is-active --quiet sw-node.service >/dev/null 2>&1 || return 1
    _nrb_c=$(node_cid) && [ -n "$_nrb_c" ] || return 1
    _nrb_s=$(node_docker container inspect -f '{{.State.Status}} {{.State.Pid}} {{.State.StartedAt}}' "$_nrb_c" 2>/dev/null) || return 1
    _nrb_st=${_nrb_s%% *}; _nrb_rest=${_nrb_s#* }; _nrb_pid=${_nrb_rest%% *}
    [ "$_nrb_st" = running ] || return 1
    case $_nrb_pid in ''|0|*[!0-9]*) return 1 ;; esac
    node_listening "$_nrb_pid" "$1" || return 1
    printf '%s %s\n' "$_nrb_c" "$_nrb_rest"
}
node_listening() {
    _nl_hex=$(printf '%04X' "$2")
    for _nl in "$R/proc/$1/net/tcp" "$R/proc/$1/net/tcp6"; do
        [ -r "$_nl" ] || continue
        awk -v p=":$_nl_hex" 'NR > 1 && $4 == "0A" && substr($2, length($2) - 4) == p { f = 1 } END { exit !f }' "$_nl" && return 0
    done
    return 1
}
# node_wait_ready: the started node is ready: the same container, started once (no restart in between), has its API port
# listening at every look for NODE_READY_STABLE seconds, within NODE_READY_TIMEOUT seconds, and is then verified under its
# guard and ACL. A node that runs a few seconds and exits, or never opens its port, is not ready.
node_wait_ready() {
    _nw_need=$((NODE_READY_STABLE / NODE_READY_STEP + 1)); _nw_left=$((NODE_READY_TIMEOUT / NODE_READY_STEP))
    _nw_run=0; _nw_seen=; _nw_port=$(conf_get NODE_PORT)
    note "Waiting until the node API port $_nw_port accepts connections steadily (${NODE_READY_STABLE}s, at most ${NODE_READY_TIMEOUT}s)"
    while :; do
        if _nw_now=$(node_ready_probe "$_nw_port"); then
            if [ "$_nw_now" = "$_nw_seen" ]; then _nw_run=$((_nw_run + 1)); else _nw_seen=$_nw_now; _nw_run=1; fi
            if [ "$_nw_run" -ge "$_nw_need" ]; then
                node_lifecycle verify "$_nw_port" >>"$LOG_FILE" 2>&1 && return 0
                warn "The node runs, but not under its verified guard and ACL"
                return 1
            fi
        else
            _nw_seen=; _nw_run=0
        fi
        [ "$_nw_left" -gt 0 ] || return 1
        _nw_left=$((_nw_left - 1))
        sleep "$NODE_READY_STEP"
    done
}

node_stop_old() {
    docker_service_active || die "docker.service is not active; the node was not stopped"
    if [ -e "$R$NODE_START_UNIT" ]; then q systemctl stop sw-node.service || die "Could not stop the guarded node service"; fi
    node_lifecycle retire "$(conf_get NODE_PORT)" || die "Could not disarm the existing node; not starting a replacement"
}

# node_apply: brings the node to the candidate, and touches nothing when it already runs it. Everything that can fail without
# the old node (the image, the compose file, the hash, the unit, the way back) is done while the old node still runs; the old
# node is stopped only when its way back is in the installer state (or it is not meant to run), and only for the replacement
# itself. A failure or a signal after that brings the previous node back (node_restore). The way back is dropped only when the
# new or the restored node is ready (node_wait_ready); a run that was killed leaves it, and the next run finishes first what
# that run did not: bringing the previous node back, or the replacement (kept only when the new node is ready).
# Runs as a background job of step_node, which forwards a signal to it. The body is a brace group, not a subshell: the job
# process itself has to hold the traps (with a subshell body the signal would end the job and leave the body running).
node_apply() {
    _na_phase=prepare; _na_t0=; _na_ran=0
    trap 'node_apply_exit' EXIT
    trap 'exit 1' HUP INT TERM
    _na_cid=$(node_cid) || die "Cannot read the node container; nothing was changed"
    _na_ids=
    if [ -n "$_na_cid" ]; then
        _na_ids=$(node_ids "$_na_cid") && [ -n "$_na_ids" ] || die "Cannot inspect the node container; nothing was changed"
    fi
    _na_resume=$(node_phase) || exit 1
    if [ "$_na_resume" = restoring ]; then
        note "An earlier run was stopped while it brought the previous node back: that is finished first"
        _na_phase=restoring
        node_restore || die "The previous node could not be brought back; nothing else was changed (its way back stays for the next run)"
        _na_phase=prepare; _na_resume=
        _na_cid=$(node_cid) || die "Cannot read the node container; nothing was changed"
        _na_ids=
        if [ -n "$_na_cid" ]; then
            _na_ids=$(node_ids "$_na_cid") && [ -n "$_na_ids" ] || die "Cannot inspect the node container; nothing was changed"
        fi
    fi
    node_write_candidate || die "Could not stage the node compose file; nothing was changed"
    node_image_ready
    _na_img=$NODE_IMAGE_ID
    [ -n "$_na_img" ] || die "The image remnawave/node:$NODE_IMAGE_TAG cannot be inspected; the running node was not changed"
    _na_hash=$(node_compose_hash "$NODE_CANDIDATE") || die "Compose refused the node configuration; the running node was not changed"
    _na_want="$_na_img $_na_hash"
    _na_intent=0
    if [ -z "$_na_resume" ]; then
        _na_intent=$(node_intent "$_na_cid") || die "Cannot inspect the node container; nothing was changed"
    fi
    # From here on Docker does not restart the old node by itself (before any ACL); it keeps running.
    node_lifecycle disarm "$(conf_get NODE_PORT)" || die "Could not disarm the existing node; nothing was changed"
    node_install_service
    if [ "$_na_ids" = "$_na_want" ] && systemctl is-active --quiet sw-node.service >/dev/null 2>&1 &&
       node_lifecycle verify "$(conf_get NODE_PORT)" >/dev/null 2>&1; then
        if [ -n "$_na_resume" ]; then
            # Started by a run that was killed before its node was ready: kept only when it is.
            note "An earlier run was stopped while it replaced the node: its new node runs, and is kept once it is ready"
            _na_phase=cutover
            node_wait_ready || die "The new node is not ready: its API port $NODE_PORT did not accept connections steadily (journalctl -u sw-node.service)"
        fi
        node_publish_compose
        node_state_drop || die "Could not clear ${NODE_STATE#"$R"}"
        _na_phase=finished
        if [ -n "$_na_resume" ]; then
            ok "The node runs remnawave/node:$NODE_IMAGE_TAG and is ready"
        else
            ok "The node already runs remnawave/node:$NODE_IMAGE_TAG with this configuration under its guard: not restarted"
        fi
        exit 0
    fi
    if [ -n "$_na_resume" ]; then
        note "An earlier run was stopped while it replaced the node: the replacement is finished now; if the new node is not ready, the node from before that run comes back"
    else
        node_state_drop || die "Could not clear ${NODE_STATE#"$R"}"
        if [ -n "$_na_cid" ] && [ "$_na_ids" != "$_na_want" ]; then
            if ! node_record_previous "$_na_ids" "$_na_intent"; then
                node_state_drop
                [ "$_na_intent" = 0 ] ||
                    die "The existing node could not be brought back if its replacement failed (its compose file does not describe its container, or its image is gone): it was not stopped; nothing was changed"
                warn "The existing node container does not run and has no way back: it is replaced"
                echo none | state_put "$NODE_PREV_IDS" || die "Could not record the replacement; nothing was changed"
            fi
        else
            echo none | state_put "$NODE_PREV_IDS" || die "Could not record the replacement; nothing was changed"
        fi
        echo replacing | state_put "$NODE_PHASE" || die "Could not record the replacement; nothing was changed"
        _na_ran=$_na_intent
    fi

    # The way back is recorded: from here on a failure or a signal brings the previous node back. The old node does not read
    # its compose file: publishing the new one first keeps the stop short.
    _na_phase=cutover
    node_publish_compose
    _na_t0=$(date +%s)
    node_stop_old
    if [ -n "$_na_cid" ] && [ "$_na_ids" != "$_na_want" ]; then
        q node_docker container rm "$_na_cid" || die "Could not remove the old node container"
        _na_cid=
    fi
    if [ -z "$_na_cid" ]; then
        undo_node_create
        run_cmd "Creating the node container (stopped)" node_compose create --pull never --no-build "$NODE_CONTAINER" ||
            die "docker compose create failed"
        _na_cid=$(node_cid) && [ -n "$_na_cid" ] || die "The new node container cannot be found"
        undo_node_created "$_na_cid"
        [ "$(node_ids "$_na_cid")" = "$_na_want" ] ||
            die "The new node container does not have the image and configuration it was created for"
    fi
    docker_service_active || die "docker.service is not active; the node service was not started"
    systemctl start sw-node.service || die "Guarded node startup failed (journalctl -u sw-node.service)"
    _na_t1=$(date +%s)
    node_wait_ready ||
        die "The new node is not ready: its API port $NODE_PORT did not accept connections steadily for ${NODE_READY_STABLE}s within ${NODE_READY_TIMEOUT}s (journalctl -u sw-node.service)"
    _na_phase=finished
    node_state_drop || warn "Could not clear ${NODE_STATE#"$R"}: the next run clears it"
    if [ "$_na_ran" = 1 ]; then
        ok "The node runs remnawave/node:$NODE_IMAGE_TAG and is ready; the node was down for about $(fmt_dur $((_na_t1 - _na_t0)))"
    else
        ok "The node runs remnawave/node:$NODE_IMAGE_TAG and is ready"
    fi
    exit 0
}

node_apply_exit() {
    _nae=$?
    trap '' HUP INT TERM
    rm -f "$NODE_CANDIDATE"
    if [ "$_na_phase" = cutover ]; then
        node_restore || :
        [ "$_nae" != 0 ] || _nae=1
    fi
    exit "$_nae"
}

# node_restore: after a failed replacement, the node from before it, from the way back in the installer state: its container
# when it still exists, else a container created again from the recorded compose file with exactly the recorded image (never
# another one under the same tag); started through the guard when it was meant to run, and then ready. Only then is the way
# back dropped; a failure keeps it (phase restoring), and the next run tries again first. Never stops the run on an error (it
# runs on the way out); it says what it could not do.
node_restore() {
    wait 2>/dev/null
    echo restoring | state_put "$NODE_PHASE" || warn "Could not record that the previous node is being brought back"
    _nr_prev=$(cat "$NODE_PREV_IDS" 2>/dev/null) || _nr_prev=
    _nr=ok
    case $_nr_prev in
        none|'')
            warn "There is no previous node to bring back: the new node is stopped. Fix the cause, then run node again"
            if [ -e "$R$NODE_START_UNIT" ]; then q systemctl stop sw-node.service || _nr=fail; fi
            if [ "$_nr" = ok ]; then node_state_drop; return 0; fi
            warn "The new node could not be stopped (journalctl -u sw-node.service)"
            return 1 ;;
    esac
    _nr_img=${_nr_prev%% *}; _nr_rest=${_nr_prev#* }; _nr_hash=${_nr_rest%% *}; _nr_intent=${_nr_rest#* }
    # Stopped before the old node was: it still runs under its guard (and is ready); only its compose file goes back.
    if _nr_cid=$(node_cid) && [ -n "$_nr_cid" ] && [ "$(node_ids "$_nr_cid")" = "$_nr_img $_nr_hash" ] &&
       systemctl is-active --quiet sw-node.service >/dev/null 2>&1 && node_wait_ready &&
       write_file_inner "$R$NODE_DIR/docker-compose.yml" 600 secret <"$NODE_PREV_YML" >/dev/null; then
        node_state_drop || warn "Could not clear ${NODE_STATE#"$R"}"
        warn "The previous node was not stopped and runs on; the new one was not started"
        return 0
    fi
    warn "Bringing the previous node back"
    if [ -e "$R$NODE_START_UNIT" ]; then q systemctl stop sw-node.service || _nr=fail; fi
    _nr_cid=
    [ "$_nr" != ok ] || _nr_cid=$(node_cid) || _nr=fail
    if [ "$_nr" = ok ] && [ -n "$_nr_cid" ]; then
        _nr_ids=$(node_ids "$_nr_cid") && [ -n "$_nr_ids" ] || _nr=fail
        if [ "$_nr" = ok ] && [ "$_nr_ids" != "$_nr_img $_nr_hash" ]; then
            if q node_lifecycle retire "$(conf_get NODE_PORT)" && q node_docker container rm "$_nr_cid"; then _nr_cid=; else _nr=fail; fi
        fi
    fi
    # The compose file of the previous node is the compose file again.
    if [ "$_nr" = ok ]; then write_file_inner "$R$NODE_DIR/docker-compose.yml" 600 secret <"$NODE_PREV_YML" >/dev/null || _nr=fail; fi
    if [ "$_nr" = ok ] && [ -z "$_nr_cid" ]; then
        if node_previous_image "$_nr_img" && undo_node_create && q node_compose create --pull never --no-build "$NODE_CONTAINER"; then
            _nr_cid=$(node_cid) || _nr_cid=
            [ -z "$_nr_cid" ] || undo_node_created "$_nr_cid"
            if [ -z "$_nr_cid" ] || [ "$(node_ids "$_nr_cid")" != "$_nr_img $_nr_hash" ]; then
                warn "The container created for the previous node does not have its recorded image and configuration: it is removed, not started"
                [ -z "$_nr_cid" ] || q node_docker container rm "$_nr_cid" || :
                _nr=fail
            fi
        else
            _nr=fail
        fi
    fi
    # A compose file of an older installer has its own restart policy: Docker does not restart the node by itself.
    if [ "$_nr" = ok ]; then q node_lifecycle retire "$(conf_get NODE_PORT)" || _nr=fail; fi
    if [ "$_nr" = ok ] && [ "$_nr_intent" = 1 ]; then
        { q systemctl start sw-node.service && node_wait_ready; } || _nr=fail
    fi
    if [ "$_nr" = ok ]; then
        node_state_drop || warn "Could not clear ${NODE_STATE#"$R"}"
        if [ "$_nr_intent" = 1 ]; then
            warn "The previous node runs again and is ready; the new one was not kept"
        else
            warn "The previous node is back, stopped as it was; the new one was not kept"
        fi
        return 0
    fi
    # The old container is still there (a stop that failed, say): its compose file at least is the one that describes it.
    if _nr_cid=$(node_cid) && [ -n "$_nr_cid" ] && [ "$(node_ids "$_nr_cid")" = "$_nr_img $_nr_hash" ]; then
        write_file_inner "$R$NODE_DIR/docker-compose.yml" 600 secret <"$NODE_PREV_YML" >/dev/null 2>&1 || :
    fi
    warn "The previous node could not be brought back: its way back stays in ${NODE_STATE#"$R"}, and the next run of node tries again first (journalctl -u sw-node.service, $LOG_FILE)"
    return 1
}

# node_previous_image ID: the tag of the recorded compose file names exactly the recorded image. A pull by hand can have moved
# the tag to another image; the old image stays in the image store (untagged) until somebody prunes it, and the tag names it
# again. Fails when that image is gone: the previous node is never created with another image.
node_previous_image() {
    _npi_ref=$(node_compose_ref "$NODE_PREV_YML") || { warn "The recorded compose file names no node image"; return 1; }
    [ "$(node_docker image inspect -f '{{.Id}}' "$_npi_ref" 2>/dev/null)" != "$1" ] || return 0
    [ "$(node_docker image inspect -f '{{.Id}}' "$1" 2>/dev/null)" = "$1" ] ||
        { warn "The image of the previous node ($1) is gone: it is not created with another image"; return 1; }
    warn "$_npi_ref names another image now: it names the image of the previous node again"
    q node_docker tag "$1" "$_npi_ref" && [ "$(node_docker image inspect -f '{{.Id}}' "$_npi_ref" 2>/dev/null)" = "$1" ]
}

# undo_node_create: before Compose creates the node container (and its network when that is not there): that they may appear.
# undo_node_created CID: what was created. A container or a network the record does not name is never removed by uninstall.
undo_node_create() {
    [ "$UNDO_MODE" = record ] || return 0
    undo_has create "$NODE_CONTAINER" || undo_put create "$NODE_CONTAINER"
    if [ -z "$(node_docker network ls --filter "name=^${NODE_CONTAINER}_default\$" --format '{{.Name}}' 2>/dev/null)" ]; then
        undo_has netcreate "${NODE_CONTAINER}_default" || undo_put netcreate "${NODE_CONTAINER}_default"
    fi
}
undo_node_created() {
    [ "$UNDO_MODE" = record ] || return 0
    undo_has container "$1" || undo_put container "$1"
    undo_has netcreate "${NODE_CONTAINER}_default" || return 0
    _unc=$(node_docker network inspect -f '{{.Id}}' "${NODE_CONTAINER}_default" 2>/dev/null) || return 0
    valid_docker_id "$_unc" || return 0
    undo_has network "$_unc" || undo_put network "$_unc"
}
valid_docker_id() { [ "${#1}" -eq 64 ] && case $1 in *[!0-9a-f]*) false ;; *) true ;; esac; }

node_service_unit() {
    cat <<'EOF'
[Unit]
Description=Start the Remnawave node only after its API ACL is verified
BindsTo=docker.service
PartOf=docker.service
Wants=sw-node-api-acl.service
After=docker.service sw-node-api-acl.service
StartLimitIntervalSec=0

[Service]
Type=notify
NotifyAccess=main
RuntimeDirectory=sw-node
RuntimeDirectoryPreserve=yes
ExecStart=/usr/local/sbin/sw-node-lifecycle.sh start
ExecStop=/usr/local/sbin/sw-node-lifecycle.sh stop
ExecStopPost=/usr/local/sbin/sw-node-lifecycle.sh stop
Restart=always
RestartSec=5s

[Install]
WantedBy=docker.service
EOF
}

# The helper and the unit are replaced by a rename, so a running guard keeps the helper it started with; systemd loads a
# changed unit at once (a run stopped before that is repaired by node_host_paths). Neither restarts the node.
node_install_service() {
    _nis=$(files_sig "$R$NODE_START_UNIT")
    node_lifecycle_script | write_file "$R$NODE_START_BIN" 755 || die "Could not install the guarded startup helper"
    node_service_unit | write_file "$R$NODE_START_UNIT" 644 || die "Could not install the guarded startup unit"
    if [ "$(sig_changed "$_nis" "$R$NODE_START_UNIT")" = 1 ]; then
        q systemctl daemon-reload || die "Could not load the guarded node unit"
    fi
    q systemctl enable sw-node.service || die "Could not register guarded node startup"
}

step_node() {
    title "Remnawave node (docker compose)"
    command -v docker >/dev/null 2>&1 || die "Docker is not installed: run the docker step first"
    if ! is_asked SECRET_KEY && [ "$NONINTERACTIVE" != 1 ]; then
        note "A node that already exists in the panel (redeploy, new server): do not create a new one in the panel; use the SECRET_KEY of the existing node."
    fi
    ask_node_port
    node_port_guard
    panel_destination_guard
    ask_secret
    [ -x "$R$API_ACL_BIN" ] && [ -n "$_confirmed_panel" ] ||
        die "Run the apiacl step for this port before starting the node"
    "$R$API_ACL_BIN" config "$NODE_PORT" "$_confirmed_panel" ||
        die "The saved node ACL does not match; run the apiacl step"
    node_lifecycle backend || die "The Docker firewall backend is not supported"
    save_conf node

    undo_mkdirs "$R$NODE_DIR"
    (umask 077; mkdir -p "$R$NODE_DIR") || die "Could not create the private node directory"
    secure_secret_backups "$R$NODE_DIR/docker-compose.yml"
    # The replacement runs as a background job so that a signal to this process (TERM, or INT and HUP from the terminal) is
    # passed on to it: it then brings the previous node back before it ends. This process waits for it in any case.
    _sn_stop=0
    node_apply &
    _sn_pid=$!
    trap '_sn_stop=1; kill -TERM "$_sn_pid" 2>/dev/null' HUP INT TERM
    while :; do
        wait "$_sn_pid"; _sn_rc=$?
        [ "$_sn_rc" -gt 128 ] && kill -0 "$_sn_pid" 2>/dev/null || break
    done
    trap - HUP INT TERM
    [ "$_sn_stop" = 0 ] || die "Interrupted by a signal: the lines above say which node runs now"
    [ "$_sn_rc" = 0 ] || exit 1
    kv "Container" "$(node_docker ps --filter "name=$NODE_CONTAINER" --format '{{.Names}}  {{.Image}}  {{.Status}}')"
}

# ---------------------------------------------------------------- verify

# The checks of a finished node. Exit code 2 when something failed (warnings do not count as a failure).
step_verify() {
    title "Verify the node"
    for _p in NODE_DOMAIN NODE_IP NODE_PORT PANEL_ALLOW_IP; do
        eval "_vc=\${$_p:-}"
        [ -n "$_vc" ] || { _vc=$(conf_get "$_p"); [ -z "$_vc" ] || { param_valid "$_p" "$_vc" && eval "$_p=\$_vc"; }; }
    done
    R_OK=0; R_WARN=0; R_FAIL=0
    _np=${NODE_PORT:-$DEFAULT_NODE_PORT}

    sect "System"
    res ok "Kernel" "$(uname -r)"
    if [ -f "$R/var/run/reboot-required" ]; then res warn "Reboot" "required (a kernel update is installed)"; else res ok "Reboot" "not required"; fi
    _cc=$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null); _qd=$(sysctl -n net.core.default_qdisc 2>/dev/null)
    if [ "$_cc" = bbr ]; then res ok "TCP congestion control" "bbr, qdisc ${_qd:-?}"; else res warn "TCP congestion control" "${_cc:-?} (bbr expected, system step)"; fi
    if [ "$(timedatectl show -p NTPSynchronized --value 2>/dev/null)" = yes ]; then res ok "Time synchronisation (NTP)" "works"; else res warn "Time synchronisation (NTP)" "not synchronised (REALITY tolerates 60 s)"; fi

    sect "Services"
    for _u in "docker|Docker" "nginx|nginx" "haproxy|HAProxy" "fail2ban|fail2ban" "sw-certs-reload.path|nginx reload on a new certificate" "sw-node-api-acl.service|Node API port ACL (DOCKER-USER)" "sw-node.service|Guarded node startup"; do
        _un=${_u%%|*}; _ul=${_u#*|}
        _a=$(systemctl is-active "$_un" 2>/dev/null); _e=$(systemctl is-enabled "$_un" 2>/dev/null)
        if [ "$_a" = active ] && { [ "$_un" != sw-node.service ] || [ "$_e" = enabled ]; }; then
            res ok "$_ul" "active, ${_e:-?}"
        else res fail "$_ul" "${_a:-no unit} (${_e:-?})"; fi
    done

    sect "Node container"
    _st=$(node_docker inspect -f '{{.State.Status}}' "$NODE_CONTAINER" 2>/dev/null)
    if [ "$_st" = running ]; then
        _img=$(node_docker inspect -f '{{.Config.Image}}' "$NODE_CONTAINER" 2>/dev/null)
        res ok "Container $NODE_CONTAINER" "running, $_img"
        case "$_img" in *":$NODE_IMAGE_TAG") res ok "Image tag" "$NODE_IMAGE_TAG (as pinned by the installer)" ;; *) res warn "Image tag" "$_img, the installer pins $NODE_IMAGE_TAG" ;; esac
    else
        res fail "Container $NODE_CONTAINER" "${_st:-no container}"
    fi
    if [ "$(node_docker inspect -f '{{range .Config.Env}}{{if eq . "SNI_VERIFICATION=true"}}true{{end}}{{end}}' "$NODE_CONTAINER" 2>/dev/null)" = true ]; then
        res ok "SNI_VERIFICATION" "true"
    else
        res fail "SNI_VERIFICATION" "not true (a foreign SNI may be shown the certificate of the node)"
    fi

    sect "Network and ports"
    _lst=$(ss -tln 2>/dev/null | awk 'NR>1{print $4}')
    for _p in "0.0.0.0:80|nginx, port 80" "${NODE_IP:-0.0.0.0}:443|HAProxy, public :443" "127.0.0.1:$DECOY_PORT|Default site (:$DECOY_PORT)" "127.0.0.1:443|Xray (docker-proxy :443)" "0.0.0.0:$_np|Node API (port $_np)"; do
        _pa=${_p%%|*}; _pl=${_p#*|}
        if printf '%s\n' "$_lst" | grep -qx "$_pa"; then res ok "$_pl" "listening on $_pa"; else res fail "$_pl" "not listening on $_pa"; fi
    done
    if [ -S "$R$NGINX_SOCK" ]; then res ok "SelfSNI socket" "$NGINX_SOCK"; else res fail "SelfSNI socket" "missing $NGINX_SOCK"; fi
    if ! command -v nginx >/dev/null 2>&1; then res fail "nginx -t" "nginx is not installed"
    elif nginx -t >/dev/null 2>&1; then res ok "nginx -t" "the configuration is valid"
    else res fail "nginx -t" "configuration error"; fi
    if ! command -v haproxy >/dev/null 2>&1; then res fail "haproxy -c" "haproxy is not installed"
    elif haproxy -c -f "$R/etc/haproxy/haproxy.cfg" >/dev/null 2>&1; then res ok "haproxy -c" "the configuration is valid"
    else res fail "haproxy -c" "configuration error"; fi

    sect "Certificate"
    if [ -f "$R$CERT_DIR/$CERT_FILE" ]; then
        _s=$(openssl x509 -in "$R$CERT_DIR/$CERT_FILE" -noout -subject 2>/dev/null | sed 's/^subject= *//')
        _i=$(openssl x509 -in "$R$CERT_DIR/$CERT_FILE" -noout -issuer 2>/dev/null | sed 's/^issuer= *//')
        _e=$(openssl x509 -in "$R$CERT_DIR/$CERT_FILE" -noout -enddate 2>/dev/null | sed 's/^notAfter=//')
        _left=$((($(date -d "$_e" +%s 2>/dev/null || echo 0) - $(date +%s)) / 86400))
        if [ "$_s" = "$_i" ]; then
            res warn "SelfSNI certificate" "self-signed: the real certificate has not been delivered yet"
        elif [ "$_left" -lt 14 ]; then
            res fail "SelfSNI certificate" "expires in $_left days ($_s)"
        elif [ "$_left" -lt 30 ]; then
            res warn "SelfSNI certificate" "$_left days left ($_s)"
        else
            res ok "SelfSNI certificate" "$_s, $_left days left"
        fi
    else
        res fail "SelfSNI certificate" "missing $CERT_DIR/$CERT_FILE"
    fi
    _m=$(stat -c '%a %U:%G' "$R$CERT_DIR/$KEY_FILE" 2>/dev/null)
    case "$_m" in 640*) res ok "Certificate key mode" "$_m" ;; *) res warn "Certificate key mode" "${_m:-no file} (640 expected)" ;; esac
    _ck=$(getent passwd "$CERT_USER" | cut -d: -f6)
    if [ -n "$_ck" ] && [ -s "$_ck/.ssh/authorized_keys" ]; then res ok "Certificate receiver: key" "authorized_keys is there (rrsync, restrict)"; else res warn "Certificate receiver: key" "no authorized_keys for $CERT_USER (the certsync step)"; fi

    sect "Protection"
    if _gate=$(node_host_paths 2>&1 && node_lifecycle verify "$_np" 2>&1); then
        res ok "Guarded node lifecycle" "IPv4 binding, Docker restart policy and ACL match"
    else
        res fail "Guarded node lifecycle" "${_gate:-guard verification failed}"
    fi
    # The effective policy: a connection from elsewhere is certainly dropped, and only the panel gets through before that.
    _acl=$(api_acl_check "$_np" "${PANEL_ALLOW_IP:-}")
    case $_acl in
        ok*)
            if [ -n "${PANEL_ALLOW_IP:-}" ]; then
                res ok "Node API port: DOCKER-USER rules" "port $_np: ${_acl#ok }"
            else
                res warn "Node API port: DOCKER-USER rules" "port $_np: ${_acl#ok }; PANEL_ALLOW_IP is not known"
            fi ;;
        warn*) res warn "Node API port: DOCKER-USER rules" "port $_np: ${_acl#warn }" ;;
        *) res fail "Node API port: DOCKER-USER rules" "port $_np: ${_acl#fail }" ;;
    esac
    _ufw_status=$(LC_ALL=C ufw status 2>/dev/null)
    if printf '%s\n' "$_ufw_status" | grep -q '^Status: active'; then
        _ufw_check=$(printf '%s\n' "$_ufw_status" | awk -v p="$_np" -v allowed=" ${PANEL_ALLOW_IP:-} " '
            $1 == p || $1 == p "/tcp" {
                i=2; if ($i == "(v6)") i++
                if ($i != "ALLOW") next
                i++; if ($i == "IN") i++
                if ($i == "OUT" || $i == "FWD") next
                if ($i == "Anywhere" || (allowed != "  " && index(allowed, " " $i " ") == 0)) bad=1
                else if (allowed != "  ") found[$i]=1
            }
            END {
                if (bad) { print "unexpected"; exit }
                n=split(allowed, ips); if (!n) exit
                for (i=1; i<=n; i++) if (!(ips[i] in found)) exit
                print "matched"
            }')
        case $_ufw_check in
            unexpected) res fail "UFW" "active, an unexpected source is allowed on port $_np" ;;
            matched) res ok "UFW" "active, explicit panel rules found for port $_np (Docker is checked separately)" ;;
            *)
                if [ -n "${PANEL_ALLOW_IP:-}" ]; then
                    res warn "UFW" "active, no matching panel TCP rule for port $_np"
                else
                    res warn "UFW" "active, PANEL_ALLOW_IP is not known; panel rules for port $_np were not verified"
                fi ;;
        esac
    else
        res warn "UFW" "not active"
    fi
    if fail2ban-client status sshd >/dev/null 2>&1; then res ok "fail2ban: jail sshd" "active"; else res fail "fail2ban: jail sshd" "not active"; fi
    _prl=$(sshd -T 2>/dev/null | awk '$1=="permitrootlogin"{print $2}')
    if [ "$_prl" = no ]; then res ok "SSH: root login" "closed"; else res warn "SSH: root login" "${_prl:-?} (no expected, ssh step)"; fi
    _pwa=$(sshd -T 2>/dev/null | awk '$1=="passwordauthentication"{print $2}')
    if [ "$_pwa" = no ]; then res ok "SSH: password login" "closed"; else res warn "SSH: password login" "${_pwa:-?} (open; the ssh step with SSH_DISABLE_PASSWORD=yes closes it)"; fi
    # The accounts the ssh step would count as administrators (the same rules it applies before it closes anything).
    ssh_admins_scan
    if [ -n "$ADMINS_OK" ]; then
        if [ -n "$ADMINS_NOT" ]; then res ok "SSH: administrators with key login" "$ADMINS_OK (not counted: $(ssh_admins_why))"; else res ok "SSH: administrators with key login" "$ADMINS_OK"; fi
    elif [ "$_prl" = no ] && [ "$_pwa" = no ]; then
        res fail "SSH: administrators with key login" "none, and root and password login are closed: $(ssh_admins_why)"
    else
        res warn "SSH: administrators with key login" "none, the ssh step would not close root or password login: $(ssh_admins_why)"
    fi

    sect "Answers from outside"
    if [ -n "${NODE_DOMAIN:-}" ] && [ -n "${NODE_IP:-}" ]; then
        _c=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 7 --resolve "$NODE_DOMAIN:443:$NODE_IP" "https://$NODE_DOMAIN/" 2>/dev/null)
        if [ "$_c" = 200 ]; then res ok "HTTPS with the SNI of the node" "200 (HAProxy -> Xray -> SelfSNI)"; else res warn "HTTPS with the SNI of the node" "${_c:-no answer}: 200 appears when the node has a config profile"; fi
        _c=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 7 --resolve "decoy.invalid:443:$NODE_IP" "https://decoy.invalid/" 2>/dev/null)
        if [ "$_c" = 404 ]; then res ok "HTTPS with a foreign SNI" "404 (the default site)"; else res fail "HTTPS with a foreign SNI" "${_c:-no answer} (404 expected: HAProxy decoy_default -> nginx :$DECOY_PORT)"; fi
        _c=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 7 "https://$NODE_IP/" 2>/dev/null)
        if [ "$_c" = 404 ]; then res ok "HTTPS without SNI (by IP)" "404"; else res warn "HTTPS without SNI (by IP)" "${_c:-no answer} (404 expected)"; fi
        _c=$(curl -s -o /dev/null -w '%{http_code}' --max-time 7 "http://$NODE_IP/" 2>/dev/null)
        if [ "$_c" = 404 ]; then res ok "HTTP by IP (port 80)" "404, the name of the node is not shown"; else res warn "HTTP by IP (port 80)" "${_c:-no answer} (404 expected)"; fi
    else
        res warn "HTTPS checks" "NODE_DOMAIN and NODE_IP are not known: run the hostname and haproxy steps, or set them"
    fi

    res_summary
    [ -z "${VERIFY_STAT:-}" ] || echo "$R_OK $R_WARN $R_FAIL" >"$VERIFY_STAT" 2>/dev/null
    reboot_hint
    [ "$R_FAIL" -eq 0 ] || return 2
    return 0
}

# ---------------------------------------------------------------- SSH

# Does the account have a usable password? (adduser --disabled-password leaves it locked: status L.)
has_password() { [ "$(passwd -S "$1" 2>/dev/null | awk '{print $2}')" = P ]; }

# ---- who counts as an administrator
#
# Root login, and password login, may be closed only when somebody else can really log in and administer the server. Being a
# member of the sudo group is not enough (found on a real server: an account of the hosting provider sat in the group, had no
# key, and root login was closed with nobody able to log in). An account counts only when every rule below holds; the first
# rule that fails is its reason, in words, so that the operator knows what to fix.
#   1. It is a real account: it exists, is neither root nor the certificate receiver, has an ordinary user id (UID_MIN to
#      UID_MAX of login.defs, 1000 to 60000 without it) and is a member of the sudo group (as a member or by its primary group).
#   2. sshd lets it in with a key. Asked of `sshd -T -C user=...`, which applies the Match blocks: PubkeyAuthentication is on,
#      AuthenticationMethods does not ask for more than a key, and AllowUsers, DenyUsers, AllowGroups and DenyGroups do not
#      keep it out.
#   3. The account is not disabled: its login shell is a real executable shell (not nologin, not false), its expiry date has not
#      passed, and a locked password is fine only when sshd uses PAM (without PAM sshd refuses a locked account even for a key).
#   4. A key can be read where sshd looks (AuthorizedKeysFile): the file, ~/.ssh and the home directory belong to the account or
#      to root and cannot be written by group or others (StrictModes; skipped when sshd runs without it), the account can read the
#      file, and at least one line is a valid key (ssh-keygen -l) that gives a shell: no command=, and neither restrict nor
#      no-pty unless a later pty switches the terminal on again.
#   5. It can become root: sudo is installed, sudoers does not refuse it, and it has a password or a NOPASSWD rule.

# The path for the screen: the fake root of the tests is not part of what the operator sees.
rp() { printf '%s' "${1#"$R"}"; }

# The words of every line of an `sshd -T` dump that starts with the key $1 (the dump is $2), one per line; and the first word.
sshd_words() { printf '%s\n' "$2" | awk -v k="$1" '$1 == k { for (i = 2; i <= NF; i++) print $i }'; }
sshd_word() { printf '%s\n' "$2" | awk -v k="$1" '$1 == k { print $2; exit }'; }

# ssh_acl_reason NAME DUMP [ADDR]: why AllowUsers, DenyUsers, AllowGroups or DenyGroups keep the account out (nothing when
# they do not). sshd matches the patterns with * and ?, as the patterns of case do. A user@host entry, asked for the loopback
# address (no other is known), is taken by its user part when it allows and ignored when it denies. Asked for the address
# of a real session (ADDR), the host part must match ADDR (a CIDR host part is not read: such an entry does not allow).
ssh_acl_reason() {
    _ar_groups=" $(id -Gn "$1" 2>/dev/null) "
    _ar_addr=${3:-127.0.0.1}
    _ar_list=$(sshd_words denyusers "$2")
    while IFS= read -r _ar_p; do
        [ -n "$_ar_p" ] || continue
        case $_ar_p in
            *@*)
                [ "$_ar_addr" != 127.0.0.1 ] || continue
                _ar_u=${_ar_p%%@*}; _ar_h=${_ar_p#*@}
                # shellcheck disable=SC2254
                case $1 in $_ar_u) ;; *) continue ;; esac
                # A CIDR host part is not read here: it is taken as keeping the account out (refusing is the safe side).
                case $_ar_h in */*) echo "DenyUsers has an entry $_ar_p that this check cannot read (CIDR), taken as keeping it out"; return 0 ;; esac
                # shellcheck disable=SC2254
                case $_ar_addr in $_ar_h) echo "DenyUsers keeps it out from $_ar_addr"; return 0 ;; esac
                continue ;;
        esac
        # shellcheck disable=SC2254
        case $1 in $_ar_p) echo "DenyUsers keeps it out"; return 0 ;; esac
    done <<EOF
$_ar_list
EOF
    _ar_list=$(sshd_words denygroups "$2")
    while IFS= read -r _ar_p; do
        [ -n "$_ar_p" ] || continue
        for _ar_g in $_ar_groups; do
            # shellcheck disable=SC2254
            case $_ar_g in $_ar_p) echo "DenyGroups keeps it out (group $_ar_g)"; return 0 ;; esac
        done
    done <<EOF
$_ar_list
EOF
    _ar_list=$(sshd_words allowusers "$2")
    if [ -n "$_ar_list" ]; then
        _ar_hit=0
        while IFS= read -r _ar_p; do
            _ar_u=${_ar_p%%@*}
            # shellcheck disable=SC2254
            case $1 in $_ar_u) ;; *) continue ;; esac
            case $_ar_p in
                *@*)
                    if [ "$_ar_addr" = 127.0.0.1 ]; then _ar_hit=1; continue; fi
                    _ar_h=${_ar_p#*@}
                    # shellcheck disable=SC2254
                    case $_ar_h in */*) ;; *) case $_ar_addr in $_ar_h) _ar_hit=1 ;; esac ;; esac ;;
                *) _ar_hit=1 ;;
            esac
        done <<EOF
$_ar_list
EOF
        if [ "$_ar_hit" != 1 ]; then
            if [ "$_ar_addr" = 127.0.0.1 ]; then echo "AllowUsers does not list it"; else echo "AllowUsers does not let it in from $_ar_addr"; fi
            return 0
        fi
    fi
    _ar_list=$(sshd_words allowgroups "$2")
    if [ -n "$_ar_list" ]; then
        _ar_hit=0
        while IFS= read -r _ar_p; do
            for _ar_g in $_ar_groups; do
                # shellcheck disable=SC2254
                case $_ar_g in $_ar_p) _ar_hit=1 ;; esac
            done
        done <<EOF
$_ar_list
EOF
        [ "$_ar_hit" = 1 ] || { echo "AllowGroups does not list any of its groups"; return 0; }
    fi
    return 0
}

# ssh_path_reason PATH UID: why StrictModes would refuse the path (it must belong to the account or to root and must not be
# writable by group or others); nothing when it is fine.
ssh_path_reason() {
    _pr_m=$(stat -L -c '%a' "$1" 2>/dev/null) || { echo "cannot read the mode of $(rp "$1")"; return 0; }
    _pr_o=$(stat -L -c '%u' "$1" 2>/dev/null) || { echo "cannot read the owner of $(rp "$1")"; return 0; }
    case $_pr_o in 0|"$2") ;; *) echo "$(rp "$1") is owned by user id $_pr_o, not by the account or root (StrictModes)"; return 0 ;; esac
    if [ $((0$_pr_m & 022)) -ne 0 ]; then
        echo "$(rp "$1") can be written by group or others, mode $_pr_m (StrictModes)"
    fi
    return 0
}

# ssh_key_survey FILE: prints "GOOD FORCED RESTRICTED INVALID", the number of lines of an authorized_keys file that give a
# shell by key, that force a command (command=), that have no terminal (restrict or no-pty, with no pty after it), and that are
# not a key at all (ssh-keygen -l refuses a copy of the line). Other options (from=, no-agent-forwarding ...) do not matter.
# SSH_KEY_AWK reads lines of an authorized_keys file and prints, for each line that is not empty or a comment, its class
# (plain: gives a shell; forced: command=; restricted: no terminal) and a tab, then the key with its comment.
SSH_KEY_AWK='
            { line = $0; n = length(line); i = 1
              while (i <= n && (substr(line, i, 1) == " " || substr(line, i, 1) == "\t")) i++
              if (i > n || substr(line, i, 1) == "#") next
              start = i; q = 0
              for (; i <= n; i++) {
                  c = substr(line, i, 1)
                  if (c == "\\" && q) { i++; continue }
                  if (c == "\"") { q = !q; continue }
                  if (!q && (c == " " || c == "\t")) break
              }
              first = substr(line, start, i - start); rest = substr(line, i); sub(/^[ \t]+/, "", rest)
              if (first ~ /^(ssh-|ecdsa-|sk-)/) { opts = ""; key = first " " rest } else { opts = first; key = rest }
              pty = 1; cmd = 0; lim = 0; m = length(opts); q = 0; cur = ""
              for (j = 1; j <= m + 1; j++) {
                  c = (j <= m) ? substr(opts, j, 1) : ","
                  if (c == "\\" && q) { cur = cur c substr(opts, j + 1, 1); j++; continue }
                  if (c == "\"") { q = !q; cur = cur c; continue }
                  if (c == "," && !q) {
                      name = tolower(cur); sub(/=.*/, "", name)
                      if (name == "command") cmd = 1
                      else if (name == "restrict" || name == "no-pty") pty = 0
                      else if (name == "pty") pty = 1
                      else if (name == "from" || name == "expiry-time" || name == "cert-authority" || name == "principals") lim = 1
                      cur = ""; continue
                  }
                  cur = cur c
              }
              class = cmd ? "forced" : (pty ? "plain" : "restricted")
              print class "\t" key "\t" lim
            }'
ssh_key_survey() {
    _ks_g=0; _ks_f=0; _ks_r=0; _ks_i=0
    _ks_t=$(mktemp) || return 1
    _ks_tab=$(printf '\t')
    while IFS= read -r _ks_l || [ -n "$_ks_l" ]; do
        _ks_c=$(printf '%s\n' "$_ks_l" | awk "$SSH_KEY_AWK")
        [ -n "$_ks_c" ] || continue
        _ks_k=${_ks_c#*"$_ks_tab"}
        printf '%s\n' "${_ks_k%"$_ks_tab"*}" >"$_ks_t"
        if ! ssh-keygen -l -f "$_ks_t" >/dev/null 2>&1 </dev/null; then _ks_i=$((_ks_i + 1)); continue; fi
        case ${_ks_c%%"$_ks_tab"*} in
            plain) _ks_g=$((_ks_g + 1)) ;;
            forced) _ks_f=$((_ks_f + 1)) ;;
            *) _ks_r=$((_ks_r + 1)) ;;
        esac
    done <"$1"
    rm -f "$_ks_t"
    printf '%s %s %s %s\n' "$_ks_g" "$_ks_f" "$_ks_r" "$_ks_i"
}

# ssh_keys_reason FILE HOME UID STRICT: why the key file gives no administrator access (nothing when a line does).
ssh_keys_reason() {
    _kr_f=$1
    [ -e "$_kr_f" ] || { echo "$(rp "$_kr_f") does not exist: no key"; return 0; }
    [ -f "$_kr_f" ] || { echo "$(rp "$_kr_f") is not a regular file"; return 0; }
    if [ "$4" = yes ]; then
        _kr_w=$(ssh_path_reason "$_kr_f" "$3")
        if [ -z "$_kr_w" ]; then
            # The account must be able to read it (sshd opens the file as the account).
            _kr_m=$(stat -L -c '%a' "$_kr_f" 2>/dev/null)
            _kr_o=$(stat -L -c '%u' "$_kr_f" 2>/dev/null)
            if [ "$_kr_o" = "$3" ]; then _kr_need=256; else _kr_need=4; fi
            [ $((0$_kr_m & _kr_need)) -ne 0 ] || _kr_w="$(rp "$_kr_f") cannot be read by the account (mode $_kr_m)"
        fi
        if [ -z "$_kr_w" ]; then
            case $_kr_f in
                "$2"/*)
                    _kr_d=$(dirname "$_kr_f")
                    while :; do
                        _kr_w=$(ssh_path_reason "$_kr_d" "$3")
                        [ -z "$_kr_w" ] || break
                        [ "$_kr_d" != "$2" ] || break
                        _kr_d=$(dirname "$_kr_d")
                        [ "$_kr_d" != / ] && [ "$_kr_d" != . ] || break
                    done ;;
            esac
        fi
        [ -z "$_kr_w" ] || { echo "$_kr_w"; return 0; }
    fi
    read -r _kr_g _kr_c _kr_r _kr_i <<EOF
$(ssh_key_survey "$_kr_f")
EOF
    [ "${_kr_g:-0}" -eq 0 ] || return 0
    _kr_p=
    [ "${_kr_c:-0}" -eq 0 ] || _kr_p="$_kr_p, ${_kr_c} with a forced command (command=)"
    [ "${_kr_r:-0}" -eq 0 ] || _kr_p="$_kr_p, ${_kr_r} without a terminal (restrict or no-pty)"
    [ "${_kr_i:-0}" -eq 0 ] || _kr_p="$_kr_p, ${_kr_i} that are not a valid key"
    if [ -z "$_kr_p" ]; then echo "$(rp "$_kr_f") holds no key"; else echo "$(rp "$_kr_f") holds no key that gives a shell (${_kr_p#, })"; fi
    return 0
}

# ssh_keyfile_path TOKEN NAME UID HOME: an AuthorizedKeysFile entry with %h %u %U %% replaced; relative ones are in the home.
ssh_keyfile_path() {
    _kp_x=$1; _kp_o=
    while [ -n "$_kp_x" ]; do
        case $_kp_x in
            '%%'*) _kp_o="$_kp_o%"; _kp_x=${_kp_x#'%%'} ;;
            '%h'*) _kp_o="$_kp_o$4"; _kp_x=${_kp_x#'%h'} ;;
            '%u'*) _kp_o="$_kp_o$2"; _kp_x=${_kp_x#'%u'} ;;
            '%U'*) _kp_o="$_kp_o$3"; _kp_x=${_kp_x#'%U'} ;;
            *) _kp_c=${_kp_x%"${_kp_x#?}"}; _kp_o="$_kp_o$_kp_c"; _kp_x=${_kp_x#?} ;;
        esac
    done
    case $_kp_o in /*) ;; *) _kp_o="$4/$_kp_o" ;; esac
    printf '%s' "$_kp_o"
}

# ssh_admin_check NAME [ADDR]: 0 when the account counts as an administrator (the rules above) for a login from ADDR (default:
# the loopback address); otherwise 1 and ADMIN_WHY says why. On success ADMIN_KEYFILES lists the key files sshd reads for it
# (one per line), and ADMIN_HOME, ADMIN_UID and ADMIN_STRICT describe it.
ordinary_uid_reason() {
    _uid_min=$(sed -n 's/^UID_MIN[[:space:]]\{1,\}\([0-9]\{1,\}\).*/\1/p' "$R/etc/login.defs" 2>/dev/null | head -n 1)
    _uid_max=$(sed -n 's/^UID_MAX[[:space:]]\{1,\}\([0-9]\{1,\}\).*/\1/p' "$R/etc/login.defs" 2>/dev/null | head -n 1)
    : "${_uid_min:=1000}" "${_uid_max:=60000}"
    case $1 in ''|*[!0-9]*) echo "its user id is not a number"; return ;; esac
    if ! { [ "$1" -ge "$_uid_min" ] && [ "$1" -le "$_uid_max" ]; }; then
        echo "user id $1 is not an ordinary account ($_uid_min to $_uid_max)"
    fi
}

ssh_admin_check() {
    ADMIN_WHY=; ADMIN_KEYFILES=
    _ac_n=$1
    _ac_addr=${2:-127.0.0.1}
    _ac_host=$_ac_addr; [ "$_ac_addr" != 127.0.0.1 ] || _ac_host=localhost
    case $_ac_n in
        root) ADMIN_WHY="root is not counted: the point is a second way in"; return 1 ;;
        "$CERT_USER") ADMIN_WHY="$CERT_USER only receives certificates (a restricted key)"; return 1 ;;
    esac
    _ac_pw=$(getent passwd "$_ac_n" 2>/dev/null)
    [ -n "$_ac_pw" ] || { ADMIN_WHY="the account does not exist (the group lists a name that passwd does not know)"; return 1; }
    _ac_uid=$(printf '%s\n' "$_ac_pw" | cut -d: -f3)
    _ac_home=$(printf '%s\n' "$_ac_pw" | cut -d: -f6)
    _ac_shell=$(printf '%s\n' "$_ac_pw" | cut -d: -f7)
    ADMIN_WHY=$(ordinary_uid_reason "$_ac_uid")
    [ -z "$ADMIN_WHY" ] || return 1
    case $_ac_shell in
        */nologin|*/false) ADMIN_WHY="its login shell is $(rp "$_ac_shell"): no session can be opened"; return 1 ;;
    esac
    [ -n "$_ac_shell" ] || _ac_shell=/bin/sh
    [ -x "$_ac_shell" ] || { ADMIN_WHY="its login shell $(rp "$_ac_shell") is missing or not executable"; return 1; }

    # sshd's own view of this account (the Match blocks are applied).
    _ac_cfg=$(sshd -T -C "user=$_ac_n,host=$_ac_host,addr=$_ac_addr" 2>/dev/null) || { ADMIN_WHY="sshd -T does not accept the configuration"; return 1; }
    [ "$(sshd_word pubkeyauthentication "$_ac_cfg")" != no ] || { ADMIN_WHY="sshd has PubkeyAuthentication off for it"; return 1; }
    _ac_am=$(sshd_words authenticationmethods "$_ac_cfg")
    if [ -n "$_ac_am" ]; then
        _ac_ok=0
        for _ac_m in $_ac_am; do case $_ac_m in any|publickey) _ac_ok=1 ;; esac; done
        [ "$_ac_ok" = 1 ] || { ADMIN_WHY="AuthenticationMethods asks for more than a key ($_ac_am)"; return 1; }
    fi
    _ac_r=$(ssh_acl_reason "$_ac_n" "$_ac_cfg" "$_ac_addr")
    [ -z "$_ac_r" ] || { ADMIN_WHY=$_ac_r; return 1; }

    # Locked, expired, inactive.
    case $(passwd -S "$_ac_n" 2>/dev/null | awk '{print $2}') in
        L|LK) [ "$(sshd_word usepam "$_ac_cfg")" != no ] || { ADMIN_WHY="its password is locked and sshd runs without PAM, which refuses a locked account even for a key"; return 1; } ;;
    esac
    _ac_sh=$(getent shadow "$_ac_n" 2>/dev/null)
    if [ -n "$_ac_sh" ]; then
        _ac_r=$(printf '%s\n' "$_ac_sh" | awk -F: -v t="$(($(date +%s) / 86400))" '
            $8 != "" && $8 + 0 >= 0 && t >= $8 + 0 { print "the account has expired"; exit }
            $5 != "" && $5 + 0 < 99999 && $7 != "" && $7 + 0 >= 0 && t > $3 + $5 + $7 { print "its password expired and the inactivity period has passed, so the account is locked out"; exit }')
        [ -z "$_ac_r" ] || { ADMIN_WHY=$_ac_r; return 1; }
    fi

    # A key that sshd reads and accepts.
    _ac_strict=$(sshd_word strictmodes "$_ac_cfg"); [ "$_ac_strict" = no ] || _ac_strict=yes
    command -v ssh-keygen >/dev/null 2>&1 || { ADMIN_WHY="ssh-keygen is not installed, so the keys cannot be checked"; return 1; }
    _ac_files=$(sshd_words authorizedkeysfile "$_ac_cfg")
    [ -n "$_ac_files" ] || _ac_files=".ssh/authorized_keys .ssh/authorized_keys2"
    _ac_first=; _ac_found=0; _ac_any=0; _ac_paths=
    for _ac_t in $_ac_files; do
        [ "$_ac_t" != none ] || continue
        _ac_paths="$_ac_paths$(ssh_keyfile_path "$_ac_t" "$_ac_n" "$_ac_uid" "$_ac_home")$NL"
    done
    for _ac_t in $_ac_files; do
        [ "$_ac_t" != none ] || continue
        _ac_any=1
        _ac_f=$(ssh_keyfile_path "$_ac_t" "$_ac_n" "$_ac_uid" "$_ac_home")
        _ac_r=$(ssh_keys_reason "$_ac_f" "$_ac_home" "$_ac_uid" "$_ac_strict")
        if [ -z "$_ac_r" ]; then _ac_found=1; break; fi
        # A file that is not there is only the reason when no other file is: the first existing one tells more.
        case $_ac_r in *"does not exist"*) [ -n "$_ac_first" ] || _ac_first=$_ac_r ;; *) _ac_first=$_ac_r; break ;; esac
    done
    if [ "$_ac_found" != 1 ]; then
        if [ "$_ac_any" = 0 ]; then ADMIN_WHY="sshd reads no key file (AuthorizedKeysFile none)"; else ADMIN_WHY=$_ac_first; fi
        return 1
    fi

    # Becoming root.
    command -v sudo >/dev/null 2>&1 || { ADMIN_WHY="sudo is not installed, so it cannot become root"; return 1; }
    _ac_sl=$(sudo -n -l -U "$_ac_n" 2>&1)
    case $_ac_sl in *"is not allowed to run sudo"*) ADMIN_WHY="sudoers does not let it run sudo"; return 1 ;; esac
    if ! has_password "$_ac_n"; then
        case $_ac_sl in *NOPASSWD*) ;; *) ADMIN_WHY="sudo would ask for a password and the account has none (locked or empty), and no NOPASSWD rule applies"; return 1 ;; esac
    fi
    ADMIN_KEYFILES=$_ac_paths; ADMIN_HOME=$_ac_home; ADMIN_UID=$_ac_uid; ADMIN_STRICT=$_ac_strict
    return 0
}

# ssh_has_key KEY: 0 when KEY (type and key, the comment does not matter) is a line that gives a shell in a key file that sshd
# reads for the account of the last successful ssh_admin_check, and that file passes the checks of rule 4.
ssh_has_key() {
    _hk_want=$(printf '%s\n' "$1" | awk '{ print $1 " " $2 }')
    _hk_tab=$(printf '\t')
    while IFS= read -r _hk_f; do
        [ -n "$_hk_f" ] && [ -f "$_hk_f" ] || continue
        [ -z "$(ssh_keys_reason "$_hk_f" "$ADMIN_HOME" "$ADMIN_UID" "$ADMIN_STRICT")" ] || continue
        # A line with from= or expiry-time= does not count: the installer does not evaluate those limits.
        if awk "$SSH_KEY_AWK" "$_hk_f" | awk -F "$_hk_tab" -v w="$_hk_want" '$1 == "plain" && $NF == "0" { split($2, k, " "); if (k[1] " " k[2] == w) f = 1 } END { exit !f }'; then
            return 0
        fi
    done <<EOF
$ADMIN_KEYFILES
EOF
    return 1
}

# ssh_named_admin NAME KEY: 0 when the administrator the operator named counts and KEY gives it a shell; otherwise 1 and
# ADMIN_WHY says why. sshd is asked for a login from the address of every open SSH session, or from loopback if there are none.
ssh_named_admin() {
    ssh_admin_candidates | grep -qxF "$1" || { ADMIN_WHY="$1 is not an administrator: it is not in the sudo group (run the user phase)"; return 1; }
    # The named key itself must be a key (a valid key beside it in the file proves nothing about it).
    _na_t=$(mktemp) || { ADMIN_WHY="mktemp failed"; return 1; }
    printf '%s\n' "$2" >"$_na_t"
    if ! ssh-keygen -l -f "$_na_t" >/dev/null 2>&1 </dev/null; then
        rm -f "$_na_t"; ADMIN_WHY="NEW_USER_PUBKEY is not a valid public key (ssh-keygen refuses it)"; return 1
    fi
    rm -f "$_na_t"
    # Every address an SSH session comes from must work: the session of this run cannot be told from the others, and the
    # one that works could be somebody else's (refusing is the safe side).
    _na_o=$(ssh_origins) || { ADMIN_WHY="could not read open SSH sessions"; return 1; }
    [ -n "$_na_o" ] || _na_o=127.0.0.1
    for _na_a in $_na_o; do
        _na_from=; [ "$_na_a" = 127.0.0.1 ] || _na_from=" (for a login from $_na_a)"
        if ! ssh_admin_check "$1" "$_na_a"; then
            ADMIN_WHY="$1 cannot be shown to log in: $ADMIN_WHY$_na_from"; return 1
        fi
        if ! ssh_has_key "$2" "$_na_a"; then
            ADMIN_WHY="$1 cannot be shown to log in: the key given as NEW_USER_PUBKEY is not in a key file of $1 that sshd reads, as a line that gives a shell (from= and expiry-time= are not read, so such a line does not count)$_na_from"
            return 1
        fi
    done
    return 0
}

# The accounts the sudo group gives sudo to, one per line: its members, and the accounts whose primary group it is.
ssh_admin_candidates() {
    _sc_g=$(getent group sudo 2>/dev/null)
    _sc_id=$(printf '%s\n' "$_sc_g" | cut -d: -f3)
    {
        printf '%s\n' "$_sc_g" | cut -d: -f4 | tr ',' '\n'
        [ -z "$_sc_id" ] || getent passwd 2>/dev/null | awk -F: -v g="$_sc_id" '$4 == g { print $1 }'
    } | sed '/^$/d' | sort -u
}

# ssh_admins_scan: ADMINS_OK is the list of the accounts that count, ADMINS_NOT one "name: reason" line for each one that does
# not, ADMINS_N the number of accounts examined.
ssh_admins_scan() {
    ADMINS_OK=; ADMINS_NOT=; ADMINS_N=0
    for _as_c in $(ssh_admin_candidates); do
        ADMINS_N=$((ADMINS_N + 1))
        if ssh_admin_check "$_as_c"; then ADMINS_OK="$ADMINS_OK $_as_c"; else ADMINS_NOT="$ADMINS_NOT$_as_c: $ADMIN_WHY$NL"; fi
    done
    ADMINS_OK=${ADMINS_OK# }
}

# The reasons of the last scan on one line.
ssh_admins_why() {
    if [ "$ADMINS_N" -eq 0 ]; then printf 'the sudo group has no members'; return 0; fi
    printf '%s' "$ADMINS_NOT" | sed '/^$/d' | tr '\n' ';' | sed 's/;/; /g; s/; $//'
}

# Shows who counts; nothing is changed. Printed before anything is closed, so the operator sees it first.
ssh_admins_show() {
    ssh_admins_scan
    if [ -n "$ADMINS_OK" ]; then
        ok "Administrators who can log in with a key: $ADMINS_OK"
        _ss_f=note
    else
        _ss_f=warn
        if [ "$ADMINS_N" -eq 0 ]; then warn "The sudo group has no members: nobody but root can administer this server"; fi
    fi
    while IFS= read -r _ss_l; do
        [ -z "$_ss_l" ] || "$_ss_f" "not counted: $_ss_l"
    done <<EOF
$ADMINS_NOT
EOF
    [ -n "$ADMINS_OK" ] || warn "No administrator can log in with a key: root login and password login will not be closed"
    return 0
}

# ssh_refuse WHAT: stops the run because no administrator can log in (the scan has been made and shown); the message itself
# names every account that was examined and the reason it does not count.
ssh_refuse() {
    if [ "$ADMINS_N" -eq 0 ]; then
        die "Refusing to close $1. The sudo group has no members: run the user phase first (closing it now would lose access)"
    fi
    die "Refusing to close $1: no member of the sudo group can log in with a key. Examined: $(ssh_admins_why). Fix that and run the step again, or leave it open (SSH_DISABLE_ROOT=no, SSH_DISABLE_PASSWORD=no)"
}

# An administrator with sudo and keys, then closing root login and, only if asked, password login. SSH_PHASE: user (the account and
# its keys), root (the closing), all. A caller that logs in as the new account between the two phases cannot lose access.
# Safety: root login and password login are closed only when an administrator can really log in (the rules above: not just a
# member of the sudo group), the accounts that count and those that do not, with the reason, are shown before anything is
# closed, the administrator the operator names (NEW_USER) must hold the key the operator names (NEW_USER_PUBKEY), and the
# change undoes itself unless it is shown to work (ssh_close). The current session is never touched (restart keeps it).
step_ssh() {
    title "SSH: administrator account, keys, root and password login"
    _phase=$SSH_PHASE
    if [ "$_phase" != root ]; then
        warn "Do not close this session until you have checked the login of the new account"
        ask NEW_USER "Administrator account name"
        ask NEW_USER_PUBKEY "Public SSH key of the administrator"
        ask NEW_USER_PUBKEY2 "Backup public SSH key" "" optional

        _user_new=0
        if id "$NEW_USER" >/dev/null 2>&1; then
            _user_record=$(getent passwd "$NEW_USER") || die "Cannot inspect the existing account $NEW_USER"
            _user_reason=$(ordinary_uid_reason "$(printf '%s\n' "$_user_record" | cut -d: -f3)")
            [ -z "$_user_reason" ] || die "Refusing to modify $NEW_USER: $_user_reason"
            # An account this installation created in an earlier run is still its own.
            if undo_has user "$NEW_USER"; then _user_new=1; undo_user_created "$NEW_USER"; fi
        else
            # sudo asks for a password: an account without one would be an administrator who cannot administer.
            if [ -z "${NEW_USER_PASSWORD:-}" ] && [ "$NONINTERACTIVE" = 1 ]; then
                die "NEW_USER_PASSWORD is required without a terminal when the account is created (sudo needs a password): give it, or NEW_USER_PASSWORD_FILE"
            fi
            command -v sudo >/dev/null 2>&1 || apt_install sudo
            undo_has user "$NEW_USER" || undo_put user "$NEW_USER"
            undo_mkdirs "$R/home/$NEW_USER"
            adduser --disabled-password --gecos "$(undo_account_mark)" "$NEW_USER" || die "adduser failed"
            undo_user_created "$NEW_USER"
            _user_new=1
        fi
        if ! has_password "$NEW_USER"; then
            if [ "$_user_new" = 0 ]; then
                # The password of an account the installer did not create is not the installer's to set (uninstall could
                # not take it back).
                warn "$NEW_USER has no password, and the installer does not set one for an account it did not create: sudo needs it, so set it yourself (passwd $NEW_USER)"
            elif [ -n "${NEW_USER_PASSWORD:-}" ]; then
                # The password goes in through the standard input of chpasswd: never in an argument, never in the journal.
                printf '%s:%s\n' "$NEW_USER" "$NEW_USER_PASSWORD" | chpasswd || die "chpasswd failed"
                ok "password of $NEW_USER set (sudo needs it)"
            elif [ "$NONINTERACTIVE" != 1 ]; then
                log "Set the password of $NEW_USER (sudo needs it)"
                passwd "$NEW_USER" <&3 >&4 2>&1 || die "passwd failed"
            fi
        fi
        if [ "$_user_new" = 0 ] && ! printf ' %s ' "$(id -Gn "$NEW_USER" 2>/dev/null)" | grep -q ' sudo '; then
            undo_has group "$NEW_USER" || undo_put group "$NEW_USER" sudo
        fi
        usermod -aG sudo "$NEW_USER" || die "usermod failed"
        _home=$(getent passwd "$NEW_USER" | cut -d: -f6)
        [ -n "$_home" ] || die "Cannot find the home directory of $NEW_USER"
        make_dir 700 "$NEW_USER:" "$_home/.ssh"
        ssh_user_keys "$_home/.ssh/authorized_keys"
        chown "$NEW_USER:" "$_home/.ssh/authorized_keys"
        chmod 600 "$_home/.ssh/authorized_keys"
        ok "keys of $NEW_USER written ($(grep -c . "$_home/.ssh/authorized_keys") in authorized_keys)"
    fi
    # Who can administer this server? Shown before anything is closed (and, after the user phase, what is still missing).
    ssh_admins_show
    [ "$_phase" = user ] && return 0

    # Never close root login while nobody else can really log in. The question is not asked when the answer cannot be yes.
    _d=n; [ "$SSH_DISABLE_ROOT" = yes ] && _d=y
    if [ -z "$ADMINS_OK" ] && [ "$_d" = y ]; then ssh_refuse "root login"; fi
    _close_root=0
    if confirm "Close root login over SSH (PermitRootLogin no)?" "$_d"; then
        [ -n "$ADMINS_OK" ] || ssh_refuse "root login"
        _close_root=1
    fi
    # Close password login only when a key login works: otherwise access can be lost.
    _d=n; [ "$SSH_DISABLE_PASSWORD" = yes ] && _d=y
    if [ -z "$ADMINS_OK" ] && [ "$_d" = y ]; then ssh_refuse "password login"; fi
    _close_pw=0
    if confirm "Close password login (keys only)? Check a key login in another window first" "$_d"; then
        [ -n "$ADMINS_OK" ] || ssh_refuse "password login"
        _close_pw=1
    fi
    [ "$_close_root$_close_pw" = 00 ] || ssh_close "$_close_root" "$_close_pw"
}

# ssh_user_keys FILE: the key file of NEW_USER gets NEW_USER_PUBKEY (and NEW_USER_PUBKEY2) when it lacks them. The file is in a
# directory of the account, which could have put a link there: it is read and replaced by the account itself (runuser).
ssh_user_keys() {
    _suk=$(mktemp) || die "mktemp failed"
    if [ -e "$1" ] || [ -L "$1" ]; then
        runuser -u "$NEW_USER" -- cat "$1" >"$_suk" || { rm -f "$_suk"; die "Cannot read the authorized_keys of $NEW_USER"; }
    fi
    _suk0=$(cksum <"$_suk")
    grep -qxF "$NEW_USER_PUBKEY" "$_suk" || append_line "$_suk" "$NEW_USER_PUBKEY"
    if [ -n "${NEW_USER_PUBKEY2:-}" ]; then grep -qxF "$NEW_USER_PUBKEY2" "$_suk" || append_line "$_suk" "$NEW_USER_PUBKEY2"; fi
    if [ ! -f "$1" ] || [ "$(cksum <"$_suk")" != "$_suk0" ]; then
        undo_file "$1" "$NEW_USER"; undo_wrote "$1" "$(undo_sig "$_suk")"
        # shellcheck disable=SC2016
        runuser -u "$NEW_USER" -- sh -c 'umask 077; t=$(mktemp "$1.sw-new.XXXXXX") || exit 1; if cat >"$t" && mv -f "$t" "$1"; then exit 0; fi; rm -f "$t"; exit 1' sh "$1" <"$_suk" ||
            { rm -f "$_suk"; die "Could not write the authorized_keys of $NEW_USER"; }
    fi
    rm -f "$_suk"
}

# ssh_close ROOT PASSWORD (1 or 0 each): closes root login and/or password login as one change that undoes itself unless it is
# shown to work. First the evidence, before anything is written: the administrator named by NEW_USER counts (the rules above),
# for a login from where the open SSH sessions come from, and the key NEW_USER_PUBKEY, which the operator holds, gives it a
# shell. Then a rollback is armed (a systemd timer that puts the saved files back and restarts sshd after SSH_RB_SECONDS),
# the files are written, `sshd -t` must accept them and `sshd -T` must show the new values in effect and still let that
# administrator in with that key, and sshd is restarted and must be running. A fresh login and root access must be confirmed
# from a second window before the rollback is disarmed. An interrupted run leaves the timer armed.
ssh_close() {
    _cl_what="root login"; [ "$1" = 1 ] || _cl_what="password login"
    [ "$1$2" != 11 ] || _cl_what="root login and password login"
    ask NEW_USER "Administrator who must be able to log in (its key login is checked before anything is closed)"
    ask NEW_USER_PUBKEY "Public SSH key you log in with as $NEW_USER"
    ssh_named_admin "$NEW_USER" "$NEW_USER_PUBKEY" || die "Refusing to close $_cl_what: $ADMIN_WHY. Nothing was changed"
    [ "$NONINTERACTIVE" != 1 ] || die "Closing $_cl_what requires a terminal to confirm a fresh SSH login and root access. Nothing was changed in sshd"
    warn "Before proceeding, make a fresh SSH connection in another window as $NEW_USER with that key, verify that sudo id -u prints 0, and leave that session open."
    confirm "Did that login work and sudo id -u print 0 before the change?" n ||
        die "No existing login was confirmed. Nothing was changed in sshd"

    command -v systemctl >/dev/null 2>&1 || die "Refusing to close $_cl_what: systemctl is missing, so no automatic rollback can be armed. Nothing was changed"
    command -v flock >/dev/null 2>&1 || die "Refusing to close $_cl_what: flock is missing, so the change and its rollback cannot be kept apart. Nothing was changed"
    ssh_rollback_ready
    ssh_close_change "$1" "$2"
}
# ssh_rollback_ready: the lock of an SSH change is held (descriptor 8) and no rollback of an earlier change is pending or
# unfinished; what an earlier change left complete is cleaned up. Stops the run otherwise (nothing changed).
ssh_rollback_ready() {
    exec 8>>"$R$SSH_RB_LOCK" || die "Cannot open $SSH_RB_LOCK. Nothing was changed"
    flock -n 8 || die "Another SSH change or its rollback is in progress. Nothing was changed"
    # A receipt is written only after the restored service is checked and the units are removed.
    if [ -f "$R$SSH_RB_DIR.completed" ]; then
        [ "$(cat "$R$SSH_RB_DIR.completed")" = restored ] && sshd -t && ssh_service_active ||
            die "Cannot verify completed SSH rollback cleanup; the remaining state was retained"
        rm -rf "$R$SSH_RB_DIR" && rm -f "$R$SSH_RB_DIR.completed" ||
            die "Could not finish removing the completed SSH rollback snapshot"
    fi
    _cl_state=$(ssh_rb_state)
    if [ -e "$R$SSH_RB_DIR/done" ] &&
       { [ "$_cl_state" != rollback ] || [ ! -f "$R$SSH_RB_DIR/done" ]; }; then
        die "Contradictory SSH rollback completion state; the snapshot was retained for console recovery"
    fi
    if [ "$_cl_state" = keep ]; then
        ssh_rollback_cleanup || die "Could not clean up the confirmed SSH change; use the console"
    fi
    if [ "$(systemctl is-active "$SSH_RB_UNIT.timer" 2>/dev/null)" = active ] || [ "$(systemctl is-active "$SSH_RB_UNIT.service" 2>/dev/null)" = active ]; then
        die "The automatic SSH rollback of an earlier run is still pending ($SSH_RB_UNIT.timer): let it run, then start again. Nothing was changed"
    fi
    if [ "$_cl_state" = rollback ] && [ -f "$R$SSH_RB_DIR/done" ]; then
        # Never execute a legacy script to decide whether its own completion marker is valid.
        ssh_rollback_cleanup_restored || die "Could not verify or clean up the completed SSH rollback; see $LOG_FILE"
    fi
    if [ -d "$R$SSH_RB_DIR" ] && [ ! -f "$R$SSH_RB_DIR/done" ]; then
        if [ ! -e "$R$SSH_RB_DIR/claim" ] && [ ! -e "$R/etc/systemd/system/$SSH_RB_UNIT.timer" ] &&
            [ ! -e "$R/etc/systemd/system/$SSH_RB_UNIT.service" ]; then
            rm -rf "$R$SSH_RB_DIR" || die "Could not remove an unarmed SSH rollback snapshot"
            note "removed an unarmed SSH rollback snapshot"
        else
            die "An incomplete SSH rollback needs recovery from the console ($SSH_RB_DIR). Nothing was changed"
        fi
    fi
    q systemctl reset-failed "$SSH_RB_UNIT.service" "$SSH_RB_UNIT.timer"
}
# ssh_close_change ROOT PASSWORD: the change of ssh_close, with the lock held (ssh_rollback_ready).
ssh_close_change() {
    ssh_rollback_prepare || die "Could not save the SSH configuration for the rollback. Nothing was changed"
    if ! ssh_rollback_arm || ! ssh_rb_record pending; then
        ssh_rollback_cleanup || warn "Could not remove the unused rollback plan; inspect $SSH_RB_DIR from the console"
        die "Could not arm the automatic rollback. Nothing was changed in sshd"
    fi
    _cl_t0=$(date +%s)
    note "automatic rollback armed: unless this run confirms the change, the old SSH configuration comes back in $SSH_RB_SECONDS s"

    if [ "$1" = 1 ]; then
        if [ -f "$R/etc/ssh/sshd_config" ]; then
            backup_file "$R/etc/ssh/sshd_config"
            _cl_main=$(mktemp) || ssh_rollback_now norestart "mktemp failed; the change was reverted"
            if sed 's/^#*PermitRootLogin.*/PermitRootLogin no/' "$R/etc/ssh/sshd_config" >"$_cl_main" &&
               ! cmp -s "$_cl_main" "$R/etc/ssh/sshd_config"; then
                undo_write "$R/etc/ssh/sshd_config" "$_cl_main"
                replace_with "$_cl_main" "$R/etc/ssh/sshd_config" || { rm -f "$_cl_main"; ssh_rollback_now norestart "Could not write /etc/ssh/sshd_config; the change was reverted"; }
            fi
            rm -f "$_cl_main"
        fi
        # A drop-in of sshd_config.d is read first and wins over the main file.
        echo "PermitRootLogin no" | write_file "$R/etc/ssh/sshd_config.d/00-sw-hardening.conf"
    fi
    if [ "$2" = 1 ]; then
        printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\n' | write_file "$R/etc/ssh/sshd_config.d/01-sw-keys-only.conf"
    fi
    sshd -t || ssh_rollback_now norestart "sshd -t: configuration error, the change was reverted"
    _cl_why=$(ssh_effective_reason "$1" "$2")
    [ -z "$_cl_why" ] || ssh_rollback_now norestart "sshd -T: $_cl_why; the change was reverted"
    systemctl restart ssh 2>/dev/null || systemctl restart sshd || ssh_rollback_now restart "Could not restart SSH; the old configuration is back"
    ssh_service_active || ssh_rollback_now restart "sshd is not running after the restart; the old configuration is back"
    [ "$1" = 1 ] && ok "root login over SSH is closed (sessions stay open)"
    [ "$2" = 1 ] && ok "password login is closed"

    # Do not block the timer while waiting for the operator's answer.
    flock -u 8 || ssh_rollback_now restart "Could not release the SSH rollback lock"
    warn "Keep this session open. In a second window make a fresh SSH connection as $NEW_USER with that key and check that sudo id -u prints 0."
    confirm "Did the fresh login as $NEW_USER work and sudo id -u print 0? (No, or no answer in $SSH_RB_SECONDS s, undoes the change)" n \
        || ssh_rollback_now restart "Not confirmed: the old SSH configuration is back"
    ssh_rollback_disarm
}

# ssh_rollback_prepare: saves the SSH files the step may change, and writes the script that puts them back (a file that did not
# exist is removed again) and restarts sshd (not with the argument norestart). The paths are written out in full.
#
# The step and the script never act at the same time: both hold the lock SSH_RB_LOCK while they change anything (the step
# releases it before it waits for an answer). A stale job cannot act on a different generation. On confirmation the
# timer can clean up its own units but cannot restore the previous files.
ssh_rollback_prepare() {
    _rb=$R$SSH_RB_DIR
    rm -rf "$_rb" || return 1
    ( umask 077; mkdir -p "$_rb" ) || return 1
    _rb_generation=$(mktemp "$_rb/.generation.XXXXXX") || return 1
    _rb_i=0
    {
        printf '#!/bin/sh\n# Written by the Swellwright node installer (ssh step): puts the SSH configuration back as it was and restarts sshd.\n'
        printf "D='%s'\n" "$_rb"
        printf "G='%s'\nU='%s'\n" "$_rb_generation" "$R/etc/systemd/system/$SSH_RB_UNIT"
        printf "J='%s'\nS='%s'\n" "$LOG_FILE" "$R/etc/ssh"
        # From the timer (the step runs it with "claimed" while it holds the lock itself).
        printf "if [ \"\${2:-}\" != claimed ]; then\n    exec 8>>'%s' || exit 1\n    flock 8 || exit 1\n" "$R$SSH_RB_LOCK"
        cat <<'EOF'
fi
[ -f "$G" ] || exit 0
automatic=0
[ "${1:-}" != automatic ] || automatic=1
report() {
    line="$(date -u +%Y-%m-%dT%H:%M:%SZ) Automatic SSH rollback: $*"
    printf '%s\n' "$line" >&2
    (umask 077; printf '%s\n' "$line" >>"$J")
}
restore_failed() {
    if [ "$automatic" = 1 ]; then
        report "incomplete ($1); snapshot retained at $D"
    else
        printf 'SSH rollback: incomplete (%s); snapshot retained at %s\n' "$1" "$D" >&2
    fi
    exit 1
}
restored_service_active() {
    [ "$(systemctl is-active ssh 2>/dev/null)" = active ] ||
        [ "$(systemctl is-active sshd 2>/dev/null)" = active ]
}
cleanup_completed() {
    if [ -f "$U.timer" ]; then
        systemctl stop sw-ssh-rollback.timer && systemctl disable sw-ssh-rollback.timer || return 1
    fi
    rm -f "$U.timer" "$U.service" && systemctl daemon-reload && sync -f "$(dirname "$U")" || return 1
    # Keep proof of completion outside the snapshot until recursive deletion is finished.
    # If interrupted, absence of files inside the snapshot is not mistaken for an incomplete restore.
    receipt=$(mktemp "$D.completed.XXXXXX") || return 1
    if ! { printf 'restored\n' >"$receipt" && mv -fT "$receipt" "$D.completed" && sync -f "$(dirname "$D")"; }; then
        rm -f "$receipt"
        return 1
    fi
    rm -rf "$D" && rm -f "$D.completed"
}
finish_automatic() {
    # A previous run may have restored SSH but stopped during unit cleanup.
    sshd -t && restored_service_active || restore_failed "the restored service is not healthy"
    sync -f "$D" || restore_failed "could not sync completion"
    report "restored original configuration; SSH service is active" && sync -f "$J" || exit 1
    if ! cleanup_completed; then
        report "cleanup incomplete; inspect $D and $D.completed"
        exit 1
    fi
    report "cleanup complete"
}
if [ -f "$D.completed" ]; then
    if [ "$automatic" = 1 ]; then
        [ "$(cat "$D.completed")" = restored ] && sshd -t && restored_service_active ||
            restore_failed "cannot verify completed cleanup"
        if ! { rm -rf "$D" && rm -f "$D.completed"; }; then
            report "cleanup incomplete; inspect $D and $D.completed"
            exit 1
        fi
        report "cleanup complete"
    fi
    exit $?
fi
state=
if [ -e "$D/claim" ]; then state=$(cat "$D/claim") || exit 1; fi
if [ -e "$D/done" ]; then
    [ "$state" = rollback ] && [ -f "$D/done" ] ||
        restore_failed "contradictory rollback completion state"
    [ "$automatic" != 1 ] || finish_automatic
    exit $?
fi
case "$state" in
    keep|'')
        # No SSH change was armed, or it was confirmed. Never restore files in either case.
        systemctl stop sw-ssh-rollback.timer &&
            systemctl disable sw-ssh-rollback.timer &&
            rm -f "$U.timer" "$U.service" &&
            systemctl daemon-reload && rm -rf "$D"
        exit $? ;;
    pending|rollback) ;;
    *) exit 1 ;;
esac
claim=$(mktemp "$D/.claim.XXXXXX") || restore_failed "cannot stage recovery state"
trap 'rm -f "$claim"' EXIT
printf 'rollback\n' >"$claim" && mv -fT "$claim" "$D/claim" && sync -f "$D" || restore_failed "cannot persist recovery state"
ok=1
EOF
        for _rb_f in $SSH_RB_FILES; do
            _rb_i=$((_rb_i + 1))
            if [ -f "$R$_rb_f" ]; then
                cp -p "$R$_rb_f" "$_rb/$_rb_i" || return 1
                printf "cp -p '%s' '%s' || ok=0\n" "$_rb/$_rb_i" "$R$_rb_f"
            else
                printf "rm -f '%s' || ok=0\n" "$R$_rb_f"
            fi
        done
        # The UFW rules for SSH that an uninstall removes come back with the SSH configuration (fixed words, see undo_access).
        [ -z "${SSH_RB_EXTRA:-}" ] || printf '%s\n' "$SSH_RB_EXTRA"
        cat <<'EOF'
[ "$ok" = 1 ] || restore_failed "could not restore configuration files"
sshd -t || restore_failed "sshd rejected the restored configuration"
if [ "${1:-}" != norestart ]; then
    attempt=1
    while :; do
        if { systemctl restart ssh 2>/dev/null || systemctl restart sshd; } &&
            restored_service_active; then break; fi
        [ "$attempt" -lt 3 ] || restore_failed "could not restart the restored SSH service"
        attempt=$((attempt + 1))
        sleep 2
    done
fi
restored_service_active || restore_failed "the restored SSH service is not active"
sync -f "$S" || restore_failed "could not sync the restored configuration"
: >"$D/done" || restore_failed "could not record completion"
if [ "$automatic" = 1 ]; then
    finish_automatic
fi
EOF
    } >"$_rb/rollback.sh" || return 1
    return 0
}

ssh_rollback_arm() (
    # OnActiveSec starts counting when the enabled timer starts, both now and at boot.
    # OnBootSec would expire immediately when first enabled on a host already up for 300 seconds.
    write_file "$R/etc/systemd/system/$SSH_RB_UNIT.timer" <<EOF
[Unit]
Description=Deadline for Swellwright SSH hardening confirmation
[Timer]
OnActiveSec=${SSH_RB_SECONDS}s
AccuracySec=1s
RemainAfterElapse=no
[Install]
WantedBy=timers.target
EOF
    write_file "$R/etc/systemd/system/$SSH_RB_UNIT.service" <<EOF
[Unit]
Description=Restore the previous Swellwright SSH configuration
[Service]
Type=oneshot
ExecStart=/bin/sh $SSH_RB_DIR/rollback.sh automatic
EOF
    q systemctl daemon-reload &&
        q systemctl enable --now "$SSH_RB_UNIT.timer" &&
        [ "$(systemctl is-active "$SSH_RB_UNIT.timer" 2>/dev/null)" = active ] &&
        sync -f "$R/etc/systemd/system"
)

ssh_rollback_cleanup() {
    # Do not remove the script or backup if systemd did not stop or disable the timer.
    _cleanup_unit=$R/etc/systemd/system/$SSH_RB_UNIT
    if [ -f "$_cleanup_unit.timer" ]; then
        q systemctl stop "$SSH_RB_UNIT.timer" && q systemctl disable "$SSH_RB_UNIT.timer" || return 1
    elif [ "$(systemctl is-active "$SSH_RB_UNIT.timer" 2>/dev/null)" = active ]; then
        q systemctl stop "$SSH_RB_UNIT.timer" || return 1
    fi
    rm -f "$_cleanup_unit.timer" "$_cleanup_unit.service" && q systemctl daemon-reload || return 1
    if [ "${1:-}" = restored ]; then
        (
            _done_tmp=$(mktemp "$R$SSH_RB_DIR.completed.XXXXXX") || exit 1
            trap 'rm -f "$_done_tmp"' EXIT
            printf 'restored\n' >"$_done_tmp" && mv -fT "$_done_tmp" "$R$SSH_RB_DIR.completed" &&
                sync -f "$(dirname "$R$SSH_RB_DIR")"
        ) || return 1
    fi
    rm -rf "$R$SSH_RB_DIR" || return 1
    [ "${1:-}" != restored ] || rm -f "$R$SSH_RB_DIR.completed"
}

# The lock of the SSH change, taken again after the question (the timer's rollback, if it runs, finishes first).
ssh_rb_lock() { flock 8; }
ssh_rb_state() { cat "$R$SSH_RB_DIR/claim" 2>/dev/null; }
ssh_rollback_cleanup_restored() {
    [ "$(ssh_rb_state)" = rollback ] && [ -f "$R$SSH_RB_DIR/done" ] &&
        sshd -t && ssh_service_active || return 1
    note "Cleaning up a verified SSH rollback; the restored service is active"
    ssh_rollback_cleanup restored
}
ssh_rb_record() (
    _claim=$(mktemp "$R$SSH_RB_DIR/.claim.XXXXXX") || exit 1
    trap 'rm -f "$_claim"' EXIT
    printf '%s\n' "$1" >"$_claim" &&
        mv -fT "$_claim" "$R$SSH_RB_DIR/claim" &&
        sync -f "$R$SSH_RB_DIR"
)

# ssh_rollback_now MODE MESSAGE: puts the old configuration back at once (MODE restart or norestart) and stops. The timer is
# stopped only when that worked: a rollback that did not complete, or a run killed in between, leaves it as a second chance.
ssh_rollback_now() {
    ssh_rb_lock || die "Cannot lock the SSH rollback; use the console"
    { [ -d "$R$SSH_RB_DIR" ] && [ ! -f "$R$SSH_RB_DIR.completed" ]; } ||
        die "The automatic rollback plan is gone; check SSH and the journal ($LOG_FILE). The change was not confirmed"
    if [ -f "$R$SSH_RB_DIR/done" ]; then
        ssh_rollback_cleanup_restored ||
            die "$2; rollback completion could not be verified; the remaining snapshot was retained"
        # shellcheck disable=SC2086
        undo_mark_undone $SSH_RB_FILES
        die "$2 (the automatic rollback had already put the old configuration back)"
    fi
    if sh "$R$SSH_RB_DIR/rollback.sh" "$1" claimed >>"$LOG_FILE" 2>&1; then
        ssh_rollback_cleanup_restored ||
            die "$2; rollback completion or cleanup could not be verified; check the remaining state from the console"
        # shellcheck disable=SC2086
        undo_mark_undone $SSH_RB_FILES
        die "$2"
    fi
    die "$2; but the rollback did not complete: the saved files stay in $SSH_RB_DIR; check SSH from the console (journal: $LOG_FILE)"
}

# ssh_rollback_disarm: the change is kept, unless the timer's rollback came first (then that is reported).
ssh_rollback_disarm() {
    ssh_rb_lock || die "Cannot lock the SSH rollback; use the console"
    { [ -d "$R$SSH_RB_DIR" ] && [ ! -f "$R$SSH_RB_DIR.completed" ]; } ||
        die "The automatic rollback plan is gone; check SSH and the journal ($LOG_FILE). The change was not confirmed"
    # Check under the lock, even if the timer has not run yet.
    [ $(($(date +%s) - _cl_t0)) -lt "$SSH_RB_SECONDS" ] \
        || ssh_rollback_now restart "Confirmed after the $SSH_RB_SECONDS s of the rollback: the old SSH configuration is back"
    if [ -e "$R$SSH_RB_DIR/done" ]; then
        ssh_rollback_cleanup_restored ||
            die "SSH rollback completion could not be verified; the remaining snapshot was retained"
        die "The automatic rollback has already run: the old SSH configuration is back. Run the step again"
    fi
    if [ "$(ssh_rb_state)" = rollback ]; then
        die "The automatic rollback started and did not complete: the saved files stay in $SSH_RB_DIR (journal: $LOG_FILE)"
    fi
    # Commit the decision before stopping an enabled timer. A crash or reboot during cleanup cannot undo it.
    [ "$(ssh_rb_state)" = pending ] || die "Cannot confirm SSH without a pending rollback plan"
    ssh_rb_record keep || die "Could not persist the SSH confirmation; use the console"
    if ssh_rollback_cleanup; then
        ok "the change is kept (the automatic rollback is disarmed)"
    else
        warn "The SSH change is kept, but rollback cleanup is incomplete; a later timer run can clean up without restoring SSH"
    fi
    return 0
}

# ssh_effective_reason ROOT PASSWORD: why the configuration sshd would now load does not do what was asked or no longer lets the
# named administrator in (nothing when it is fine).
ssh_effective_reason() {
    _ef=$(sshd -T 2>/dev/null) || { echo "sshd -T does not accept the configuration"; return 0; }
    if [ "$1" = 1 ] && [ "$(sshd_word permitrootlogin "$_ef")" != no ]; then
        echo "PermitRootLogin is $(sshd_word permitrootlogin "$_ef") in effect, not no (another file wins)"; return 0
    fi
    if [ "$2" = 1 ]; then
        [ "$(sshd_word passwordauthentication "$_ef")" = no ] || { echo "PasswordAuthentication is still on in effect (another file wins)"; return 0; }
        _ef_kb=$(sshd_word kbdinteractiveauthentication "$_ef")
        [ -z "$_ef_kb" ] || [ "$_ef_kb" = no ] || { echo "KbdInteractiveAuthentication is still on in effect (another file wins)"; return 0; }
    fi
    # A Match block may set these again for some connections; the installer does not try to read every case: it refuses.
    _ef_k=; [ "$1" = 1 ] && _ef_k=permitrootlogin
    # ChallengeResponseAuthentication is the older name of KbdInteractiveAuthentication; sshd still reads it.
    [ "$2" = 1 ] && _ef_k="$_ef_k passwordauthentication kbdinteractiveauthentication challengeresponseauthentication"
    # An Include other than the stock sshd_config.d/*.conf, or one inside a Match block, is a file this scan does not read.
    _ef_m=$(for _ef_f in "$R/etc/ssh/sshd_config" "$R"/etc/ssh/sshd_config.d/*.conf; do [ -f "$_ef_f" ] && awk -v f="$(rp "$_ef_f")" -v keys=" $_ef_k " '
        tolower($1) == "match" { m = 1 }
        tolower($1) == "include" && (m || NF != 2 || $2 != "/etc/ssh/sshd_config.d/*.conf") { print f ": " $0 " (an Include this check does not read)"; exit }
        m && index(keys, " " tolower($1) " ") && tolower($2) != "no" { print f ": " $1 " " $2; exit }' "$_ef_f"; done | head -n 1)
    [ -z "$_ef_m" ] || { echo "a Match block or an Include could set the login methods again (${_ef_m}); resolve it by hand"; return 0; }
    # The values in effect for a root login and a login of the administrator from where the sessions come from.
    _ef_o=$(ssh_origins) || { echo "could not read open SSH sessions"; return 0; }
    [ -n "$_ef_o" ] || _ef_o=127.0.0.1
    for _ef_a in $_ef_o; do
        _ef_h=$_ef_a; [ "$_ef_a" != 127.0.0.1 ] || _ef_h=localhost
        for _ef_u in root "$NEW_USER"; do
            _ef_c=$(sshd -T -C "user=$_ef_u,host=$_ef_h,addr=$_ef_a" 2>/dev/null) || { echo "sshd -T -C does not accept the configuration"; return 0; }
            if [ "$1" = 1 ] && [ "$_ef_u" = root ] && [ "$(sshd_word permitrootlogin "$_ef_c")" != no ]; then
                echo "PermitRootLogin is $(sshd_word permitrootlogin "$_ef_c") for root from $_ef_a"; return 0
            fi
            if [ "$2" = 1 ] && [ "$(sshd_word passwordauthentication "$_ef_c")" != no ]; then
                echo "PasswordAuthentication is still on for $_ef_u from $_ef_a"; return 0
            fi
            _ef_kb=$(sshd_word kbdinteractiveauthentication "$_ef_c")
            if [ "$2" = 1 ] && [ -n "$_ef_kb" ] && [ "$_ef_kb" != no ]; then
                echo "KbdInteractiveAuthentication is still on for $_ef_u from $_ef_a"; return 0
            fi
        done
    done
    ssh_named_admin "$NEW_USER" "$NEW_USER_PUBKEY" || echo "with the new configuration, $ADMIN_WHY"
    return 0
}

ssh_service_active() {
    [ "$(systemctl is-active ssh 2>/dev/null)" = active ] || [ "$(systemctl is-active sshd 2>/dev/null)" = active ]
}

# ---------------------------------------------------------------- rename

# Renaming the node on this server: host name, /etc/hosts, nginx (server_name), HAProxy (SNI), the saved parameters. The panel,
# DNS and clients are not touched here. NODE_DOMAIN is the new domain, RENAME_FROM the old one (default: the saved one),
# RENAME_ALIAS the names that stay valid beside the new one until clients have it: run the step again without
# RENAME_ALIAS to remove them.
step_rename() {
    title "Rename the node"
    _new=${NODE_DOMAIN:-}
    v_domain "$_new" || die "NODE_DOMAIN: the new domain is required"
    _from=${RENAME_FROM:-}
    [ -n "$_from" ] || _from=$(conf_get NODE_DOMAIN)
    [ -n "$_from" ] || die "RENAME_FROM: the former domain is unknown (no $CONF_FILE)"
    v_domain "$_from" || die "RENAME_FROM is not a valid domain"
    _alias=${RENAME_ALIAS:-}
    _names="$_new${_alias:+ $_alias}"
    for _f in "$R/etc/nginx/conf.d/default.conf" "$R/etc/nginx/conf.d/selfsni.conf" "$R/etc/haproxy/haproxy.cfg"; do
        [ -f "$_f" ] || die "Missing ${_f#"$R"}: renaming works on the configuration this installer writes"
    done
    for _f in "$R/etc/nginx/conf.d/default.conf" "$R/etc/nginx/conf.d/selfsni.conf"; do
        [ "$(grep -c '^[[:space:]]*server_name[[:space:]]' "$_f")" = 1 ] || die "${_f#"$R"}: exactly one server_name line is expected"
    done
    [ "$(grep -c 'use_backend xray_vless if { req_ssl_sni -i ' "$R/etc/haproxy/haproxy.cfg")" = 1 ] || die "haproxy.cfg: the use_backend xray_vless ... req_ssl_sni line is not there"
    kv "Was" "$_from"
    kv "Now" "$_names"

    _rn_ngx=$(files_sig "$R/etc/nginx/conf.d/default.conf" "$R/etc/nginx/conf.d/selfsni.conf")
    _rn_hap=$(files_sig "$R/etc/haproxy/haproxy.cfg")
    config_begin nginx && config_begin haproxy || die "Cannot write $PENDING_DIR"
    with_config_backup rename_write_config "$R/etc/nginx/conf.d/default.conf" \
        "$R/etc/nginx/conf.d/selfsni.conf" "$R/etc/haproxy/haproxy.cfg" ||
        die "The rename configuration was not applied"

    undo_hostname "$_new"
    hostname_set "$_new" || die "hostnamectl failed"
    _short=${_new%%.*}; _fshort=${_from%%.*}
    if awk -v of="$_from" '{ for (i = 2; i <= NF; i++) if ($i == of) f = 1 } END { exit !f }' "$R/etc/hosts" 2>/dev/null; then
        _tmp=$(mktemp) || die "mktemp failed"
        awk -v of="$_from" -v nf="$_new" -v os="$_fshort" -v ns="$_short" '
            { hit = 0; for (i = 2; i <= NF; i++) if ($i == of) hit = 1
              if (hit) for (i = 2; i <= NF; i++) { if ($i == of) $i = nf; else if ($i == os) $i = ns }
              print }' "$R/etc/hosts" >"$_tmp" || die "awk failed"
        if cmp -s "$_tmp" "$R/etc/hosts"; then
            note "/etc/hosts already has $_new"
            rm -f "$_tmp"
        else
            hosts_write "$_tmp"
            ok "/etc/hosts: $_from -> $_new"
        fi
    elif [ -n "${NODE_IP:-}" ]; then
        hosts_append "$NODE_IP $_new $_short"
        ok "added to /etc/hosts: $NODE_IP $_new $_short"
    fi

    # Only a changed configuration is reloaded, and never by a restart, which would cut every connection of the node.
    q service_apply nginx "$(sig_changed "$_rn_ngx" "$R/etc/nginx/conf.d/default.conf" "$R/etc/nginx/conf.d/selfsni.conf")" reload ||
        die "nginx did not reload its configuration"
    q service_apply haproxy "$(sig_changed "$_rn_hap" "$R/etc/haproxy/haproxy.cfg")" reload ||
        die "haproxy did not reload its configuration"
    ok "nginx and HAProxy run the configuration (a change is reloaded: connections are not cut)"
    NODE_DOMAIN=$_new
    save_conf
    kv "hostname" "$(hostname)"
    kv "Names in nginx and HAProxy" "$_names"
    [ -z "$_alias" ] || warn "The alias ($_alias) stays until clients have the new name: remove it by running this step again without RENAME_ALIAS"
    return 0
}

rename_write_config() {
    for _rename_file in "$R/etc/nginx/conf.d/default.conf" "$R/etc/nginx/conf.d/selfsni.conf"; do
        edit_if_changed "$_rename_file" "s/^\\([[:space:]]*server_name\\)[[:space:]].*;/\\1 $_names;/" ||
            die "Could not update ${_rename_file#"$R"}"
    done
    edit_if_changed "$R/etc/haproxy/haproxy.cfg" "s/^\\([[:space:]]*use_backend xray_vless if { req_ssl_sni -i \\)[^}]*}/\\1$_names }/" ||
        die "Could not update HAProxy"
    _o=$(nginx -t 2>&1) || { printf '%s\n' "$_o" | dimcat; die "nginx -t: configuration error"; }
    _o=$(haproxy -c -f "$R/etc/haproxy/haproxy.cfg" 2>&1) || { printf '%s\n' "$_o" | dimcat; die "haproxy -c: configuration error"; }
    ok "nginx -t and haproxy -c: the configurations are valid"
}

# A menu item: asks for the new domain and for keeping the old one as an alias (runs in a subshell of run_step).
rename_menu() {
    _cur=${NODE_DOMAIN:-}
    [ -n "$_cur" ] || _cur=$(conf_get NODE_DOMAIN)
    RENAME_FROM=$_cur
    NODE_DOMAIN=
    ask NODE_DOMAIN "New domain of the node (now: ${_cur:-not set})"
    prompt_q "Keep the old name as an alias until clients have the new one? [y/N]: "
    IFS= read -r _x <&3 || _x=
    case "$_x" in y|Y|yes) RENAME_ALIAS=$_cur ;; *) RENAME_ALIAS= ;; esac
    step_rename
}

# ---------------------------------------------------------------- full installation

phase_name() {
    case "$1" in
        base) echo "Base packages and upgrade" ;;
        system) echo "System tuning: BBR, journald, NTP" ;;
        hostname) echo "Host name and /etc/hosts" ;;
        firewall) echo "Firewall (UFW)" ;;
        fail2ban) echo "fail2ban for SSH" ;;
        docker) echo "Docker" ;;
        apiacl) echo "Node API port: panel only" ;;
        certsync) echo "Certificate receiver" ;;
        nginx) echo "nginx: SelfSNI and default site" ;;
        haproxy) echo "HAProxy" ;;
        node) echo "Remnawave node (container)" ;;
        verify) echo "Verify the node" ;;
        *) echo "$1" ;;
    esac
}

todo()  { printf '  %s%s%s %s%s.%s %s\n' "$C_Y" "$S_BOX" "$C_0" "$C_B" "$1" "$C_0" "$2"; }
todoc() { printf '       %s%s%s\n' "$C_GR" "$*" "$C_0"; }

checklist_redeploy() {
    todo 0 "DNS: A record $NODE_DOMAIN -> $NODE_IP (when the address of the server changed; wait for the TTL)."
    todo 1 "Panel: open the existing node. Do not create a node, a profile or hosts: the keys of the profile stay, clients are not affected."
    todoc "If the node is stored by address, set it to $NODE_IP. The SECRET_KEY is the one of this node."
    todo 2 "Hosts that carry the address of this node: set them to $NODE_IP when the address changed."
    todo 3 "Certificates: the SSH host key of this server changed. Remove the old key from the known_hosts of whatever delivers certificates, then deliver the certificate."
    todo 4 "Wait until the node is online in the panel."
    todo 5 "SSH: the ssh action (administrator, two keys, root login closed). The API port $NODE_PORT is open for $PANEL_ALLOW_IP only."
    todo 6 "Check: the verify action."
}

checklist_new() {
    todo 0 "DNS: A record $NODE_DOMAIN -> $NODE_IP (replace the old address when the server was replaced)."
    todo 1 "Panel: the node uses address $NODE_IP and port $NODE_PORT; give it a config profile."
    todo 2 "In the REALITY settings of its inbound: target \"$NGINX_SOCK\", xver 1, serverNames [\"$NODE_DOMAIN\"] (what the SelfSNI site expects)."
    todoc "Adding an inbound to a profile, or any change of a shared profile, restarts Xray on every node that uses it: pick a quiet time."
    todo 3 "Hosts for clients: address $NODE_IP (or the domain), SNI $NODE_DOMAIN, port 443."
    todo 4 "Certificate: deliver $CERT_FILE and $KEY_FILE for $NODE_DOMAIN to $CERT_DIR (the certsync step prepared the receiver); nginx reloads on its own."
    todo 5 "SSH: the ssh action (not part of full: it needs a key and a password). Without it root login stays open."
    todo 6 "The API port $NODE_PORT is open for $PANEL_ALLOW_IP only. If the address of the panel changes, run the apiacl step again."
    todo 7 "The node container runs with SNI_VERIFICATION=true: if the node stays offline in the panel, check that first."
    todo 8 "The image tag is pinned ($NODE_IMAGE_TAG). To update: set NODE_IMAGE_TAG and rerun the node step at the same port; do not start the node with Compose."
}

final_report() {  # final_report RESULT_FILE TOTAL_SECONDS
    _rf=$1; _tt=$2
    printf '\n'
    bx_top
    if [ "$INSTALL_MODE" = redeploy ]; then bx_row "Node redeployment: result" "$C_B$C_W"; else bx_row "Node installation: result" "$C_B$C_W"; fi
    bx_bot
    _failed=0
    while IFS='|' read -r _ph _rc _dt; do
        [ -n "$_ph" ] || continue
        _nm=$(phase_name "$_ph")
        _pad=$((40 - $(ulen "$_nm"))); [ "$_pad" -lt 1 ] && _pad=1
        if [ "$_rc" -eq 0 ]; then _ic="$C_G$S_OK$C_0"
        elif [ "$_ph" = verify ]; then _ic="$C_Y$S_WARN$C_0"
        else _ic="$C_R$S_ERR$C_0"; _failed=1; fi
        printf '  %s  %s%s%s%s%s\n' "$_ic" "$_nm" "$(rep ' ' "$_pad")" "$C_GR" "$(fmt_dur "$_dt")" "$C_0"
    done <"$_rf"
    if [ "$_failed" -eq 1 ]; then
        printf '\n'
        warn "The installation stopped at an error. Details above and in the journal $LOG_FILE"
        warn "Fix the cause and run the step again (or full again: the steps are idempotent)."
        return 1
    fi
    printf '\n'
    kv "Node domain" "$NODE_DOMAIN"
    kv "Public IP" "$NODE_IP"
    kv "Node API port" "$NODE_PORT (only for $PANEL_ALLOW_IP)"
    kv "Node image" "remnawave/node:$NODE_IMAGE_TAG"
    kv "Time" "$(fmt_dur "$_tt")"
    kv "Journal" "$LOG_FILE"
    if [ -s "${VERIFY_STAT:-}" ]; then
        read -r _vo _vw _vf <"$VERIFY_STAT"
        kv "Checks" "ok $_vo, warnings $_vw, failures $_vf"
    fi
    printf '\n%s%s What is left to do%s\n' "$C_B$C_Y" "$S_ARROW" "$C_0"
    if [ "$INSTALL_MODE" = redeploy ]; then checklist_redeploy; else checklist_new; fi
    printf '\n'
    reboot_hint
    return 0
}

step_full() {
    banner
    if [ "$INSTALL_MODE" = redeploy ]; then title "Redeploy an existing node"; else title "Full installation of a new node"; fi
    ask_domain; ask_node_ip; ask_node_port; ask_ssh_port; ask_panel_ip; ask_certsync_pubkey optional
    # An interrupted package run (an installation of Docker itself, say) can leave Docker stopped, which the node check refuses:
    # it is finished after the confirmation, and the node is checked then.
    _full_dpkg=0
    # Also a Docker start that a repair still owes (a run killed between the repair and that start, docker_after_hold).
    if dpkg_unfinished || [ -e "$DOCKER_START_MARK" ]; then _full_dpkg=1; note "An interrupted package installation is finished first (dpkg --configure -a, then the start of Docker it needs), after the confirmation"
    elif docker_held_owed; then _full_dpkg=1; note "Docker was stopped by the uninstall of the earlier installation: it is started again after the confirmation, once what it would start is known to be safe"
    else node_port_guard; fi
    ask_secret
    _full_panel=$(confirmed_panel)
    _phases=
    for _ph in $PHASES; do
        if [ "$_ph" = certsync ] && [ -z "${CERTSYNC_PUBKEY:-}" ]; then
            note "No CERTSYNC_PUBKEY: the certificate receiver is skipped (certificates must reach $CERT_DIR some other way)"
            continue
        fi
        _phases="$_phases $_ph"
    done
    step_preflight || warn "The preflight checks found problems (see above)"
    _n=0; for _ph in $_phases; do _n=$((_n + 1)); done
    confirm "Start the installation ($_n steps)?" y || { warn "Cancelled"; return 0; }
    if [ "$_full_dpkg" = 1 ]; then DOCKER_RESUME=1; apt_ready; node_port_guard; fi
    # Package upgrades can restart Docker: a node that Docker would restart by itself loses that policy first (it keeps running
    # only behind a verified ACL).
    node_safe_for_packages
    save_conf full
    _rf=$(mktemp) || die "mktemp failed"
    VERIFY_STAT=$(mktemp) || die "mktemp failed"
    _t_all=$(date +%s)
    STEP_TOTAL=$_n; STEP_N=0
    # A signal ends the run after the step that is running has dealt with it (the node step brings a replaced node back).
    _full_stop=0
    trap '_full_stop=1' HUP INT TERM
    for _ph in $_phases; do
        if [ "$_full_stop" = 1 ]; then warn "Interrupted by a signal: the remaining steps were not run"; break; fi
        STEP_N=$((STEP_N + 1))
        _t0=$(date +%s)
        (
            if [ "$_ph" = firewall ] && [ -n "$_full_panel" ] &&
               [ "$(panel_set "$PANEL_ALLOW_IP")" != "$(panel_set "$_full_panel")" ]; then
                PANEL_ALLOW_IP=$_full_panel
                DEFER_PANEL_UFW=1
            fi
            "step_$_ph"
        ); _rc=$?
        printf '%s|%s|%s\n' "$_ph" "$_rc" "$(($(date +%s) - _t0))" >>"$_rf"
        if [ "$_rc" -ne 0 ] && [ "$_ph" != verify ]; then break; fi
    done
    trap - HUP INT TERM
    STEP_TOTAL=; STEP_N=0
    final_report "$_rf" "$(($(date +%s) - _t_all))"
    _frc=$?
    [ "$_full_stop" = 0 ] || [ "$_frc" != 0 ] || _frc=1
    rm -f "$_rf" "$VERIFY_STAT"
    return "$_frc"
}

# ---------------------------------------------------------------- uninstall

# uninstall --plan says what uninstall --apply would do and changes nothing (no journal, no lock, no secret is read, a stopped
# Docker stays stopped). uninstall --apply does it under the lock of the installer, in this order: the node (no start at boot,
# its guard unit stopped and removed, its container and network removed by their recorded identity), and only once no path is
# left that could start it again, the ACL of its API port; the web services, the system settings, Docker; then the access (SSH
# and UFW, under a rollback timer that brings the access back unless a new login proves it); then the accounts, files and
# directories of the installation. Every resource is compared with the record: as before the installation, done; as the
# installer wrote it, put back; anything else stays and is named (the result is then partial). The same command goes on with
# an uninstall that was interrupted, and does nothing after one that finished. Exit codes: 0 restored (or nothing to do),
# 1 refused or stopped (what was done stays done, the record stays), 3 a new login has to prove the access, 4 partial (what
# stays is listed).
UNINSTALL_MODE=
ACCESS_CONFIRMED=0
UNDO_RUN=plan
UNDO_LEFT=
UNDO_SEEN=
UNDO_DONE=0
UNDO_BLOCK=
UNDO_NODE_GONE=0
UNDO_ACCESS_KEPT=0
UNDO_HOMES_GONE=

# undo_left TEXT: something of the installation stays (the result is partial).
undo_left() {
    UNDO_LEFT="$UNDO_LEFT$1$NL"
    if [ "$UNDO_RUN" = plan ]; then printf '   %s%s stays: %s%s\n' "$C_Y" "$S_WARN" "$1" "$C_0"; else warn "stays: $1"; fi
}
# undo_keep TEXT: what uninstall leaves on purpose (not the installation's, or a declared exception).
undo_keep() { printf '   %s%s %s%s\n' "$C_GR" "$S_RING" "$1" "$C_0"; logf "KEEP $1"; }
# undo_block TEXT: --apply cannot go on (--plan says so; --apply stops here, the record stays for the next run).
undo_block() {
    UNDO_BLOCK=$1
    [ "$UNDO_RUN" = plan ] || die "$1. Nothing more was changed; run uninstall --apply again once that is resolved"
    printf '   %s%s blocks: %s%s\n' "$C_R" "$S_ERR" "$1" "$C_0"
}
# undo_do TEXT COMMAND...: --plan says it, --apply does it (the output goes to the journal).
undo_do() {
    _udt=$1; shift
    UNDO_DONE=$((UNDO_DONE + 1))
    if [ "$UNDO_RUN" = plan ]; then printf '   %s%s%s %s\n' "$C_C" "$S_ARROW" "$C_0" "$_udt"; return 0; fi
    if q "$@"; then ok "$_udt"; return 0; fi
    undo_left "$_udt: failed (journal: $LOG_FILE)"
    return 1
}
# undo_put_note FILE TEXT: a small file of the uninstall in the record directory, renamed into place and synced.
undo_put_note() {
    _unp=$(umask 077; mktemp "$UNDO_DIR/.note.XXXXXX") || return 1
    if printf '%s\n' "$2" >"$_unp" && mv -fT "$_unp" "$1" && sync -f "$UNDO_DIR"; then return 0; fi
    rm -f "$_unp"; return 1
}
ufw_active() { LC_ALL=C ufw status 2>/dev/null | grep -q '^Status: active'; }
# ufw_state: active, inactive, or unknown when ufw status fails or says neither (an error is no proof that UFW is off).
ufw_state() {
    _ufs=$(LC_ALL=C ufw status 2>/dev/null) || { echo unknown; return 0; }
    case $(printf '%s\n' "$_ufs" | sed -n 's/^Status: //p' | head -n 1) in active) echo active ;; inactive) echo inactive ;; *) echo unknown ;; esac
}
conf_word() { sed -n "s/^$1='\\([0-9A-Za-z.:-]*\\)'\$/\\1/p" "$CONF_FILE" 2>/dev/null | head -n 1; }

# undo_rm FILE USER / undo_restore FILE COPY MODE UID:GID USER: a file of the installation goes, one from before comes back (as
# USER in a directory of that account, through a copy renamed over it).
undo_rm() { if [ "$2" != - ]; then runuser -u "$2" -- rm -f "$1"; else rm -f "$1"; fi; }
undo_restore() {
    if [ "$5" != - ]; then
        # shellcheck disable=SC2016
        runuser -u "$5" -- sh -c 'umask 077; t=$(mktemp "$1.sw-undo.XXXXXX") || exit 1; if cat >"$t" && chmod "$2" "$t" && mv -f "$t" "$1"; then exit 0; fi; rm -f "$t"; exit 1' sh "$1" "$3" <"$2"
        return
    fi
    _urt=$(mktemp "$(dirname "$1")/.$(basename "$1").sw-undo.XXXXXX") || return 1
    if cp "$2" "$_urt" && chmod "$3" "$_urt" && chown "$4" "$_urt" && mv -fT "$_urt" "$1"; then
        if [ "$1" = "$R/etc/hostname" ]; then
            # The running name goes back too (hostnamectl gave both).
            _urh=$(head -n 1 "$2")
            case $_urh in ''|*[!A-Za-z0-9.-]*) ;; *) hostnamectl set-hostname --transient "$_urh" || return 1 ;; esac
        fi
        return 0
    fi
    rm -f "$_urt"; return 1
}

# undo_before PATH: sets UB_SIG (the content before the installation: absent or a checksum) and UB_USER, UB_COPY, UB_MODE,
# UB_OWNER. Fails for a record it cannot read.
undo_before() {
    _ubr=$(undo_pre "$1"); _ubr=${_ubr#"$1 "}
    UB_COPY=; UB_MODE=; UB_OWNER=; UB_SIG=; UB_USER=-
    # shellcheck disable=SC2086
    set -- $_ubr
    case ${1:-} in
        absent) UB_SIG=absent; UB_USER=${2:--} ;;
        data) UB_COPY=$UNDO_DATA/$2; UB_MODE=$3; UB_OWNER=$4:$5; UB_USER=${6:--}
              [ -f "$UB_COPY" ] || return 1
              UB_SIG=$(cksum <"$UB_COPY" | tr ' ' _) ;;
        *) return 1 ;;
    esac
}
# undo_fate PATH: sets UF, what uninstall does with a file the installer wrote: done (it is as before), back (put it back), keep
# (somebody else changed it after the installer), or bad (the record cannot be read); UF_NOW: its content now, and the UB_*
# of undo_before. Runs in the shell that uses them (never in a command substitution).
undo_fate() {
    if ! undo_before "$1"; then UF=bad; return 0; fi
    UF_NOW=$(undo_sig "$R$1" "$UB_USER" 2>/dev/null) || UF_NOW=unknown
    if [ "$UF_NOW" = "$UB_SIG" ]; then UF='done'
    elif undo_known "$1" "$UF_NOW"; then UF=back
    else UF=keep; fi
}
# undo_key_used KEYRING: an apt source that stays after uninstall names the keyring (it is then not removed).
undo_key_used() {
    for _ukf in "$R/etc/apt/sources.list" "$R"/etc/apt/sources.list.d/*; do
        [ -f "$_ukf" ] && grep -qF -- "$1" "$_ukf" 2>/dev/null || continue
        _ukp=${_ukf#"$R"}
        if undo_has after "$_ukp"; then
            undo_fate "$_ukp"
            [ "$UF" = back ] && [ "$UB_SIG" = absent ] && continue
        fi
        return 0
    done
    return 1
}

# undo_file_back PATH: one file the installer wrote, put back as it was before the installation.
undo_file_back() {
    _ub=$1
    case " $UNDO_SEEN " in *" $_ub "*) return 0 ;; esac
    UNDO_SEEN="$UNDO_SEEN $_ub"
    undo_has after "$_ub" || return 0
    # The units of the SSH rollback belong to it (it removes them itself; what stays is named at the end).
    case $_ub in /etc/systemd/system/"$SSH_RB_UNIT".*) return 0 ;; /etc/hosts) undo_hosts_back; return 0 ;; esac
    undo_fate "$_ub"
    case $UF in
        done) return 0 ;;
        bad) undo_left "$_ub: its record from before the installation cannot be read"; return 0 ;;
        keep)
            case $_ub in
                "$CERT_DIR"/*) undo_keep "$_ub: delivered, not the installer's" ;;
                *) undo_left "$_ub: changed by something else after the installation had written it (kept as it is)" ;;
            esac
            return 0 ;;
    esac
    if [ "$UB_SIG" = absent ]; then
        case $_ub in
            /usr/share/keyrings/*|/etc/apt/keyrings/*|/etc/apt/trusted.gpg.d/*)
                if undo_key_used "$_ub"; then undo_keep "$_ub: an apt source that is not the installer's uses it (kept)"; return 0; fi
                undo_fate "$_ub" ;;
        esac
        undo_do "remove $_ub" undo_rm "$R$_ub" "$UB_USER" || return 0
    else
        undo_do "put back $_ub as it was before the installation" undo_restore "$R$_ub" "$UB_COPY" "$UB_MODE" "$UB_OWNER" "$UB_USER" || return 0
    fi
    [ "$UNDO_RUN" = plan ] || [ "$(undo_sig "$R$_ub" "$UB_USER" 2>/dev/null)" = "$UB_SIG" ] ||
        undo_left "$_ub: not as before the installation after it was put back"
}
# undo_files PATTERN...: undo_file_back for each file the installer wrote whose path matches one of the shell patterns, the
# file written last first.
undo_files() {
    _ufl=$(undo_lines after | awk '!s[$1]++ { print $1 }' | undo_reverse)
    for _uff in $_ufl; do
        for _ufpat in "$@"; do
            # shellcheck disable=SC2254
            case $_uff in $_ufpat) undo_file_back "$_uff"; break ;; esac
        done
    done
}

# undo_hosts_back: /etc/hosts as before the installation. Unchanged since the installer wrote it: the copy from before comes back
# whole. Changed by something else as well: only the lines the installer changed go back (newest first), the rest stays as it is;
# a line of the installer that is gone and not as before is a conflict (the file then stays).
undo_hosts_back() {
    undo_fate /etc/hosts
    case $UF in
        done) return 0 ;;
        bad) undo_left "/etc/hosts: its record from before the installation cannot be read"; return 0 ;;
        back)
            if [ "$UB_SIG" = absent ]; then undo_do "remove /etc/hosts" undo_rm "$R/etc/hosts" - || return 0
            else undo_do "put back /etc/hosts as it was before the installation" undo_restore "$R/etc/hosts" "$UB_COPY" "$UB_MODE" "$UB_OWNER" - || return 0; fi
            return 0 ;;
    esac
    _uhl=
    for _uhn in $(undo_lines hostsedit); do
        [ -f "$UNDO_DATA/$_uhn" ] || { undo_left "/etc/hosts: a record of its lines cannot be read"; return 0; }
        _uhl="$_uhl $UNDO_DATA/$_uhn"
    done
    # shellcheck disable=SC2086
    if ! _uho=$(undo_hosts_reverse $_uhl); then
        undo_left "/etc/hosts: a line the installation changed was changed again by something else (kept as it is)"
        return 0
    fi
    [ "$_uho" != "$(cat "$R/etc/hosts" 2>/dev/null)" ] || return 0
    undo_do "/etc/hosts: only the lines the installation changed go back (the file was changed by something else as well)" \
        undo_hosts_write "$_uho"
}
# undo_hosts_reverse EDIT...: /etc/hosts with the edits (oldest first) taken back, newest first; fails on a conflict.
undo_hosts_reverse() {
    [ "$#" -gt 0 ] || { cat "$R/etc/hosts"; return; }
    awk -v cur="$R/etc/hosts" 'BEGIN { while ((getline l < cur) > 0) L[++n] = l }
        FNR == 1 { f++ }
        { E[f, ++c[f]] = $0 }
        END {
            for (k = f; k >= 1; k--) for (i = c[k]; i >= 1; i--) {
                if (substr(E[k, i], 1, 1) != "+") exit 3
                nw = substr(E[k, i], 2); had = 0
                if (i > 1 && substr(E[k, i - 1], 1, 1) == "-") { od = substr(E[k, i - 1], 2); had = 1; i-- }
                hit = 0; for (j = 1; j <= n; j++) if (!D[j] && L[j] == nw) { hit = j; break }
                if (hit) { if (had) L[hit] = od; else D[hit] = 1; continue }
                if (had) { back = 0; for (j = 1; j <= n; j++) if (!D[j] && L[j] == od) back = 1; if (!back) exit 3 }
            }
            for (j = 1; j <= n; j++) if (!D[j]) print L[j]
        }' "$@"
}
undo_hosts_write() {
    _uhw=$(mktemp "$R/etc/.hosts.sw-undo.XXXXXX") || return 1
    if printf '%s\n' "$1" >"$_uhw" && chmod "$(stat -c %a "$R/etc/hosts")" "$_uhw" && mv -fT "$_uhw" "$R/etc/hosts"; then return 0; fi
    rm -f "$_uhw"; return 1
}

# undo_unit_back UNIT [reload|restart [CHECK]]: the unit as it was before the installation. One the installation brought (its
# package stays, or its unit file went) neither runs nor starts at boot. reload or restart: its configuration was put back, and
# a running unit takes it (after CHECK, a command that must accept the configuration; a reload must be shown to be taken).
undo_unit_back() {
    _uun=$1; _uuh=${2:-}; _uuc=${3:-}
    _uur=$(undo_unit_pre "$_uun"); [ -n "$_uur" ] || return 0
    # A service is the installation's business only when its step ran: the state it had before is no proof of that (one
    # installed later for something else is not touched).
    case $_uun in
        nginx.service) _uus=nginx ;; haproxy.service) _uus=haproxy ;; fail2ban.service) _uus=fail2ban ;;
        docker.service|docker.socket|containerd.service) _uus=docker ;; *) _uus= ;;
    esac
    if [ -n "$_uus" ] && ! undo_has step "$_uus"; then
        undo_keep "$_uun: the installation did not set it up (its step $_uus did not run): not touched"
        return 0
    fi
    # shellcheck disable=SC2086
    set -- $_uur; _uul0=${2:--}; _uue0=${3:--}; _uua0=${4:--}
    # shellcheck disable=SC2046
    set -- $(undo_unit_now "$_uun"); _uul=$1; _uue=$2; _uua=$3
    if [ "$_uul0" != loaded ]; then
        [ "$_uul" = loaded ] || return 0
        ! undo_web_serving "$_uun" "$_uua" || return 0
        [ "$_uue" != enabled ] || { undo_do "$_uun: no start at boot (it was not there before the installation)" systemctl disable "$_uun" && undo_held_note "$_uun"; }
        case $_uua in active|activating|reloading) undo_plan_frees "$_uun"; undo_do "stop $_uun (it was not there before the installation)" systemctl stop "$_uun" && undo_held_note "$_uun" ;; esac
    else
        # A restore that stops or disables the service (it was there before, stopped or not starting at boot) must not stop
        # what serves configuration of somebody else either.
        if { [ "$_uua0" != active ] && case $_uua in active|activating|reloading) true ;; *) false ;; esac; } ||
           { [ "$_uue0" = disabled ] && [ "$_uue" = enabled ]; }; then
            ! undo_web_serving "$_uun" "$_uua" || return 0
        fi
        case $_uue0:$_uue in
            enabled:enabled|disabled:disabled|disabled:-|*:static|static:*|-:*|*:-) ;;
            enabled:*) undo_do "$_uun: start at boot again" systemctl enable "$_uun" ;;
            disabled:enabled) undo_do "$_uun: no start at boot again" systemctl disable "$_uun" && undo_held_note "$_uun" ;;
        esac
        if [ "$_uua0" = active ]; then
            if [ "$_uua" != active ]; then
                undo_do "start $_uun again" systemctl start "$_uun"
            elif [ -n "$_uuh" ]; then
                if [ -n "$_uuc" ] && [ "$UNDO_RUN" = apply ] && ! q "$_uuc"; then
                    undo_left "$_uun: the configuration from before the installation is refused ($_uuc): it was not applied"
                elif [ "$_uuh" = reload ]; then
                    undo_do "reload $_uun (it takes the configuration from before the installation)" reload_checked "${_uun%.service}"
                else
                    undo_do "restart $_uun (it takes the configuration from before the installation)" systemctl restart "$_uun"
                fi
            fi
        else
            case $_uua in active|activating) undo_plan_frees "$_uun"; undo_do "stop $_uun again" systemctl stop "$_uun" && undo_held_note "$_uun" ;; esac
        fi
    fi
    [ "$UNDO_RUN" = plan ] || undo_unit_ok "$_uun" || undo_left "$_uun: not as before the installation (systemctl status $_uun)"
}
# undo_web_serving UNIT ACTIVE: nginx or HAProxy, which the restore would stop or disable, also serves configuration of somebody
# else: only the installer's files went, the service takes that (a checked reload) and keeps running and starting at boot (0);
# when the two cannot be told apart it is not stopped either (0, partial). 1: nothing of somebody else, the restore goes on.
undo_web_serving() {
    case $1 in nginx.service|haproxy.service) ;; *) return 1 ;; esac
    _uuw=$(undo_web_foreign "${1%.service}")
    case $_uuw in
        '') return 1 ;;
        unknown:*)
            undo_left "$1 is not stopped: it may serve configuration that is not the installer's (${_uuw#unknown: })"
            return 0 ;;
    esac
    case $2 in
        active|reloading)
            if [ "$UNDO_RUN" = apply ] && ! q "${1%.service}_check"; then
                undo_left "$1: its configuration without the installer's files is refused (${1%.service}_check): not reloaded"
                return 0
            fi
            undo_do "reload $1 (the configuration that is not the installer's stays)" reload_checked "${1%.service}" || return 0 ;;
    esac
    undo_keep "$1 keeps running and starting at boot: it serves configuration that is not the installer's:$_uuw"
    return 0
}
undo_unit_ok() {
    _uok=$(undo_first unit "$1")
    # shellcheck disable=SC2086
    set -- $_uok; _uol0=${2:--}; _uoe0=${3:--}; _uoa0=${4:--}
    # shellcheck disable=SC2046
    set -- $(undo_unit_now "$1")
    if [ "$_uol0" != loaded ]; then [ "$2" != enabled ] && [ "$3" != active ]; return; fi
    case $_uoe0 in enabled) [ "$2" = enabled ] || return 1 ;; disabled) [ "$2" != enabled ] || return 1 ;; esac
    case $_uoa0 in active) [ "$3" = active ] ;; *) [ "$3" != active ] ;; esac
}
nginx_check() { nginx -t; }
haproxy_check() { haproxy -c -f "$R/etc/haproxy/haproxy.cfg"; }

# undo_sysctls_back: the kernel settings the installation set, back to what they were (only those that still have the value it
# set; the module is not unloaded).
undo_sysctls_back() {
    for _usd in $UNDO_SYSCTLS; do
        _usk=${_usd%%=*}; _usw=${_usd#*=}
        _usv=$(undo_lines sysctl | awk -v k="$_usk" '$1 == k { print $2; exit }')
        [ -n "$_usv" ] && [ "$_usv" != - ] || continue
        _usn=$(sysctl -n "$_usk" 2>/dev/null | head -n 1)
        [ "$_usn" != "$_usv" ] || continue
        if [ "$_usn" != "$_usw" ]; then undo_keep "$_usk is $_usn now, not what the installation set: kept"; continue; fi
        undo_do "$_usk back to $_usv" sysctl -q -w "$_usk=$_usv"
    done
}

# The node. Every path that could start it again ends first: its guard unit no longer starts at boot, is stopped, and its unit
# file goes; then its container (by the recorded ID, or by the label with the ID of this installation: a container the
# installation did not create is never touched) and its network (by the recorded ID, or the one that container used). Only when
# that is shown (UNDO_NODE_GONE) may the ACL of its API port go.
undo_node_label() { node_docker container inspect -f '{{index .Config.Labels "com.swellwright.installation"}}' "$1" 2>/dev/null; }
undo_node_ours() {
    undo_has container "$1" && return 0
    undo_has create "$NODE_CONTAINER" && [ -n "$UNDO_ID" ] && [ "$(undo_node_label "$1")" = "$UNDO_ID" ]
}
undo_node_guard_off() {
    [ -e "$R$NODE_START_UNIT" ] || [ -L "$R$NODE_START_UNIT" ] || return 0
    # shellcheck disable=SC2046
    set -- $(undo_unit_now sw-node.service)
    [ "$2" != enabled ] || undo_do "sw-node.service: no start at boot" systemctl disable sw-node.service
    case $3 in active|activating|reloading|deactivating) undo_do "stop sw-node.service (it stops the node container)" systemctl stop sw-node.service ;; esac
    if [ "$UNDO_RUN" = apply ]; then
        # shellcheck disable=SC2046
        set -- $(undo_unit_now sw-node.service)
        if [ "$2" = enabled ] || [ "$3" = active ] || [ "$3" = activating ]; then
            undo_block "sw-node.service still starts or runs the node (systemctl status sw-node.service): the node and the ACL of its API port stay"
            return 0
        fi
    fi
    undo_files "$NODE_START_UNIT" "$NODE_START_BIN"
    if [ "$UNDO_RUN" = apply ] && [ ! -e "$R$NODE_START_UNIT" ]; then q systemctl daemon-reload || :; fi
}
undo_node_back() {
    sect "The node"
    UNDO_NODE_GONE=0; UNDO_NET_WAIT=0
    # What stays of the node from here on (its network too) keeps the record "gone" unwritten, so the next run looks again.
    UNDO_NODE_L0=$UNDO_LEFT
    if [ "$(cat "$UNDO_NODEDONE" 2>/dev/null)" = gone ]; then
        ok "the node and the ACL of its API port were removed by an earlier run of this uninstall"
        UNDO_NODE_GONE=1
        return 0
    fi
    undo_node_guard_off
    [ -z "$UNDO_BLOCK" ] || return 0
    _unc=; _unet=
    if [ -n "$(undo_lines create)" ] && ! command -v docker >/dev/null 2>&1 && docker_service_active; then
        undo_block "docker.service runs, but the docker command is missing, so the node container cannot be checked"
        return 0
    fi
    if [ -n "$(undo_lines create)" ] && command -v docker >/dev/null 2>&1; then
        if ! docker_service_active; then
            undo_block "docker.service is not active, so the node container cannot be checked (the node no longer starts with it: systemctl start docker is safe), then run uninstall again"
            return 0
        fi
        _unc=$(node_cid) || { undo_block "Cannot list the containers of Docker"; return 0; }
        if [ -n "$_unc" ]; then
            if undo_node_ours "$_unc"; then
                _unet=$(node_docker container inspect -f "{{with index .NetworkSettings.Networks \"${NODE_CONTAINER}_default\"}}{{.NetworkID}}{{end}}" "$_unc" 2>/dev/null) || _unet=
                if valid_docker_id "$_unet" && [ "$UNDO_RUN" = apply ]; then
                    undo_put_note "$UNDO_NODENET" "$_unet" || die "Could not record the network of the node (a full disk?); nothing more was changed"
                fi
                _unr=$(node_docker container inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$_unc" 2>/dev/null) || _unr=unknown
                case $_unr in no|'') ;; *) undo_do "the node container: Docker no longer restarts it" node_docker update --restart=no "$_unc" ;; esac
                _uns=$(node_docker container inspect -f '{{.State.Status}}' "$_unc" 2>/dev/null) || _uns=unknown
                case $_uns in created|exited|dead) ;; *) undo_do "stop the node container" node_docker container stop "$_unc" ;; esac
                undo_plan_frees node
                undo_do "remove the node container $(printf '%.12s' "$_unc") (created by the installation; its image stays)" node_docker container rm "$_unc"
            else
                undo_keep "the container $NODE_CONTAINER ($(printf '%.12s' "$_unc")) is not the one the installation created: not touched"
            fi
        fi
        if undo_has netcreate "${NODE_CONTAINER}_default"; then
            if ! _unn=$(node_docker network inspect -f '{{.Id}}' "${NODE_CONTAINER}_default" 2>/dev/null); then
                # A failing inspect is no proof that the network is gone: only a listing without it is (Docker keeps running).
                _unn=
                _unl=$(node_docker network ls --filter "name=^${NODE_CONTAINER}_default\$" --format '{{.Name}}' 2>/dev/null) && [ -z "$_unl" ] ||
                    { UNDO_NET_WAIT=1; undo_left "the network ${NODE_CONTAINER}_default: it cannot be inspected, so it is not shown to be gone"; }
            fi
            if [ -n "$_unn" ]; then
                _unown=0
                if undo_has network "$_unn" || [ "$_unn" = "$(cat "$UNDO_NODENET" 2>/dev/null)" ] || [ "$_unn" = "${_unet:-}" ]; then
                    _unown=1
                elif [ -z "$(undo_lines network)" ] && [ -z "$(undo_lines container)" ]; then
                    # A run killed between the network and the container may have left it, but nothing names it as the
                    # installation's (a name or a Compose label is not an identity): not touched, and not "as before".
                    _unown=2
                fi
                if [ "$_unown" = 2 ]; then
                    UNDO_NET_WAIT=1
                    undo_left "the network ${NODE_CONTAINER}_default: an interrupted run of the installation may have created it, but it is not shown to be the installation's, so it is not touched (docker network rm ${NODE_CONTAINER}_default when it is nobody's, then run uninstall again)"
                elif [ "$_unown" = 0 ]; then
                    undo_keep "the network ${NODE_CONTAINER}_default is not the one the installation created: not touched"
                elif [ "$UNDO_RUN" = apply ] && [ -n "$(node_docker network inspect -f '{{range $id, $_ := .Containers}}{{println $id}}{{end}}' "$_unn" 2>/dev/null | grep .)" ]; then
                    undo_left "the network ${NODE_CONTAINER}_default: containers that are not the installer's use it"
                else
                    # Docker keeps running until the removal is shown (it is needed for docker network rm).
                    undo_do "remove the network ${NODE_CONTAINER}_default (created by the installation)" node_docker network rm "$_unn" || UNDO_NET_WAIT=1
                fi
            fi
        fi
    fi
    undo_files "$NODE_DIR/*"
    # The proof, before the ACL may go: no unit starts the node, no container of the installation is there, and nothing that
    # stays publishes its API port (the port from the record; a listing that fails proves nothing). --plan checks what it can.
    if [ "$UNDO_RUN" = apply ] && [ -e "$R$NODE_START_UNIT" ]; then
        # shellcheck disable=SC2046
        set -- $(undo_unit_now sw-node.service)
        [ "$2" != enabled ] && [ "$3" != active ] && [ "$3" != activating ] || return 0
    fi
    # Without the docker command nothing shows what Docker publishes (a missing unit shows nothing either): the ACL stays unless
    # Docker is gone, with no dockerd and no DOCKER-USER chain (iptables readable). Without that chain no rule of the ACL is left.
    if [ -n "$(undo_lines create)$(undo_lines rule)" ] && ! command -v docker >/dev/null 2>&1 &&
        { docker_service_active || command -v dockerd >/dev/null 2>&1 || [ -e "$R/usr/bin/dockerd" ] ||
          ! iptables -w 10 -S >/dev/null 2>&1 || iptables -w 10 -S DOCKER-USER >/dev/null 2>&1; }; then
        undo_left "the ACL of the node API port: the docker command is missing, so it cannot be shown that nothing publishes the port (install the docker CLI, then run uninstall again)"
        return 0
    fi
    if [ -n "$(undo_lines create)$(undo_lines rule)" ] && command -v docker >/dev/null 2>&1; then
        if ! docker_service_active; then
            undo_left "the ACL of the node API port: docker.service is not active, so it cannot be shown that nothing publishes the port (start Docker, then run uninstall again)"
            return 0
        fi
        _unc=$(node_cid) || { undo_left "the ACL of the node API port: the containers of Docker cannot be listed"; return 0; }
        if [ "$UNDO_RUN" = apply ] && [ -n "$_unc" ] && undo_node_ours "$_unc"; then return 0; fi
        if [ -n "$(undo_lines rule)" ]; then
            _unps=$(undo_lines port | awk '{ print $1 }' | LC_ALL=C sort -u)
            [ -n "$_unps" ] || { undo_left "the ACL of the node API port: its port is not in the record"; return 0; }
            _unx=; [ -z "$_unc" ] || ! undo_node_ours "$_unc" || _unx=$_unc
            # Every port the ACL was ever set up for (a rerun may have moved it), by the host ports of every container.
            for _unp in $_unps; do
                _unpub=$(undo_port_publishers "$_unp" "$_unx") ||
                    { undo_left "the ACL of the node API port $_unp: the containers that publish it cannot be listed"; return 0; }
                if [ -n "$_unpub" ]; then
                    undo_left "the ACL of the node API port $_unp: a container that is not the installer's publishes the port"
                    return 0
                fi
            done
        fi
    fi
    UNDO_NODE_GONE=1
}
# undo_acl_port: the node API port of the ACL, from the record (the last one recorded).
undo_acl_port() { undo_lines port | awk '{ p = $1 } END { print p }'; }
# undo_port_publishers PORT [CID]: the containers (but CID) whose host side may be PORT: by the bindings they have now and the
# ones they get at their next start. Docker's publish= filter is not used: it matches the port inside the container. A binding
# without a host port gets one from the ephemeral range at its start, which counts when PORT is in it. Fails when a container
# cannot be listed or inspected (that proves nothing).
undo_port_publishers() {
    _upl=$(node_docker ps -aq --no-trunc 2>/dev/null) || return 1
    for _upc in $_upl; do
        [ "$_upc" != "${2:-}" ] || continue
        for _upf in HostConfig.PortBindings NetworkSettings.Ports; do
            _upb=$(node_docker container inspect -f "{{range \$port, \$bindings := .$_upf}}{{range \$bindings}}{{printf \"%s|%s|%s\\n\" \$port .HostIp .HostPort}}{{end}}{{end}}" "$_upc" 2>/dev/null) ||
                return 1
            if printf '%s\n' "$_upb" | awk -F'|' -v p="$1" '
                NF >= 3 { h = $3
                    if (h == "") { if (p >= 32768 && p <= 60999) f = 1; next }
                    n = split(h, r, "-"); if ((n == 1 && h == p) || (n == 2 && p >= r[1] + 0 && p <= r[2] + 0)) f = 1 }
                END { exit !f }'; then
                printf '%s\n' "$_upc"; break
            fi
        done
    done
}

# undo_acl_back: the ACL of the node API port, only when the node is gone: its unit, its rules (by the record, deleted in one
# iptables-restore transaction: a rule the record does not name is not the installer's), its helper and configuration.
undo_acl_rule_lines() {
    iptables -w 10 -S DOCKER-USER 2>/dev/null | awk -v rec="$UNDO_LOG" '
        function norm(line,   t, n, i, s, x) {
            n = split(line, t, " ")
            if (t[3] == "-s") sub(/\/32$/, "", t[4])
            for (i = 1; i + 3 <= n; i++) if (t[i] == "--ctdir" && t[i + 2] == "--ctorigdstport") {
                x = t[i]; t[i] = t[i + 2]; t[i + 2] = x; x = t[i + 1]; t[i + 1] = t[i + 3]; t[i + 3] = x
            }
            s = t[1]; for (i = 2; i <= n; i++) s = s " " t[i]
            return s
        }
        BEGIN { while ((getline l < rec) > 0) { split(l, w, " "); if (w[1] == "rule" && w[3] == ".") { r = w[2]; gsub(/,/, " ", r); want[norm(r)] = 1 } } }
        $1 == "-A" && (norm($0) in want) && !seen[norm($0)]++ { sub(/^-A /, "-D "); print }'
}
undo_acl_delete() { { echo '*filter'; printf '%s\n' "$1"; echo COMMIT; } | iptables-restore --wait 10 --noflush; }
undo_acl_back() {
    sect "The ACL of the node API port"
    if [ "$UNDO_NODE_GONE" != 1 ]; then
        [ -z "$(undo_lines rule)" ] || undo_left "the ACL of the node API port: the node is not shown to be gone, so the ACL stays in place"
        # Its files stay with it: without them the ACL would not come back after a reboot (the later pass over all files
        # skips them; the helper reads the saved parameters too).
        UNDO_SEEN="$UNDO_SEEN $API_ACL_CONF $API_ACL_BIN $API_ACL_UNIT ${CONF_FILE#"$R"}"
        return 0
    fi
    _ual0=$UNDO_LEFT
    undo_unit_back sw-node-api-acl.service
    if [ -n "$(undo_lines rule)" ] && ! iptables -w 10 -S DOCKER-USER >/dev/null 2>&1 && iptables -w 10 -S >/dev/null 2>&1; then
        :   # no DOCKER-USER chain (Docker is gone): no rule of the installation is left in it
    elif [ -n "$(undo_lines rule)" ] && ! iptables -w 10 -S >/dev/null 2>&1; then
        undo_left "the ACL of the node API port: the rules of iptables cannot be read"
    else
        _uad=$(undo_acl_rule_lines)
        if [ -n "$_uad" ]; then
            undo_do "delete the rules of the installation from DOCKER-USER ($(printf '%s\n' "$_uad" | grep -c .))" undo_acl_delete "$_uad"
            [ "$UNDO_RUN" = plan ] || [ -z "$(undo_acl_rule_lines)" ] || undo_left "rules of the installation in DOCKER-USER (iptables -S DOCKER-USER)"
        fi
    fi
    if [ "$UNDO_LEFT" != "$_ual0" ]; then
        # The ACL is not shown to be gone: its files stay with what stays of it.
        UNDO_SEEN="$UNDO_SEEN $API_ACL_CONF $API_ACL_BIN $API_ACL_UNIT ${CONF_FILE#"$R"}"
        return 0
    fi
    undo_files "$API_ACL_CONF" "$API_ACL_BIN" "$API_ACL_UNIT"
    if [ "$UNDO_RUN" = apply ]; then
        q systemctl daemon-reload || :
        [ "$UNDO_LEFT" != "$UNDO_NODE_L0" ] || undo_put_note "$UNDO_NODEDONE" gone ||
            die "Could not record that the node and its ACL are gone (a full disk?); run uninstall --apply again"
    fi
}

# undo_conf_back UNIT HOW CHECK PATTERN...: the files of a service that match PATTERN go back, then the service takes them (HOW:
# reload or restart, after CHECK when it is not -). Before the first file goes back a note says so, and it goes only once the
# service is as before: a run killed between the two takes them on the next run although no file changes any more.
undo_conf_back() {
    _ucu=$1; _uch=$2; _ucc=$3; shift 3
    _ucn=$UNDO_DIR/reload-$_ucu; _ucl=$UNDO_LEFT; _ucd=$UNDO_DONE; _ucp=0
    [ ! -f "$_ucn" ] || _ucp=1
    if [ "$UNDO_RUN" = apply ] && [ "$_ucp" = 0 ]; then
        for _ucf in $(undo_lines after | awk '{ print $1 }' | LC_ALL=C sort -u); do
            for _ucq in "$@"; do
                # shellcheck disable=SC2254
                case $_ucf in $_ucq) undo_put_note "$_ucn" pending || die "Could not record the change of $_ucu (a full disk?); nothing more was changed"; break 2 ;; esac
            done
        done
    fi
    undo_files "$@"
    [ "$_ucc" != - ] || _ucc=
    # shellcheck disable=SC2086
    if [ "$UNDO_DONE" != "$_ucd" ] || [ "$_ucp" = 1 ]; then undo_unit_back "$_ucu" "$_uch" $_ucc; else undo_unit_back "$_ucu"; fi
    [ "$UNDO_RUN" != apply ] || [ "$UNDO_LEFT" != "$_ucl" ] || rm -f "$_ucn"
}
# undo_keep_used DIR: a file of the installation in DIR that somebody else changed stays (undo_file_back keeps it), and so does
# every file of the installation it names (a certificate, a key): what uses them still works after a restart or a reboot.
undo_keep_used() {
    [ -d "$R$1" ] || return 0
    # Every file in DIR that stays: one of somebody else (never in the record), or one of the installation changed since.
    # -L: a configuration included through a symbolic link counts as well (with what it names).
    if ! _ukl=$(find -L "$R$1" -type f); then
        # Not shown what in DIR uses them: the files of the installation in DIR and in CERT_DIR stay as they are.
        for _uku in $(undo_lines after | awk -v d="$1/" -v c="$CERT_DIR/" 'index($1, d) == 1 || index($1, c) == 1 { print $1 }' | LC_ALL=C sort -u); do
            UNDO_SEEN="$UNDO_SEEN $_uku"
        done
        undo_left "$1: its files cannot be listed, so the files of the installation there and in $CERT_DIR stay"
        return 0
    fi
    _ukl=$(printf '%s\n' "$_ukl" | LC_ALL=C sort)
    while IFS= read -r _ukk; do
        [ -n "$_ukk" ] || continue
        _ukp=${_ukk#"$R"}
        if undo_has after "$_ukp"; then undo_fate "$_ukp"; [ "$UF" = keep ] || continue; fi
        for _uku in $(undo_lines after | awk '{ print $1 }' | LC_ALL=C sort -u); do
            [ "$_uku" != "$_ukp" ] || continue
            case " $UNDO_SEEN " in *" $_uku "*) continue ;; esac
            grep -qF -- "$_uku" "$_ukk" 2>/dev/null || continue
            UNDO_SEEN="$UNDO_SEEN $_uku"
            undo_left "$_uku: it stays, since $_ukp (not the installer's, kept) uses it"
        done
    done <<EOF
$_ukl
EOF
}
undo_web_back() {
    sect "nginx, HAProxy and the certificates"
    # The watcher first: nothing reloads nginx while its configuration goes back.
    undo_unit_back sw-certs-reload.path
    undo_unit_back sw-certs-reload.service
    undo_files "/etc/systemd/system/sw-certs-reload.*"
    undo_keep_used /etc/nginx
    undo_keep_used /etc/haproxy
    undo_conf_back nginx.service reload nginx_check "/etc/nginx/*" "$SITE_ROOT/*"
    undo_conf_back haproxy.service reload haproxy_check "/etc/haproxy/*"
    undo_files "$CERT_DIR/*"
    if [ "$UNDO_RUN" = apply ]; then q systemctl daemon-reload || :; fi
}

undo_system_back() {
    sect "System settings, host name and apt sources"
    undo_conf_back fail2ban.service restart - "/etc/fail2ban/*"
    undo_conf_back systemd-journald.service restart - "/etc/systemd/journald.conf.d/*"
    undo_conf_back systemd-timesyncd.service restart - "/etc/systemd/timesyncd.conf.d/*"
    undo_files "/etc/sysctl.d/*" "/etc/modules-load.d/*"
    undo_sysctls_back
    undo_files /etc/hostname /etc/hosts
    undo_files "/etc/apt/*" "/usr/share/keyrings/*" /usr/sbin/policy-rc.d
    # An apt command of the installation that was interrupted: when nothing changed in its directories, it left nothing.
    for _usw in $(undo_lines watch | awk '{ print $1 ":" $2 }'); do
        undo_watch_finished "${_usw#*:}" && continue
        undo_watch_changed "${_usw#*:}" || continue
        undo_left "an apt command of the installation (${_usw%%:*}) was interrupted: files it may have added to the apt sources are not known as the installer's (/etc/apt/sources.list.d, /etc/apt/trusted.gpg.d); remove them, then run uninstall again"
    done
    _usu=$(undo_lines unknown)
    while read -r _usp _usk; do
        [ -n "$_usp" ] || continue
        if [ "$_usk" = new ] && [ ! -e "$R$_usp" ] && [ ! -L "$R$_usp" ]; then continue; fi
        undo_left "$_usp: an apt command of the installation changed it ($_usk), and it is not known as the installer's (kept as it is)"
    done <<EOF
$_usu
EOF
}

undo_docker_back() {
    sect "Docker"
    _udr=$(undo_first unit docker.service)
    # shellcheck disable=SC2086
    set -- $_udr
    # Docker would stop (it did not run before the installation, or was not there): not while it has a container that is not
    # the installer's, and not when that cannot be listed (somebody's workload would stop with it).
    if { [ "${2:-}" != loaded ] || [ "${4:-}" != active ]; } && undo_has step docker && command -v docker >/dev/null 2>&1 && docker_service_active; then
        # The node container does not count (--apply has removed it by now).
        _udn=$(node_cid 2>/dev/null) || _udn=
        if [ -n "$_udn" ] && ! undo_node_ours "$_udn"; then _udn=; fi
        if ! _udl=$(node_docker ps -aq --no-trunc 2>/dev/null); then
            undo_left "Docker keeps running: its containers cannot be listed, so it is not shown that only the installer's would stop with it"
            return 0
        fi
        if [ -n "$(printf '%s\n' "$_udl" | grep -vxF -e "${_udn:-none}" | grep .)" ]; then
            undo_left "Docker keeps running (the installation set it up): it has containers that are not the installer's"
            return 0
        fi
    fi
    # A network that waits for its removal by hand (docker network rm) needs Docker running.
    if [ "$UNDO_NET_WAIT" = 1 ] && docker_service_active; then
        undo_left "Docker keeps running: the network ${NODE_CONTAINER}_default waits for its removal by hand"
        return 0
    fi
    for _udu in docker.socket docker.service containerd.service; do undo_unit_back "$_udu"; done
}

# The access: SSH and the UFW rules, as before the installation. Before anything changes, a rollback timer (the one of the ssh
# step, which counts again after a reboot) is armed: it brings the access of before the uninstall back unless a new login
# proves the new access in time. The proof is read from the journal of sshd: a login accepted after the change, from another
# computer, as root (with the password when sshd allowed that before the installation), while the SSH host keys are the ones
# the record was made with. With --access-confirmed the login must be the session that runs the command (SSH_CONNECTION).
undo_ufw_rule_back() {  # undo_ufw_rule_back add|del RULE
    _uwr=$(printf '%s' "$2" | tr , ' ')
    # shellcheck disable=SC2086
    case $1 in
        add) if ufw_has $_uwr; then undo_do "UFW: delete the rule allow $_uwr" ufw delete allow $_uwr; fi ;;
        del) if ! ufw_has $_uwr; then undo_do "UFW: add the rule allow $_uwr again" ufw allow $_uwr; fi ;;
    esac
}
undo_ufw_back() {
    command -v ufw >/dev/null 2>&1 || return 0
    # UFW is switched off first when it was off before (nothing is closed while the rules go); removed rules come back first. Not
    # while it keeps closed a rule or a listening port that came after it was switched on (not the installation's), and no rule
    # goes until it is shown to be off.
    if undo_has ufwon ufw; then
        case $(ufw_state) in
            inactive) ;;
            active) undo_ufw_off || return 0 ;;
            *) undo_left "UFW (the installation switched it on): ufw status cannot be read, so it is not shown to be off; its rules stay"; return 0 ;;
        esac
    fi
    _uap=$(undo_lines ufw | undo_reverse)
    while read -r _uak _uar; do [ "$_uak" != del ] || undo_ufw_rule_back del "$_uar"; done <<EOF
$_uap
EOF
    while read -r _uak _uar; do [ "$_uak" != add ] || undo_ufw_rule_back add "$_uar"; done <<EOF
$_uap
EOF
}
# undo_ufw_off: UFW, which the installation switched on, goes off (returns 1 when it stays on, or is not shown to be off).
undo_ufw_off() {
    _ufx=$(undo_ufw_new_exposure) || { undo_left "UFW stays on: its rules and the listening ports cannot be read"; return 1; }
    if [ -n "$_ufx" ]; then
        undo_left "UFW stays on (the installation switched it on): it keeps closed what came after it: $(printf '%s' "$_ufx" | tr '\n' ';')"
        return 1
    fi
    undo_do "UFW off (it was off before the installation)" ufw disable || return 1
    # Only "Status: inactive" shows it: an error of ufw status does not.
    if [ "$UNDO_RUN" = apply ] && [ "$(ufw_state)" != inactive ]; then
        undo_left "UFW is not shown to be off after ufw disable (ufw status): its rules stay"
        return 1
    fi
}
undo_access_pending() {
    if command -v ufw >/dev/null 2>&1; then
        if undo_has ufwon ufw && [ "$(ufw_state)" != inactive ]; then return 0; fi
        _uap=$(undo_lines ufw)
        while read -r _uak _uar; do
            [ -n "$_uak" ] || continue
            _uar=$(printf '%s' "$_uar" | tr , ' ')
            # shellcheck disable=SC2086
            case $_uak in add) ! ufw_has $_uar || return 0 ;; del) ufw_has $_uar || return 0 ;; esac
        done <<EOF
$_uap
EOF
    fi
    for _uaf in $SSH_RB_FILES; do
        undo_has after "$_uaf" || continue
        undo_fate "$_uaf"; [ "$UF" != back ] || return 0
    done
    return 1
}
# undo_access_risky: what goes back could close a way in: an SSH file, or a UFW rule while UFW stays on. UFW that goes off
# first (the installation switched it on) closes nothing, so its rules then go without a rollback.
undo_access_risky() {
    for _uaf in $SSH_RB_FILES; do
        undo_has after "$_uaf" || continue
        undo_fate "$_uaf"; [ "$UF" != back ] || return 0
    done
    command -v ufw >/dev/null 2>&1 && ! undo_has ufwon ufw && [ "$(ufw_state)" != inactive ] || return 1
    _uap=$(undo_lines ufw)
    while read -r _uak _uar; do
        [ -n "$_uak" ] || continue
        _uar=$(printf '%s' "$_uar" | tr , ' ')
        # shellcheck disable=SC2086
        case $_uak in add) ! ufw_has $_uar || return 0 ;; del) ufw_has $_uar || return 0 ;; esac
    done <<EOF
$_uap
EOF
    return 1
}
# undo_sshd_differs: what sshd -T says now differs from what it said before the installation (the keys it named then).
undo_sshd_differs() {
    _usb=$(undo_lines sshd | LC_ALL=C sort)
    [ -n "$_usb" ] || return 1
    _usc=$(undo_sshd_now | awk -v want="$(undo_lines sshd | awk '{ print $1 }' | tr '\n' ' ')" 'index(" " want, " " $1 " ")')
    [ "$_usb" != "$_usc" ]
}
undo_ssh_port() { _usp=$(sshd -T 2>/dev/null | awk '$1 == "port" { print $2; exit }'); printf '%s\n' "${_usp:-22}"; }
undo_root_password_before() {
    [ "$(undo_lines sshd | awk '$1 == "permitrootlogin" { print $2 }')" = yes ] &&
        [ "$(undo_lines sshd | awk '$1 == "passwordauthentication" { print $2 }')" = yes ]
}
undo_access_howto() {
    _uaa=$(conf_word NODE_IP); [ -n "$_uaa" ] || _uaa=$(host_ip)
    if undo_root_password_before; then _uam="as root with the root password"; else _uam="the way you logged in before the installation"; fi
    note "From another computer (not this session, not this server): ssh -p $(undo_ssh_port) root@${_uaa:-this-server}, $_uam;"
    note "check that the host key is one of these:"
    for _uak in "$R"/etc/ssh/ssh_host_*_key.pub; do
        [ -f "$_uak" ] || continue
        note "  $(ssh-keygen -l -f "$_uak" 2>/dev/null | awk '{ print $2 " " $NF }')"
    done
    note "and that id -u prints 0. Keep that session open."
}
# undo_access_proof SINCE MODE: prints why the new access is not shown (nothing when it is): a login accepted by sshd at SINCE
# (seconds since 1970) or later, from another computer, of root (with the password when that was the access before the
# installation), the SSH host keys unchanged. MODE session: that login is the session of this command.
undo_access_proof() {
    undo_host_keys_kept || { echo "an SSH host key of the record is gone or changed"; return 0; }
    if [ -z "$R" ] && [ "$RUN_UID" != 0 ]; then echo "this command does not run as root"; return 0; fi
    command -v journalctl >/dev/null 2>&1 || { echo "journalctl is missing, so the new login cannot be read from the journal of sshd"; return 0; }
    _uaw='(password|publickey|keyboard-interactive/pam)'; undo_root_password_before && _uaw=password
    _uaj=$(journalctl -q --no-pager -o cat --since "@$1" SYSLOG_IDENTIFIER=sshd SYSLOG_IDENTIFIER=sshd-session 2>/dev/null |
        grep -E "^Accepted $_uaw for root from [0-9A-Fa-f.:]+ port [0-9]+( |$)" |
        grep -vE ' from (127\.[0-9.]+|::1|::ffff:127\.[0-9.]+) port ')
    if [ "$2" = session ]; then
        # shellcheck disable=SC2086
        set -- ${SSH_CONNECTION:-}
        [ "$#" = 4 ] || { echo "this command does not run in an SSH session (SSH_CONNECTION is not set; log in as root directly, without sudo)"; return 0; }
        printf '%s\n' "$_uaj" | grep -qE "^Accepted $_uaw for root from $1 port $2( |\$)" ||
            { echo "the journal of sshd shows no such login of this session after the change (from $1 port $2)"; return 0; }
    elif [ -z "$_uaj" ]; then
        echo "the journal of sshd shows no such login after the change"
    fi
}
# undo_access_confirm T0 T1: the proof, then the rollback is disarmed (0); 3 when it is still missing (the timer stays).
undo_access_confirm() {
    _cl_t0=$1
    if [ "$ACCESS_CONFIRMED" = 1 ]; then
        _uap=$(undo_access_proof "$2" session)
    elif [ "$NONINTERACTIVE" != 1 ]; then
        undo_access_howto
        confirm "Did the new login work, with that host key, and id -u print 0? (No, or no answer in $SSH_RB_SECONDS s, brings the access of before the uninstall back)" n ||
            ssh_rollback_now restart "The new login was not confirmed: the access of before the uninstall is back"
        _uap=$(undo_access_proof "$2" any)
    else
        _uap="nothing was confirmed yet"
    fi
    if [ -n "$_uap" ]; then
        warn "The new access is not shown: $_uap"
        undo_access_wait
        return 3
    fi
    ssh_rollback_disarm
    undo_put_note "$UNDO_ACCESS" confirmed || die "Could not record the confirmed access (a full disk?): run uninstall --apply --access-confirmed again"
    ok "The new login is shown: the access is as it was before the installation"
    return 0
}
undo_access_wait() {
    warn "The access is as it was before the installation, and a new login has to show it within $SSH_RB_SECONDS s of the change:"
    undo_access_howto
    note "Then, in that new session: sh install.sh uninstall --apply --access-confirmed (it finishes the uninstall)."
    note "Without it, the access of before the uninstall comes back by itself, and uninstall --apply changes it again."
}
# undo_admin_goes: uninstall would take away an administrative way in that the installation gave: an account it created (not
# the receiver), the sudo membership it gave, or keys it wrote for an account. Root may have been closed meanwhile by something
# else (another drop-in), so that way in may be the last one.
undo_admin_goes() {
    for _uag in $(undo_lines user | awk '{ print $1 }'); do
        [ "$_uag" = "$CERT_USER" ] || ! id "$_uag" >/dev/null 2>&1 || return 0
    done
    for _uag in $(undo_lines group | awk '{ print $1 ":" $2 }'); do
        ! printf ' %s ' "$(id -Gn "${_uag%%:*}" 2>/dev/null)" | grep -q " ${_uag#*:} " || return 0
    done
    for _uag in $(undo_lines after | awk '$1 ~ /\/\.ssh\/authorized_keys$/ { print $1 }'); do
        case $_uag in "/home/$CERT_USER/"*) continue ;; esac
        [ ! -e "$R$_uag" ] || return 0
    done
    # The mode or owner of a login path (~/.ssh, the home above it) that goes back: with StrictModes it may close that login.
    while read -r _uag _uagm _uagu _uagg _; do
        case $_uag in ''|"/home/$CERT_USER"|"/home/$CERT_USER/"*) continue ;; */.ssh) ;; *) [ -d "$R$_uag/.ssh" ] || continue ;; esac
        [ ! -d "$R$_uag" ] || [ "$(stat -c '%a %u %g' "$R$_uag" 2>/dev/null)" = "$_uagm $_uagu $_uagg" ] || return 0
    done <<EOF
$(undo_lines dirmeta)
EOF
    return 1
}
# undo_access_settle: nothing of the access changes under a rollback. When an administrative way in of the installation goes
# next, a new login has to show the access of before the installation first (undo_access_prove); otherwise it is as before.
undo_access_settle() {
    if ! undo_admin_goes; then
        undo_put_note "$UNDO_ACCESS" confirmed || die "Could not record the access (a full disk?); nothing more was changed"
        return 0
    fi
    _uast=$(date +%s)
    undo_put_note "$UNDO_ACCESS" "proof $_uast" || die "Could not record the access (a full disk?); nothing more was changed"
    undo_access_prove "$_uast"
}
# undo_access_prove T0: a login accepted at T0 or later shows the access of before the installation (0); 3 while it does not.
undo_access_prove() {
    if [ "$ACCESS_CONFIRMED" = 1 ]; then
        _uap=$(undo_access_proof "$1" session)
    elif [ "$NONINTERACTIVE" != 1 ]; then
        undo_access_howto
        if confirm "Did the new login work, with that host key, and id -u print 0?" n; then _uap=$(undo_access_proof "$1" any)
        else _uap="the new login was not confirmed"; fi
    else
        _uap="nothing was confirmed yet"
    fi
    if [ -n "$_uap" ]; then
        warn "The access of before the installation is not shown: $_uap"
        warn "The administrative access the installation gave (accounts, keys, sudo) stays until a new login shows it, since it may be the last way in:"
        undo_access_howto
        note "Then, in that new session: sh install.sh uninstall --apply --access-confirmed (it finishes the uninstall)."
        return 3
    fi
    undo_put_note "$UNDO_ACCESS" confirmed || die "Could not record the confirmed access (a full disk?): run uninstall --apply --access-confirmed again"
    ok "The new login is shown: the access is as it was before the installation"
}
undo_access_back() {
    sect "Access: SSH and UFW"
    UNDO_ACCESS_KEPT=0
    _uas=$(cat "$UNDO_ACCESS" 2>/dev/null) || _uas=
    if [ "$_uas" = confirmed ]; then ok "the access is as it was before the installation (shown by a new login)"; return 0; fi
    _uab=
    for _uaf in $SSH_RB_FILES; do
        undo_has after "$_uaf" || continue
        undo_fate "$_uaf"; case $UF in keep|bad) _uab="$_uab $_uaf" ;; esac
    done
    if [ -n "$_uab" ] && { [ -z "$_uas" ] || [ "${_uas%% *}" = proof ]; }; then
        UNDO_ACCESS_KEPT=1
        undo_left "the access (SSH and UFW) stays as it is: changed by something else after the installation had written it:$_uab"
        return 0
    fi
    if [ "$UNDO_RUN" = plan ]; then
        case $_uas in
            armed\ *|changed\ *) note "an uninstall changed the access and waits for a new login to show it (or for its rollback): --apply goes on with that" ;;
        esac
        _uarisk=0; ! undo_access_risky || _uarisk=1
        _ual0=$UNDO_LEFT
        undo_ufw_back
        # shellcheck disable=SC2086
        undo_files $SSH_RB_FILES
        if [ "$_uarisk" = 0 ] && [ "$UNDO_LEFT" != "$_ual0" ] && undo_admin_goes; then
            # As --apply: while UFW is not back, the administrative access of the installation stays.
            UNDO_ACCESS_KEPT=1
            undo_left "the administrative access the installation gave (accounts, keys, sudo): it stays until UFW is back and a new login shows the access of before the installation"
        elif [ "$_uarisk" = 1 ]; then
            note "--apply changes the access under a rollback timer ($SSH_RB_SECONDS s, it counts again after a reboot), then a new login has to show it:"
            undo_access_howto
            note "Without a terminal, run in that new session: sh install.sh uninstall --apply --access-confirmed"
        elif undo_admin_goes; then
            note "before the administrative access the installation gave (accounts, keys, sudo) goes, a new login of root has to show the access of before the installation:"
            undo_access_howto
            note "Without a terminal, run in that new session: sh install.sh uninstall --apply --access-confirmed"
        fi
        return 0
    fi
    exec 8>>"$R$SSH_RB_LOCK" || die "Cannot open $SSH_RB_LOCK; nothing more was changed"
    case $_uas in
        proof\ *)
            # Nothing of SSH changed, but an administrative way in of the installation goes next: a new login shows first.
            # shellcheck disable=SC2086
            set -- $_uas
            case ${2:-} in ''|*[!0-9]*) die "The state of the access change cannot be read (${UNDO_ACCESS#"$R"}); nothing more was changed" ;; esac
            undo_access_prove "$2"
            return $? ;;
        armed\ *|changed\ *)
            # shellcheck disable=SC2086
            set -- $_uas
            case ${2:-}:${3:-0} in *[!0-9:]*|:*) die "The state of the access change cannot be read (${UNDO_ACCESS#"$R"}); nothing more was changed" ;; esac
            _uat0=$2; _uat1=${3:-}
            _uars=$(ssh_rb_state)
            if [ "$_uars" = keep ]; then
                # Confirmed by a run that stopped before it said so here.
                if flock -n 8; then ssh_rollback_cleanup || warn "The rollback of the confirmed access could not be cleaned up; a later timer run cleans up without restoring"; flock -u 8; fi
                undo_put_note "$UNDO_ACCESS" confirmed || die "Could not record the confirmed access (a full disk?); run again"
                return 0
            fi
            if [ "$_uars" = pending ] && [ ! -e "$R$SSH_RB_DIR/done" ] && [ ! -f "$R$SSH_RB_DIR.completed" ]; then
                if [ "$1" = armed ]; then
                    flock 8 || die "Cannot lock the SSH rollback; nothing more was changed"
                    ssh_rollback_now restart "An interrupted uninstall had not finished changing the access: the access of before the uninstall is back. Run uninstall --apply again"
                fi
                undo_access_confirm "$_uat0" "$_uat1"
                return $?
            fi
            if [ "$_uars" = rollback ] && [ -f "$R$SSH_RB_DIR/done" ]; then
                flock -n 8 || die "An SSH change or its rollback is in progress; nothing more was changed"
                ssh_rollback_cleanup_restored || die "Could not verify or clean up the completed SSH rollback; see $LOG_FILE"
                flock -u 8
            elif [ -d "$R$SSH_RB_DIR" ] && [ ! -f "$R$SSH_RB_DIR.completed" ]; then
                die "The automatic rollback of the access started and did not finish ($SSH_RB_DIR): check SSH from the console; nothing more was changed"
            fi
            warn "The new access was not shown in time: the automatic rollback brought the access of before the uninstall back. It is changed again now"
            rm -f "$UNDO_ACCESS" ;;
    esac
    if [ -n "$_uab" ]; then
        UNDO_ACCESS_KEPT=1
        undo_left "the access (SSH and UFW) stays as it is: changed by something else after the installation had written it:$_uab"
        return 0
    fi
    if ! undo_access_pending; then
        undo_access_settle
        return $?
    fi
    if ! undo_access_risky; then
        _ual0=$UNDO_LEFT
        undo_ufw_back
        if [ "$UNDO_LEFT" != "$_ual0" ]; then
            # UFW is not back yet (a later run tries again): the access is not as before, so no new login can show it, and the
            # administrative access of the installation stays with it, whatever is removed besides.
            if undo_admin_goes; then
                UNDO_ACCESS_KEPT=1
                undo_left "the administrative access the installation gave (accounts, keys, sudo): it stays until UFW is back and a new login shows the access of before the installation"
            fi
            return 0
        fi
        undo_access_settle
        return $?
    fi
    command -v systemctl >/dev/null 2>&1 && command -v flock >/dev/null 2>&1 ||
        die "systemctl and flock are needed to change the access under a rollback; nothing more was changed"
    [ "$ACCESS_CONFIRMED" != 1 ] ||
        die "--access-confirmed confirms a change of the access that a run of uninstall --apply made; there is none waiting. Run uninstall --apply first; nothing more was changed"
    ssh_rollback_ready
    # When UFW stays on, the rules for SSH that go come back with a rollback (fixed words: a port and tcp).
    SSH_RB_EXTRA=
    if ! undo_has ufwon ufw && command -v ufw >/dev/null 2>&1 && [ "$(ufw_state)" != inactive ]; then
        for _uar in $(undo_lines ufw | awk '$1 == "add" { print $2 }'); do
            case $_uar in [0-9]*/tcp) case ${_uar%/tcp} in *[!0-9]*) continue ;; esac ;; *) continue ;; esac
            ufw_has "$_uar" && SSH_RB_EXTRA="${SSH_RB_EXTRA}ufw allow '$_uar' >/dev/null 2>&1 || ok=0$NL"
        done
    fi
    ssh_rollback_prepare || die "Could not save the access for the rollback; nothing more was changed"
    SSH_RB_EXTRA=
    if ! ssh_rollback_arm || ! ssh_rb_record pending; then
        ssh_rollback_cleanup || warn "Could not remove the unused rollback plan; inspect $SSH_RB_DIR from the console"
        die "Could not arm the automatic rollback; nothing more was changed"
    fi
    _cl_t0=$(date +%s)
    undo_put_note "$UNDO_ACCESS" "armed $_cl_t0" || ssh_rollback_now restart "Could not record the access change (a full disk?); nothing of the access was changed"
    note "automatic rollback armed: unless a new login shows the new access, the access of before the uninstall comes back in $SSH_RB_SECONDS s"
    _ual0=$UNDO_LEFT
    undo_ufw_back
    # shellcheck disable=SC2086
    undo_files $SSH_RB_FILES
    [ "$UNDO_LEFT" = "$_ual0" ] || ssh_rollback_now restart "Part of the access could not be put back; the access of before the uninstall is back"
    sshd -t || ssh_rollback_now norestart "sshd -t refuses the SSH configuration from before the installation; the access of before the uninstall is back"
    ! undo_sshd_differs || ssh_rollback_now norestart "sshd -T does not show the login settings it showed before the installation (see the record); the access of before the uninstall is back"
    systemctl restart ssh 2>/dev/null || systemctl restart sshd || ssh_rollback_now restart "Could not restart SSH; the access of before the uninstall is back"
    ssh_service_active || ssh_rollback_now restart "sshd is not running after the restart; the access of before the uninstall is back"
    _uat1=$(date +%s)
    undo_put_note "$UNDO_ACCESS" "changed $_cl_t0 $_uat1" || ssh_rollback_now restart "Could not record the access change (a full disk?); the access of before the uninstall is back"
    flock -u 8 || ssh_rollback_now restart "Could not release the SSH rollback lock; the access of before the uninstall is back"
    undo_access_confirm "$_cl_t0" "$_uat1"
}

# What stays on purpose, said by --plan and at the end of --apply.
undo_exceptions() {
    sect "What stays on purpose"
    _uep=$(undo_lines packages | head -n 1)
    if [ -n "$_uep" ] && [ -f "$UNDO_DATA/$_uep" ] && command -v dpkg-query >/dev/null 2>&1; then
        _uea=$(dpkg-query -W -f '${db:Status-Abbrev} ${binary:Package}\n' 2>/dev/null | awk '$1 == "ii" { print $2 }' | LC_ALL=C sort -u |
            awk 'NR == FNR { b[$0] = 1; next } !($0 in b)' "$UNDO_DATA/$_uep" - | tr '\n' ' ')
        [ -z "$_uea" ] || undo_keep "packages the installation installed (not removed): $_uea"
        _ueo=
        for _uex in $_uea; do
            case $_uex in docker-ce*|containerd.io|docker-*-plugin|nginx|nginx-*|haproxy) _ueo="$_ueo $_uex" ;; esac
        done
        [ -z "$_ueo" ] || undo_keep "once their apt sources are gone, these get no more updates:$_ueo"
    fi
    undo_keep "upgraded packages, the kernel, the package and image caches (the image remnawave/node), the journals (${LOG_FILE_REAL#"$R"})"
    undo_keep "the BBR module stays loaded until a reboot; runtime files under /run (the locks of the installer) go at the next reboot"
    if undo_has after /etc/systemd/journald.conf.d/99-sw.conf; then
        undo_keep "journal archives that journald removed under the size limit of the installation (SystemMaxUse) do not come back"
    fi
    undo_keep "a receipt of the uninstall: ${UNDO_RECEIPT#"$R"}"
}

# The accounts the installation created: the files it put in their homes are gone by now (copies of /etc/skel go too); an
# account whose home or certificate directory holds anything else, or whose user ID is not the recorded one, stays. Then the
# directories it created, deepest first.
undo_dir_would_empty() {
    # UDW_OURS=1: what stays in it is a file the installation wrote that stays on purpose (a key of the access that stays).
    UDW_OURS=0
    for _udw in "$1"/* "$1"/.[!.]* "$1"/..?*; do
        [ -e "$_udw" ] || [ -L "$_udw" ] || continue
        _udp=${_udw#"$R"}
        if [ -d "$_udw" ] && [ ! -L "$_udw" ] && undo_has dir "$_udp"; then undo_dir_would_empty "$_udw" "${2:-}" || return 1; continue; fi
        if [ "$UNDO_RUN" = plan ] && undo_has after "$_udp"; then
            undo_fate "$_udp"; [ "$UF" = back ] && [ "$UB_SIG" = absent ] && continue
        fi
        [ -n "${2:-}" ] && [ -f "$_udw" ] && [ -f "$R/etc/skel/${_udw##*/}" ] && [ "$_udw" = "$1/${_udw##*/}" ] &&
            runuser -u "$2" -- cat "$_udw" 2>/dev/null | cmp -s - "$R/etc/skel/${_udw##*/}" && continue
        [ -n "${2:-}" ] && [ "$1" = "$(undo_home "$2")" ] && undo_login_trace "$_udw" && continue
        ! undo_has after "$_udp" || UDW_OURS=1
        return 1
    done
    return 0
}
# undo_home USER: the home directory of USER (under the root of the tests).
undo_home() {
    _uhd=$(getent passwd "$1" | cut -d: -f6)
    case $_uhd in "$R"/*) ;; /*) _uhd=$R$_uhd ;; esac
    printf '%s\n' "$_uhd"
}
# undo_login_trace PATH: what Ubuntu itself leaves in the home of an account on its login and first sudo, which the ssh step
# asks for: the empty ~/.sudo_as_admin_successful, ~/.cache with nothing but the empty motd.legal-displayed (or nothing), and
# ~/.bash_history. Regular files and a directory, no links; a marker that is not empty is not such a trace.
undo_login_trace() {
    [ ! -L "$1" ] || return 1
    case ${1##*/} in
        .sudo_as_admin_successful) [ -f "$1" ] && [ ! -s "$1" ] ;;
        .bash_history) [ -f "$1" ] ;;
        .cache)
            [ -d "$1" ] || return 1
            for _ult in "$1"/* "$1"/.[!.]* "$1"/..?*; do
                [ -e "$_ult" ] || [ -L "$_ult" ] || continue
                [ "${_ult##*/}" = motd.legal-displayed ] && [ -f "$_ult" ] && [ ! -L "$_ult" ] && [ ! -s "$_ult" ] || return 1
            done ;;
        *) return 1 ;;
    esac
}
undo_users_back() {
    # The homes of the accounts that go, as "HOME USER" lines: their copies of /etc/skel go with them (in --plan they are still there).
    UNDO_HOMES_GONE=
    for _uun in $(undo_lines user | undo_reverse); do
        id "$_uun" >/dev/null 2>&1 || continue
        if [ "$UNDO_ACCESS_KEPT" = 1 ] && [ "$_uun" != "$CERT_USER" ]; then
            undo_left "the account $_uun: it stays with the access that stays"; continue
        fi
        if ! undo_user_ours "$_uun"; then
            undo_left "the account $_uun: not shown to be the one the installation created (its user ID is not the recorded one, or it does not carry the mark of the installation): it and its files are not touched"; continue
        fi
        _uuh=$(getent passwd "$_uun" | cut -d: -f6)
        case $_uuh in "$R"/*) ;; /*) _uuh=$R$_uuh ;; esac
        if [ "$_uun" = "$CERT_USER" ] && [ -d "$R$CERT_DIR" ] && ! undo_dir_would_empty "$R$CERT_DIR"; then
            undo_left "the account $_uun: $CERT_DIR holds files that are not the installer's (delivered certificates)"; continue
        fi
        if [ -n "$_uuh" ] && [ -d "$_uuh" ]; then
            if ! undo_has dir "${_uuh#"$R"}"; then
                undo_left "the account $_uun: its home directory was not created by the installation"; continue
            fi
            if ! undo_dir_would_empty "$_uuh" "$_uun"; then
                if [ "$UDW_OURS" = 1 ]; then undo_left "the account $_uun: its home directory holds files of the installation that stay"
                else undo_left "the account $_uun: its home directory holds files that are not the installer's"; fi
                continue
            fi
            for _uuf in "$_uuh"/* "$_uuh"/.[!.]*; do
                [ -f "$_uuf" ] && [ ! -L "$_uuf" ] && [ -f "$R/etc/skel/${_uuf##*/}" ] || continue
                undo_do "remove ${_uuf#"$R"} (a copy of /etc/skel)" undo_rm "$_uuf" "$_uun" || :
            done
            # What Ubuntu left there on the login and sudo of the account, as the account (no link is followed).
            for _uuf in "$_uuh"/.sudo_as_admin_successful "$_uuh"/.bash_history "$_uuh"/.cache; do
                [ -e "$_uuf" ] && undo_login_trace "$_uuf" || continue
                if [ -d "$_uuf" ]; then
                    undo_do "remove ${_uuf#"$R"} (left by the login of the account)" \
                        runuser -u "$_uun" -- sh -c '[ ! -L "$1" ] && rm -f "$1/motd.legal-displayed" && rmdir "$1"' sh "$_uuf" || :
                else
                    undo_do "remove ${_uuf#"$R"} (left by the login of the account)" undo_rm "$_uuf" "$_uun" || :
                fi
            done
            UNDO_HOMES_GONE="$UNDO_HOMES_GONE$_uuh $_uun$NL"
        fi
        undo_do "remove the account $_uun (created by the installation)" userdel "$_uun" || :
    done
    for _uun in $(undo_lines group | awk '{ print $1 ":" $2 }'); do
        printf ' %s ' "$(id -Gn "${_uun%%:*}" 2>/dev/null)" | grep -q " ${_uun#*:} " || continue
        if undo_has user "${_uun%%:*}" && ! undo_user_ours "${_uun%%:*}"; then
            undo_left "${_uun%%:*} stays in the group ${_uun#*:}: not the account the installation created"; continue
        fi
        if [ "$UNDO_ACCESS_KEPT" = 1 ]; then
            undo_left "${_uun%%:*} stays in the group ${_uun#*:}: it stays with the access that stays"; continue
        fi
        undo_do "take ${_uun%%:*} out of the group ${_uun#*:} again" gpasswd -d "${_uun%%:*}" "${_uun#*:}" || :
    done
}
# undo_dir_account DIR: the account the installation created that still exists and has its home at DIR, or under it (~/.ssh).
undo_dir_account() {
    for _uda in $(undo_lines user | awk '{ print $1 }'); do
        id "$_uda" >/dev/null 2>&1 || continue
        _udh=$(getent passwd "$_uda" | cut -d: -f6); _udh=${_udh#"$R"}
        [ -n "$_udh" ] && [ "$_udh" != / ] || continue
        case $1 in "$_udh"|"$_udh"/*) printf '%s\n' "$_uda"; return 0 ;; esac
    done
    return 1
}
undo_dirs_back() {
    for _udd in $(undo_lines dir | undo_reverse); do
        [ -d "$R$_udd" ] && [ ! -L "$R$_udd" ] || continue
        _udu=$(printf '%s' "$UNDO_HOMES_GONE" | awk -v h="$R$_udd" '$1 == h { print $2; exit }')
        if undo_dir_would_empty "$R$_udd" "$_udu"; then undo_do "remove the directory $_udd (created by the installation)" rmdir "$R$_udd" || :
        elif _udk=$(undo_dir_account "$_udd"); then undo_left "$_udd: it stays with the account $_udk"
        elif [ "$UDW_OURS" = 1 ]; then undo_left "$_udd: a directory the installation created holds files of the installation that stay"
        else undo_left "$_udd: a directory the installation created holds files that are not the installer's"; fi
    done
    _udm=$(undo_lines dirmeta)
    while read -r _udd _udmm _udmu _udmg _udmi; do
        [ -n "$_udd" ] && { [ -e "$R$_udd" ] || [ -L "$R$_udd" ]; } || continue
        # The way to the keys of the access that stays (~/.ssh and the home above it) keeps its mode and owner, whether or not
        # the key file changed: sshd with StrictModes would refuse the keys otherwise, and that may be the only administrative login.
        if [ "$UNDO_ACCESS_KEPT" = 1 ] && { case $_udd in */.ssh) true ;; *) [ -d "$R$_udd/.ssh" ] ;; esac; }; then
            undo_left "$_udd: its mode and owner stay with the keys of the access that stays"
            continue
        fi
        if [ -L "$R$_udd" ] || [ ! -d "$R$_udd" ] || [ "$(stat -c '%d:%i' "$R$_udd" 2>/dev/null)" != "${_udmi:-none}" ]; then
            undo_left "$_udd: not the directory whose mode and owner the installation changed (replaced, or a link): its mode and owner are not changed"
            continue
        fi
        [ "$(stat -c '%a %u %g' "$R$_udd" 2>/dev/null)" != "$_udmm $_udmu $_udmg" ] || continue
        # In the directory itself (cd -P, then the same device and inode again): a link put there meanwhile changes nothing. The
        # owner first: a change of owner may clear set-ID bits, which the mode then gives back exactly.
        # shellcheck disable=SC2016
        undo_do "$_udd: mode and owner as before the installation" \
            sh -c 'cd -P "$1" && [ "$(stat -c %d:%i .)" = "$2" ] && chown "$4" . && chmod "$3" .' sh "$R$_udd" "$_udmi" "$_udmm" "$_udmu:$_udmg" || :
    done <<EOF
$_udm
EOF
}

# undo_identity: the record is this server's and complete. Prints why not.
undo_identity() {
    undo_safe || { echo "the record directory ${UNDO_DIR#"$R"} is not safe (a link, or not owned by root)"; return 1; }
    [ "$(undo_meta format)" = "$UNDO_FORMAT" ] || { echo "the record has another format than this installer reads"; return 1; }
    [ "$(undo_meta machine)" = "$(undo_machine_sig)" ] || { echo "the record was made on another server (the machine ID differs)"; return 1; }
    undo_host_keys_kept || { echo "an SSH host key this server had when the installation began is gone or changed, so a new login could not show the access of before (put the old host keys back)"; return 1; }
    undo_word "$(undo_meta id)" || { echo "the record has no ID"; return 1; }
}

step_uninstall() {
    # Without a record the journal is not opened either (see below).
    if [ ! -e "$UNDO_META" ] && [ ! -L "$UNDO_META" ]; then LOG_FILE=/dev/null; fi
    case $UNINSTALL_MODE in
        plan) UNDO_RUN=plan; LOG_FILE=/dev/null; title "Uninstall plan (nothing is changed)" ;;
        apply) UNDO_RUN=apply; title "Uninstall: the server as it was before the installation" ;;
        *) die "uninstall needs --plan (what would be done; nothing is changed) or --apply (do it)" ;;
    esac
    # Without a record nothing is changed, not even the journal or the lock file (a server this installer never touched stays
    # untouched). Only a receipt shows that the server is as before; without one "nothing to remove" would be a claim it cannot
    # show (traces of an earlier version may not be recognisable), so that ends with exit code 1.
    if [ ! -e "$UNDO_META" ] && [ ! -L "$UNDO_META" ]; then
        LOG_FILE=/dev/null
        _ust=$(undo_legacy_trace)
        if [ -n "$_ust" ]; then
            warn "A version of the installer before 1.3.0 worked on this server and left no record of the server before it"
            note "first trace: $_ust"
            note "Uninstall cannot restore this server (what came before is not known): nothing was changed. Reinstall the operating system to start clean"
            return 1
        fi
        if [ -f "$UNDO_RECEIPT" ] && [ ! -L "$UNDO_RECEIPT" ]; then
            ok "This installation was removed already ($(sed -n 's/^removed //p' "$UNDO_RECEIPT" | head -n 1)): nothing to do"
            return 0
        fi
        warn "No record of an installation by this installer (1.3.0 or later) is on this server, and no receipt of an uninstall"
        note "Uninstall cannot show what to restore: nothing was changed. If an earlier version of the installer worked here, its traces were not recognised; reinstall the operating system to start clean"
        return 1
    fi
    [ "$UNDO_RUN" = plan ] || journal_and_lock
    # A run that held the lock may have finished an uninstall between the check above and the lock: read it again under the lock.
    if [ ! -e "$UNDO_META" ] && [ ! -L "$UNDO_META" ]; then
        if [ -f "$UNDO_RECEIPT" ]; then ok "This installation was removed already: nothing to do"; return 0; fi
        die "The record of the installation went while this run began; nothing was changed. Run uninstall --plan again"
    fi
    _usi=$(undo_identity) || { warn "Uninstall refuses: $_usi. Nothing was changed"; return 1; }
    UNDO_ID=$(undo_meta id)
    kv "Installation" "$UNDO_ID, version $(undo_meta artifact), begun $(undo_meta started)"
    if [ "$UNDO_RUN" = apply ]; then
        if apt_busy; then die "Another package manager is at work (apt, dpkg or unattended-upgrades): wait until it has finished, then run again; nothing was changed"; fi
        if [ ! -e "$UNDO_ACCESS" ] && { [ "$(systemctl is-active "$SSH_RB_UNIT.timer" 2>/dev/null)" = active ] ||
            [ "$(systemctl is-active "$SSH_RB_UNIT.service" 2>/dev/null)" = active ]; }; then
            die "An automatic SSH rollback is still pending ($SSH_RB_UNIT.timer, at most $SSH_RB_SECONDS s): let it run or confirm its change first; nothing was changed"
        fi
        undo_put_note "$UNDO_BUSY" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" ||
            die "Could not record that the uninstall begins (a full disk?); nothing was changed"
        logf "=== uninstall of $UNDO_ID"
    elif [ -e "$UNDO_BUSY" ]; then
        note "an uninstall of this installation began $(cat "$UNDO_BUSY" 2>/dev/null) and has not finished: --apply goes on with it"
    fi
    undo_node_back
    if [ -z "$UNDO_BLOCK" ]; then
        undo_acl_back
        undo_web_back
        undo_system_back
        undo_docker_back
        if [ "$UNDO_RUN" = apply ]; then
            undo_access_back; _usa=$?
            [ "$_usa" = 0 ] || return "$_usa"
        else
            undo_access_back
        fi
        sect "Accounts, files and directories of the installation"
        if [ "$UNDO_ACCESS_KEPT" = 1 ]; then
            # The access stays whole: no SSH file goes back outside the rollback timer (the later pass over all files skips them).
            UNDO_SEEN="$UNDO_SEEN $SSH_RB_FILES"
            # The keys, the sudo membership and the accounts of the administrators stay with the access that stays: of the
            # accounts it created and of those that were there (they may be the only administrative login left).
            # Not the delivery key of the certificate receiver: it is no administrative access, and its account goes as usual.
            for _usf in $(undo_lines after | awk -v c="/home/$CERT_USER/" '$1 ~ /\/\.ssh\/authorized_keys$/ && index($1, c) != 1 { print $1 }'); do
                UNDO_SEEN="$UNDO_SEEN $_usf"
            done
        fi
        # An account of the same name that replaced one the installation created is somebody else's: its files stay as they are.
        for _usu in $(undo_lines user | awk '{ print $1 }'); do
            id "$_usu" >/dev/null 2>&1 && ! undo_user_ours "$_usu" || continue
            _ush=$(getent passwd "$_usu" | cut -d: -f6); _ush=${_ush#"$R"}
            [ -n "$_ush" ] && [ "$_ush" != / ] || continue
            for _usf in $(undo_lines after | awk -v d="$_ush/" 'index($1, d) == 1 { print $1 }'); do UNDO_SEEN="$UNDO_SEEN $_usf"; done
        done
        undo_files '*'
        undo_users_back
        undo_dirs_back
        if [ "$UNDO_RUN" = apply ] && { [ -e "$R$SSH_RB_DIR" ] || [ -e "$R/etc/systemd/system/$SSH_RB_UNIT.timer" ] ||
            [ -e "$R/etc/systemd/system/$SSH_RB_UNIT.service" ]; }; then
            undo_left "the SSH rollback ($SSH_RB_DIR, $SSH_RB_UNIT.timer) is not cleaned up: its timer removes it, or remove it from the console once SSH works"
        fi
    fi
    undo_exceptions
    if [ "$UNDO_RUN" = plan ]; then
        rule
        if [ -n "$UNDO_BLOCK" ]; then warn "--apply would stop: $UNDO_BLOCK"; return 1; fi
        if [ -n "$UNDO_LEFT" ]; then warn "--apply would leave what is marked \"stays\" (the result would be partial)"
        else ok "--apply would put the server back as it was before the installation"; fi
        return 0
    fi
    if [ -n "$UNDO_LEFT" ]; then
        rule
        warn "Uninstall is partial. What stays:"
        printf '%s' "$UNDO_LEFT" | sed 's/^/     - /' >&2
        note "The record stays: once what is named above is resolved, run sh install.sh uninstall --apply again"
        logf "=== uninstall partial"
        return 4
    fi
    rm -rf "$PENDING_DIR" "$STAGE_DIR" "$NODE_STATE" || die "Could not remove the state of the installer"
    undo_put_note "$UNDO_RECEIPT" "removed $(date -u +%Y-%m-%dT%H:%M:%SZ) installation $UNDO_ID$(undo_held_units)" || die "Could not write the receipt (a full disk?)"
    rm -rf "$UNDO_DIR" || die "Could not remove the record ${UNDO_DIR#"$R"}"
    sync -f "$STATE_DIR" 2>/dev/null || :
    rule
    ok "The server is as it was before the installation (except what stays on purpose, listed above)"
    logf "=== uninstall complete"
    return 0
}

# ---------------------------------------------------------------- help and demonstration

usage() {
    banner
    cat <<EOF

${C_B}Usage:${C_0}  sudo sh install.sh [options] [action]

${C_Y}${C_B}Install${C_0}
  ${C_C}full${C_0}            the whole installation: preflight, the steps below in order, a report (needs the parameters)
  ${C_C}redeploy${C_0}        the same for an existing node on a new or reinstalled server (another closing checklist)
  ${C_C}preflight${C_0}       read-only checks of the server (OS, resources, network, ports)
  ${C_C}base${C_0}            packages and upgrade            ${C_C}system${C_0}    BBR, journald, NTP
  ${C_C}hostname${C_0}        host name and /etc/hosts        ${C_C}firewall${C_0}  UFW
  ${C_C}fail2ban${C_0}        SSH protection                  ${C_C}docker${C_0}    Docker
  ${C_C}apiacl${C_0}          node API port: panel only       ${C_C}certsync${C_0}  certificate receiver
  ${C_C}nginx${C_0}           SelfSNI and default site        ${C_C}haproxy${C_0}   SNI routing
  ${C_C}node${C_0}            the node container
${C_Y}${C_B}Access and control${C_0}
  ${C_C}ssh${C_0}             administrator, keys, close root and password login once an administrator can log in (not in full)
  ${C_C}rename${C_0}          rename the node on this server (NODE_DOMAIN = new, RENAME_FROM, RENAME_ALIAS)
  ${C_C}verify${C_0}          read-only checks of a finished node (exit code 2 on a failure)
${C_Y}${C_B}Uninstall${C_0}
  ${C_C}uninstall --plan${C_0}   what uninstall would remove, put back, keep, and what blocks it (changes nothing)
  ${C_C}uninstall --apply${C_0}  the server as before this installation; the same command goes on after an interruption
                     (exit codes: 0 done, 1 refused or stopped, 3 a new login has to show the access, 4 partial)
  ${C_C}uninstall --apply --access-confirmed${C_0}  run in the new SSH session that shows the access
${C_Y}${C_B}Help${C_0}
  ${C_C}menu${C_0}  ${C_C}help${C_0}  ${C_C}version${C_0}  ${C_C}demo${C_0} (shows the appearance, changes nothing)

${C_B}Options:${C_0}  --env-file FILE (NAME=value lines, mode 600, never executed)   --non-interactive
             --secret-file NAME=PATH (a secret from a file, mode 600: SECRET_KEY, NEW_USER_PASSWORD; same as NAME_FILE=PATH)
${C_B}Parameters${C_0} (environment, --env-file, or the saved $CONF_FILE):
$(printf '%s\n' "$PARAM_NAMES" | fold -s -w 68 | sed 's/ *$//; s/^/  /')
${C_B}Display:${C_0}  NO_COLOR=1  SW_ASCII=1  SW_VERBOSE=1  SW_NONINTERACTIVE=1
${C_GR}Journal: $LOG_FILE   Exit codes: 0 success, 1 stopped on an error, 2 the checks found a failure${C_0}

EOF
}

ui_demo() {
    banner
    title "Appearance demo (nothing is changed)"
    log "An information message"
    ok "An action succeeded"
    warn "A warning"
    note "A note (grey)"
    kv "Parameter" "value"
    kv "A longer parameter name" "value 2"
    sect "Checks"
    R_OK=0; R_WARN=0; R_FAIL=0
    res ok "Services" "active, enabled"
    res warn "SelfSNI certificate" "self-signed: the real certificate has not been delivered yet"
    res fail "Node API port: DOCKER-USER rules" "no rules: the port is open to everybody"
    res_summary
    printf '\n'
    run_cmd "A long operation (example)" sleep 1
    run_cmd "A failing operation (example)" sh -c 'echo "output line 1"; echo "output line 2"; exit 3' || true
    printf '\n'
    todo 1 "An item of the closing checklist"
    todoc "the continuation of an item, grey"
}

# ---------------------------------------------------------------- menu

dot_unit() {  # dot_unit unit [label]
    _du=$1; _dn=${2:-$1}
    if [ "$(systemctl is-active "$_du" 2>/dev/null)" = active ]; then
        printf '  %s%s%s %s' "$C_G" "$S_DOT" "$C_0" "$_dn"
    elif systemctl cat "$_du" >/dev/null 2>&1; then
        printf '  %s%s%s %s' "$C_R" "$S_DOT" "$C_0" "$_dn"
    else
        printf '  %s%s %s%s' "$C_GR" "$S_RING" "$_dn" "$C_0"
    fi
}

dash_status() {
    printf '  %sState%s' "$C_GR" "$C_0"
    dot_unit docker
    dot_unit nginx
    dot_unit haproxy
    dot_unit fail2ban
    if node_docker ps --format '{{.Names}}' 2>/dev/null | grep -qx "$NODE_CONTAINER"; then
        printf '  %s%s%s node' "$C_G" "$S_DOT" "$C_0"
    elif command -v docker >/dev/null 2>&1; then
        printf '  %s%s%s node' "$C_R" "$S_DOT" "$C_0"
    else
        printf '  %s%s node%s' "$C_GR" "$S_RING" "$C_0"
    fi
    if iptables -S DOCKER-USER 2>/dev/null | grep -q -- '--ctorigdstport'; then
        printf '  %s%s%s acl' "$C_G" "$S_DOT" "$C_0"
    else
        printf '  %s%s acl%s' "$C_GR" "$S_RING" "$C_0"
    fi
    printf '\n  %s%s%s running   %s%s%s stopped   %s%s not installed%s\n' "$C_G" "$S_DOT" "$C_0" "$C_R" "$S_DOT" "$C_0" "$C_GR" "$S_RING" "$C_0"
}

mi() { printf '  %s%2s%s  %s%s%s\n' "$C_C$C_B" "$1" "$C_0" "$C_W" "$2" "$C_0"; }

pause_menu() { printf '\n  %sEnter: back to the menu%s ' "$C_GR" "$C_0" >&4; IFS= read -r _x <&3 || exit 0; }

# A step runs in a subshell: a die inside it returns to the menu instead of closing the installer.
run_step() {
    ( "$@" ) || warn "The step ended with an error (journal: $LOG_FILE)"
    pause_menu
}

menu() {
    while :; do
        banner
        printf '\n'
        dash_status
        sect "INSTALL"
        mi 1 "Full installation of a new node (preflight, steps, report)"
        mi 2 "Redeploy an existing node (reinstalled OS or a new server)"
        mi 3 "Preflight checks of the server"
        sect "STEPS ONE BY ONE"
        mi 4 "Base packages and upgrade"
        mi 5 "System tuning: BBR, journald, NTP"
        mi 6 "Host name and /etc/hosts"
        mi 7 "Firewall (UFW)"
        mi 8 "fail2ban for SSH"
        mi 9 "Docker"
        mi 10 "Node API port open to the panel only (DOCKER-USER and UFW)"
        mi 11 "Certificate receiver (restricted rsync key)"
        mi 12 "nginx: SelfSNI site and default site"
        mi 13 "HAProxy: SNI routing"
        mi 14 "Remnawave node container"
        sect "ACCESS"
        mi 15 "SSH: administrator, keys, close root login"
        mi 16 "Rename the node on this server"
        sect "CHECK"
        mi 17 "Verify the node"
        printf '\n  %s 0  Exit%s\n\n' "$C_GR" "$C_0"
        printf ' %sChoice%s: ' "$C_C$C_B" "$C_0" >&4
        IFS= read -r _c <&3 || exit 0
        case "$_c" in
            1) run_step step_full ;;
            2) INSTALL_MODE=redeploy; run_step step_full; INSTALL_MODE=new ;;
            3) run_step step_preflight ;;
            4) run_step step_base ;;
            5) run_step step_system ;;
            6) run_step step_hostname ;;
            7) run_step step_firewall ;;
            8) run_step step_fail2ban ;;
            9) run_step step_docker ;;
            10) run_step step_apiacl ;;
            11) run_step step_certsync ;;
            12) run_step step_nginx ;;
            13) run_step step_haproxy ;;
            14) run_step step_node ;;
            15) run_step step_ssh ;;
            16) run_step rename_menu ;;
            17) run_step step_verify ;;
            0|q) exit 0 ;;
            *) warn "There is no such item" ;;
        esac
    done
}

# ---------------------------------------------------------------- main

# Tests source this file for its functions.
[ "${SW_SOURCE_ONLY:-0}" = 1 ] && return 0

# Who holds the installer lock. The lock is the kernel's (flock): it ends with the last process that holds the file open, so the
# file itself is never stale and is never removed. The holder is a run of the installer, or a command that an interrupted run
# started and that still runs (it inherited the lock); either ends by itself.
lock_holders() {
    if ! command -v fuser >/dev/null 2>&1; then
        printf 'the lock %s is held by a live process (install psmisc for fuser to see which)' "$LOCK_FILE"
        return 0
    fi
    _lh_list=
    for _lh in $(fuser "$LOCK_FILE" 2>/dev/null); do
        _lh=${_lh%%[!0-9]*}
        [ -n "$_lh" ] && [ "$_lh" != "$$" ] || continue
        _lh_name=$(cat "/proc/$_lh/comm" 2>/dev/null) || _lh_name=unknown
        _lh_list="$_lh_list${_lh_list:+, }PID $_lh ($_lh_name)"
    done
    printf 'the lock %s is held by %s; when that is not an installer run, it is a command an interrupted run left: wait for it to end' \
        "$LOCK_FILE" "${_lh_list:-a process that has just ended (try again)}"
}

# journal_and_lock: the journal is open (mode 600) and this run holds the lock of the installer.
journal_and_lock() {
    mkdir -p "$(dirname "$LOG_FILE")" "$(dirname "$LOCK_FILE")" 2>/dev/null
    ( umask 077; : >>"$LOG_FILE" ) 2>/dev/null || die "Cannot write the journal $LOG_FILE"
    chmod 600 "$LOG_FILE" 2>/dev/null
    # One installer at a time: two runs would write the same files.
    if command -v flock >/dev/null 2>&1; then
        exec 9>"$LOCK_FILE" || die "Cannot open the lock file $LOCK_FILE"
        flock -n 9 || die "Another run of the installer is in progress: $(lock_holders)"
    fi
}

main() {
    ACTION=
    SW_ENV_FILE=${SW_ENV_FILE:-}
    NONINTERACTIVE=${SW_NONINTERACTIVE:-0}
    case $NONINTERACTIVE in 0|1) ;; *) die "SW_NONINTERACTIVE must be 0 or 1" ;; esac
    while [ $# -gt 0 ]; do
        case $1 in
            --env-file) [ $# -ge 2 ] || die "--env-file needs a file name"; SW_ENV_FILE=$2; shift 2 ;;
            --env-file=*) SW_ENV_FILE=${1#*=}; shift ;;
            --secret-file) [ $# -ge 2 ] || die "--secret-file needs NAME=PATH"; secret_file_option "$2"; _opt_secret=1; shift 2 ;;
            --secret-file=*) secret_file_option "${1#*=}"; _opt_secret=1; shift ;;
            --non-interactive) NONINTERACTIVE=1; shift ;;
            --plan) UNINSTALL_MODE=plan; shift ;;
            --apply) UNINSTALL_MODE=apply; shift ;;
            --access-confirmed) ACCESS_CONFIRMED=1; shift ;;
            -h|--help) ACTION=help; shift ;;
            -V|--version) ACTION=version; shift ;;
            --) shift; break ;;
            -*) die "Unknown option: $1 (help: sh install.sh help)" ;;
            *) [ -z "$ACTION" ] || die "Only one action may be given"; ACTION=$1; shift ;;
        esac
    done
    [ $# -eq 0 ] || die "Only one action may be given"
    [ -n "$ACTION" ] || ACTION=menu
    # shellcheck source=/dev/null
    [ -r "$R/etc/os-release" ] && . "$R/etc/os-release"

    # These three need no root and change nothing.
    case $ACTION in
        help) usage; exit 0 ;;
        version) echo "Swellwright node installer $INSTALLER_VERSION"; exit 0 ;;
        demo) LOG_FILE=/dev/null; ui_demo; exit 0 ;;
    esac

    case $ACTION in
        menu|full|redeploy|preflight|base|system|hostname|firewall|fail2ban|docker|apiacl|certsync|nginx|haproxy|node|verify|ssh|rename|uninstall) ;;
        *) die "Unknown action: $ACTION (help: sh install.sh help)" ;;
    esac
    if [ "$ACTION" = uninstall ]; then
        # --plan writes nothing, not even the journal.
        [ "$UNINSTALL_MODE" = apply ] || LOG_FILE=/dev/null
        [ -n "$UNINSTALL_MODE" ] || die "uninstall needs --plan (what would be done; nothing is changed) or --apply (do it)"
        [ "$UNINSTALL_MODE" = apply ] || [ "$ACCESS_CONFIRMED" = 0 ] || die "--access-confirmed belongs to uninstall --apply"
        [ -z "$SW_ENV_FILE" ] && [ -z "${_opt_secret:-}" ] ||
            die "uninstall reads no parameters: it works from the record of the installation (no --env-file or --secret-file)"
    elif [ -n "$UNINSTALL_MODE" ] || [ "$ACCESS_CONFIRMED" = 1 ]; then
        die "--plan, --apply and --access-confirmed belong to the action uninstall"
    fi
    [ "$RUN_UID" = 0 ] || [ -n "$R" ] || die "Root is needed: sudo sh install.sh $ACTION"

    # The read-only actions never ask anything, so they never need a terminal.
    case $ACTION in preflight|verify) NONINTERACTIVE=1 ;; esac
    [ "$UNINSTALL_MODE" != plan ] || NONINTERACTIVE=1
    if [ "$NONINTERACTIVE" != 1 ]; then
        _tin=/dev/tty; _tout=/dev/tty
        if [ -n "$R" ]; then _tin=${SW_TTY_IN:-$_tin}; _tout=${SW_TTY_OUT:-$_tout}; fi
        if ! ( exec 3<"$_tin" 4>>"$_tout" ) 2>/dev/null; then
            die "There is no terminal to ask on: run with --non-interactive and the parameters in the environment or in an --env-file file"
        fi
        exec 3<"$_tin" 4>>"$_tout"
    elif [ "$ACTION" = menu ]; then
        die "The menu needs a terminal"
    fi

    # Uninstall reads no parameter and no secret; --plan writes nothing, not even the journal (uninstall --apply opens it).
    if [ "$ACTION" = uninstall ]; then step_uninstall; exit $?; fi
    journal_and_lock
    if [ -r "$R/etc/os-release" ]; then
        case "${ID:-}" in ubuntu|debian) ;; *) warn "Written for Debian and Ubuntu, found: ${PRETTY_NAME:-unknown}" ;; esac
    fi
    logf "=== swellwright-node-installer $INSTALLER_VERSION, action: $ACTION"

    # Parameters: what was given beats an env file, which beats the saved configuration, which beats a default.
    if [ -n "$SW_ENV_FILE" ]; then
        check_env_file "$SW_ENV_FILE"
        load_params_file "$SW_ENV_FILE" strict
    fi
    _supplied_panel=${PANEL_ALLOW_IP:-}
    [ -f "$CONF_FILE" ] && load_params_file "$CONF_FILE" lenient
    if [ -z "$_supplied_panel" ] && [ -f "$R$API_ACL_CONF" ]; then
        PANEL_ALLOW_IP=$(confirmed_panel)
    fi
    case $ACTION in preflight|verify) ;; *) resolve_secret_files ;; esac
    apply_defaults
    validate_params
    # A changing action makes or checks the record of the server before the installation first, then starts from a clean
    # installer state (staging copies and holds a killed run left are removed).
    case $ACTION in preflight|verify) ;; *) undo_init; state_clean ;; esac

    case $ACTION in
        menu) menu ;;
        full) step_full ;;
        redeploy) INSTALL_MODE=redeploy; step_full ;;
        preflight) step_preflight ;;
        base) step_base ;;
        hostname) step_hostname ;;
        firewall) step_firewall ;;
        docker) step_docker ;;
        apiacl) step_apiacl ;;
        system) step_system ;;
        fail2ban) step_fail2ban ;;
        certsync) step_certsync ;;
        nginx) step_nginx ;;
        haproxy) step_haproxy ;;
        node) step_node ;;
        verify) step_verify ;;
        ssh) step_ssh ;;
        rename) step_rename ;;
    esac
    exit $?
}

main "$@"
