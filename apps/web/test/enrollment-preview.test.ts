import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  EnrollmentStateSchema,
  HostKeyScanSchema,
  ServerListSchema,
  ServerSecretDestinationListSchema,
  ServerViewSchema,
} from '@swellwright/contracts';

import {
  PREVIEW_SCENARIO_NAMES,
  SCENARIOS,
  scenarioOf,
  scenarioServerList,
} from '../dev/enrollment-scenarios.js';
import { checkBlock } from '../src/enrollment/enrollment-model.js';

const all = PREVIEW_SCENARIO_NAMES.map((name) => SCENARIOS[name]);

describe('the made-up servers of the enrollment preview', () => {
  it('are one server each, with an ID of its own, and every one parses as the contract says', () => {
    assert.equal(new Set(all.map((scenario) => scenario.server.id)).size, all.length);
    for (const scenario of all) {
      ServerViewSchema.parse(scenario.server);
      EnrollmentStateSchema.parse(scenario.enrollment);
      HostKeyScanSchema.parse(scenario.scan);
      ServerSecretDestinationListSchema.parse(scenario.destinations);
      assert.equal(scenario.enrollment.serverId, scenario.server.id);
      assert.equal(scenario.enrollment.destinationRevision, scenario.server.sshDestinationRevision);
      assert.equal(scenarioOf(scenario.server.id), scenario);
    }
    assert.equal(ServerListSchema.parse(scenarioServerList()).servers.length, all.length);
  });

  it('show the six states the screen has to show, and the lost end beside the one under way', () => {
    const by = (name: (typeof PREVIEW_SCENARIO_NAMES)[number]) => SCENARIOS[name].enrollment;
    // The key was never confirmed.
    assert.equal(by('unconfirmed').hostKeyConfirmation, null);
    assert.equal(
      checkBlock(by('unconfirmed'), by('unconfirmed').accessCandidates[0]?.accessId ?? null, true),
      'confirmation',
    );
    // Confirmed, and the password is not approved.
    assert.notEqual(by('password-not-approved').hostKeyConfirmation, null);
    assert.equal(by('password-not-approved').accessCandidates[0]?.approved, false);
    // Ready, with warnings in the report.
    const ready = by('ready-with-warnings').lastReport;
    assert.equal(ready?.verdict, 'ready');
    assert.ok(ready.checks.some((check) => check.status === 'warning'));
    assert.deepEqual(ready.refusals, []);
    // Blocked, with checks that could not be made.
    const blocked = by('blocked-with-unchecked').lastReport;
    assert.equal(blocked?.verdict, 'blocked');
    assert.ok(blocked.checks.some((check) => check.status === 'unchecked'));
    assert.ok(blocked.refusals.length > 0);
    // The key moved: the scan differs from the pinned one, and the old report is not current.
    assert.equal(SCENARIOS['changed-key'].scan.status, 'differs');
    assert.ok(SCENARIOS['changed-key'].readKeyOnOpen);
    assert.ok(
      (by('changed-key').lastReport?.destinationRevision ?? 0) <
        by('changed-key').destinationRevision,
    );
    // Under way, and lost.
    assert.equal(by('in-progress').lastAttempt?.state, 'reserved');
    assert.equal(by('lost').lastAttempt?.state, 'lost');
  });

  it('hold nothing real: documentation addresses, invented fingerprints, no secret value', () => {
    const text = JSON.stringify(all);
    assert.ok(
      !/\b(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d+\.\d+/u.test(
        text.replaceAll('192.0.2.10', ''),
      ),
    );
    assert.ok(!/password"\s*:\s*"/iu.test(text));
    assert.ok(!/BEGIN [A-Z ]*PRIVATE KEY/u.test(text));
    for (const scenario of all) assert.equal(scenario.server.address, '192.0.2.10');
  });
});
