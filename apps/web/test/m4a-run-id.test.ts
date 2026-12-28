import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { M4A_FIXTURES } from '@swellwright/contracts';

import { parseRunId } from '../src/m4a/run-id.js';

describe('the ID of a run typed on the M4a screen', () => {
  it('accepts the ID of a fixture run as it is', () => {
    const id = M4A_FIXTURES.runs.succeeded.id;
    assert.equal(parseRunId(id), id);
  });

  it('drops spaces around it and folds capitals, which the server would answer with a 404', () => {
    const id = M4A_FIXTURES.runs.lost.id;
    assert.equal(parseRunId(`  ${id.toUpperCase()}\n`), id);
  });

  it('asks for nothing when there is no ID, so the screen never says "no runs"', () => {
    for (const value of [null, undefined, '', '   ']) {
      assert.equal(parseRunId(value), null);
    }
  });

  it('does not repair what is not an ID', () => {
    const id = M4A_FIXTURES.runs.lost.id;
    for (const value of [
      'm4a',
      id.slice(1),
      `${id}0`,
      id.replaceAll('-', ''),
      `${id}/events`,
      `${id}?after=0`,
      `../${id}`,
      id.replace('0193f5a0', '0193f5aZ'),
    ]) {
      assert.equal(parseRunId(value), null, value);
    }
  });
});
