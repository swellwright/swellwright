import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { M4A_RUN_STATES } from '@swellwright/contracts';

import { RUN_STATES } from './run-state.js';

describe('the M4a contract and the engine', () => {
  it('list the same run states in the same order', () => {
    assert.deepEqual([...M4A_RUN_STATES], [...RUN_STATES]);
  });
});
