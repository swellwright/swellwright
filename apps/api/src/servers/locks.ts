/**
 * An arbitrary constant: one transaction at a time changes the inventory, so the limits hold and the destination of a
 * server (its address, port, pinned keys and approvals) is never seen half changed. A read that sends a secret takes it
 * shared (ADR 0051), a change takes it exclusive.
 */
export const SERVERS_LOCK_KEY = 7_761_239;
