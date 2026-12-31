/**
 * The first steps of connecting a clean server (apps/web/src/enrollment, ADR 0060): confirm the host key, then one
 * read-only look with the stored password. The names of the checks are keyed by `ENROLLMENT_CHECK_IDS`, the sentences
 * by `ENROLLMENT_CHECK_CODES` (the contracts); the values the server reported are filled into the sentence.
 */
export const connect = {
  title: 'Connect {{name}}',
  subtitle:
    'Swellwright knows a new server by its address, root and one password. These steps only look: nothing is installed or changed on the server.',
  vaultHint:
    'The password is taken from the vault. Store it there as an SSH password secret, add an access entry for root with it, and approve it for this server in the SSH destinations card below. Typing it here is not needed and not possible.',
  step: 'Step {{number}}',
  loadFailedTitle: 'The state of the connection could not be read',
  loadFailedText: 'Try again.',
  readForbidden: 'Your role may not read the servers.',

  hostKey: {
    title: 'Confirm the host key',
    subtitle:
      'Read the key the server shows, compare its fingerprint with the one in your hosting console, and confirm it yourself. The password is never sent to a key that was not confirmed.',
    read: 'Read the key',
    again: 'Read it again',
    reading: 'Reading the key of {{address}}:{{port}}…',
    readFailed: 'The key could not be read',
    algorithm: 'Algorithm',
    fingerprint: 'Fingerprint',
    statuses: {
      new: 'Not pinned yet',
      pinned: 'Pinned already',
      differs: 'Differs from the pinned key',
    },
    confirm: 'This is the key I expected: confirm',
    replace: 'Replace the pinned key and confirm',
    differsTitle: 'The server shows another key than the one pinned',
    differsText:
      'This is expected only if its operating system was reinstalled. Otherwise somebody else may be answering. Replacing revokes the pinned keys and asks for the approval of the password again.',
    confirmed: 'Confirmed',
    confirmedBy: 'Confirmed by {{name}}, {{time}}',
    confirmedRevision: 'For revision {{revision}} of the destination',
    unconfirmed: 'Not confirmed',
    unconfirmedText:
      'No person has confirmed the pinned key for this destination. Read the key and confirm it.',
    toastConfirmed: 'The key of {{name}} is confirmed.',
    toastFailed: 'The key could not be confirmed',
    mismatchTitle: 'The server shows another key now',
    mismatchText:
      'Nothing was pinned or confirmed. Read the key again and compare the new fingerprint.',
    staleScan:
      'The destination changed after the key was read. Read the key again before confirming.',
  },

  check: {
    title: 'Check the server',
    subtitle:
      'One login with the stored password, one fixed read-only look. It is made once; it is not repeated by itself.',
    access: 'Login entry',
    noEntry:
      'There is no usable entry: add an access entry for root with an SSH password secret in the Access card below.',
    entryLabel: 'root · password {{secret}}',
    notEligible: 'Not a root password login',
    approval: 'Approval of the password for this server',
    approved: 'Approved',
    notApproved: 'Not approved',
    approvalHint:
      'Approving is a separate decision in the SSH destinations card below. Confirming the key does not approve it.',
    run: 'Log in once and check',
    running: 'Checking {{name}}…',
    needConfirmation: 'Confirm the host key first.',
    needApproval: 'Approve the password for this server first.',
    needEntry: 'Choose a login entry.',
    forbidden: 'Your role may not run commands on servers.',
    failedTitle: 'The check did not run',
    unknownTitle: 'The outcome of this check is not known',
    unknownText:
      'The server may or may not have been contacted. The same request is never logged in again; look at the server before starting a new check.',
    busyText: 'Another check of this server is under way. Wait for it to end.',
    lastAttempt: 'Last attempt',
    attemptStates: {
      reserved: 'Under way',
      refused: 'Refused before anything was sent',
      login_failed: 'The login did not work',
      unreadable: 'Not readable',
      checked: 'Checked',
      lost: 'Outcome not recorded',
    },
    staleReport: 'This report is for an earlier destination: check the server again.',
    when: '{{time}}, {{ms}} ms',
    outcomes: {
      checked: 'The server answered',
      login_failed: 'The login did not work',
      unreadable: 'The answer could not be read',
    },
    loginErrors: {
      unreachable: 'The server could not be reached.',
      timeout: 'The server did not answer in time.',
      authentication_failed:
        'The server refused the password. Exactly one attempt was made and nothing else was tried.',
      unexpected: 'The login failed for another reason.',
    },
    unreadableText:
      'The login worked, but the answer was cut off or was not the output of the check. Nothing is reported as fine.',
    verdicts: {
      ready: 'Ready: every check was made and none blocks',
      blocked: 'Blocked: something stops the installation',
      incomplete: 'Incomplete: nothing blocks, but a check could not be made',
    },
    statuses: {
      ok: 'As needed',
      will_fix: 'The installation fixes it',
      warning: 'Warning',
      blocks: 'Blocks',
      unchecked: 'Not checked',
    },
    clock: 'Clock of the server: {{utc}} ({{skew}} s from this server)',
    clockUnknown: 'Clock of the server: not readable',
    interpreter: 'Interpreter /usr/bin/python3: {{version}}',
    os: 'System: {{name}}',
    profiles: {
      ubuntu_24_04: 'the profile of the product',
      installer_only: 'accepted by the installer only',
      unsupported: 'not supported',
    },
    checks: {
      identity: 'Identity',
      systemd: 'systemd',
      os: 'Operating system',
      package_manager: 'Package manager',
      architecture: 'Architecture',
      memory: 'Memory',
      disk: 'Free disk',
      network: 'Network',
      time_sync: 'Time',
      ports: 'Ports 80, 443, 8444, 62050',
      docker: 'Docker',
      existing_services: 'Existing services',
      installer_state: 'Earlier installation',
      package_state: 'Packages',
      pending_reboot: 'Reboot',
      interpreter: 'Interpreter',
      login_hooks: 'Login hooks',
    },
    codes: {
      root: 'The login is root.',
      not_root: 'The login is not root (uid {{uid}}): the installer needs root.',
      systemd_present: 'systemd is running.',
      systemd_absent: 'systemd is not running: the installer drives its services.',
      os_supported: 'Ubuntu 24.04: the profile of the product.',
      os_installer_only:
        '{{name}}: the installer accepts it, but this product does not enroll it yet.',
      os_unsupported: '{{name}}: outside what the installer supports.',
      apt_present: 'apt is available.',
      apt_absent: 'apt is not available.',
      architecture_supported: 'Architecture {{arch}} is supported.',
      architecture_unsupported: 'This architecture is not supported.',
      memory_enough: '{{mb}} MB of memory.',
      memory_low: '{{mb}} MB of memory: the installer warns below 900 MB.',
      disk_enough: '{{free_mb}} MB free.',
      disk_low: '{{free_mb}} MB free: the installer warns below 3000 MB.',
      network_reachable: 'The repositories the installer uses answer.',
      network_unreachable: 'Do not answer: {{unreachable}}.',
      time_synchronised: 'The clock is synchronised.',
      time_not_synchronised: 'The clock is not synchronised: the installation sets it right.',
      ports_free: 'The ports are free.',
      ports_named_components:
        'Ports {{ports}} are held by listeners that call themselves components of the node. This is not proof: look at the server.',
      ports_in_use: 'Ports {{ports}} are held by something else.',
      docker_absent: 'Docker is not installed: the installation adds it.',
      docker_active: 'Docker is running.',
      docker_held_by_uninstall:
        'Docker is stopped and disabled, as an earlier uninstall leaves it. The installer starts it again only after checks of its own that this look cannot make: it is not a promise.',
      docker_inactive: 'Docker is installed and not running: the installer stops here.',
      docker_traces:
        'Docker is not installed, but its data, its unit or the state of a node is left: the installer cannot treat the server as fresh.',
      services_none: 'None of nginx, haproxy, fail2ban and ufw is present.',
      services_present: 'Present already: {{services}}.',
      installer_clean: 'No trace of an earlier installation.',
      installer_previous: '{{traces}} trace(s) of an earlier installation: not a clean server.',
      installer_in_progress: 'An installer run or an undo is in progress ({{what}}).',
      packages_ready: 'The package system is ready.',
      packages_unfinished: 'An interrupted package run: the installer finishes it.',
      packages_busy: 'Another package process is running: the installer waits for it.',
      reboot_none: 'No reboot is pending.',
      reboot_pending: 'A reboot is pending.',
      interpreter_present: 'Python {{version}} is present.',
      interpreter_missing: 'There is no usable /usr/bin/python3 ({{state}}).',
      login_no_known_hooks: 'No known login hook (not a proof that nothing runs).',
      login_hooks_found: 'The login runs something of its own: {{found}}.',
      not_readable: 'This could not be checked ({{reason}}). Nothing is claimed.',
    },
  },

  placement: {
    title: 'Place the helper',
    subtitle: 'Not available yet.',
    text: 'Staging the helper files on the server is a later step. This version only looks.',
  },

  activation: {
    title: 'Activate the helper',
    subtitle: 'Not available yet.',
    text: 'Starting the helper and installing the node are later steps. Nothing here can change the server.',
  },

  errors: {
    enrollment_host_key_unconfirmed:
      'No person confirmed the pinned key for this destination. Confirm it in step 1.',
    enrollment_access_unsupported: 'This entry is not a root login with a password.',
    enrollment_busy: 'Another check of this server is under way. Wait for it to end.',
    enrollment_deadline:
      'The time of the check ran out before a connection was made. Nothing was sent.',
    enrollment_outcome_unknown:
      'The outcome of this check was not recorded. The login is not repeated for this request: look at the server before starting another.',
    enrollment_request_mismatch: 'This request was used for another server or entry.',
    enrollment_request_refused: 'This request was refused before anything was sent. Try again.',
    secret_destination_unapproved:
      'The password is not approved for this server as it is now. Approve it in the SSH destinations card.',
    secret_expired: 'The stored password has expired. Renew it in the vault.',
    vault_sealed: 'The vault is sealed. Unseal it first.',
    destination_changed:
      'The address, the port or the pinned keys changed since you looked. Reload and start again.',
  },
} as const;
