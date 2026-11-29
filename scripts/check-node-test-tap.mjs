import { readFileSync } from 'node:fs';

/** Validate the summary and directives from Node's built-in TAP reporter. */
export function assertCompleteTap(report) {
  if (
    !/^TAP version 13\r?\n/u.test(report) ||
    /^[ \t]*(?:not )?ok \d+ - .* # (?:SKIP|TODO)\b/imu.test(report)
  ) {
    throw new Error('The required test run has no TAP header or skipped tests or suites.');
  }

  const counters = new Map();
  for (const line of report.split(/\r?\n/u)) {
    const match = /^# (tests|pass|fail|cancelled|skipped|todo)\b(.*)$/u.exec(line);
    if (!match) continue;
    const [, key, raw] = match;
    const count = Number(raw);
    if (counters.has(key) || !/^ (?:0|[1-9]\d*)$/u.test(raw) || !Number.isSafeInteger(count)) {
      throw new Error('The required test run has invalid TAP counters.');
    }
    counters.set(key, count);
  }
  const total = counters.get('tests');
  if (
    !total ||
    counters.get('pass') !== total ||
    ['fail', 'cancelled', 'skipped', 'todo'].some((name) => counters.get(name) !== 0)
  ) {
    throw new Error('The required test run is incomplete or does not have all tests passing.');
  }
  return total;
}

if (import.meta.main) {
  try {
    const count = assertCompleteTap(readFileSync(0, 'utf8'));
    console.log(`Node tests: ${count} passed, no skips or TODOs.`);
  } catch {
    console.error('The required Node test run is incomplete or not fully passing.');
    process.exitCode = 1;
  }
}
