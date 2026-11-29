import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { findEngineFile } from '../scripts/prisma-engine.mjs';

it('selects only the exact engine for the current binary target, not another engine or backup', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sw-engine-selection-'));
  try {
    await writeFile(join(directory, 'schema-engine-debian-openssl-3.0.x'), 'other platform');
    await writeFile(join(directory, 'schema-engine-windows.exe.old'), 'backup');
    assert.equal(findEngineFile(directory, 'windows'), undefined);
    const target = join(directory, 'schema-engine-windows.exe');
    await writeFile(target, 'inert file');
    assert.equal(findEngineFile(directory, 'windows'), target);
    assert.equal(findEngineFile(directory, 'linux-arm64-openssl-3.0.x'), undefined);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
