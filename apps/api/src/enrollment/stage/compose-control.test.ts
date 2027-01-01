import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';

import { parse } from 'yaml';

const read = (path: string): string =>
  readFileSync(new URL(`../../../../../deploy/compose/${path}`, import.meta.url), 'utf8');

interface Mount {
  type: string;
  source: string;
  target: string;
  read_only?: boolean;
  bind?: { create_host_path?: boolean };
}
interface Service {
  image?: string;
  profiles?: string[];
  network_mode?: string;
  networks?: string[];
  read_only?: boolean;
  cap_drop?: string[];
  entrypoint?: string[];
  volumes?: Mount[];
  environment?: Record<string, string>;
}

const control = parse(read('docker-compose.enrollment-control.yml'), { merge: true }) as {
  services: Record<string, Service>;
};

it('leaves a default installation and upgrade exactly as they were: no variable, no mount, no service', () => {
  for (const file of ['docker-compose.yml', '.env.example', 'docker-compose.dev.yml']) {
    assert.ok(!/ENROLLMENT/iu.test(read(file)), file);
  }
  const base = parse(read('docker-compose.yml'), { merge: true }) as {
    services: Record<string, Service>;
  };
  assert.ok(!Object.keys(base.services).some((name) => name.startsWith('enrollment')));
  assert.ok(!(base.services['swellwright']?.volumes ?? []).length);
});

it('shows the application the operator directory read-only and the ledger directory writable, and refuses a missing one', () => {
  const mounts = control.services['swellwright']?.volumes ?? [];
  assert.equal(mounts.length, 2);
  const operator = mounts.find(({ target }) => target.endsWith('/operator'));
  const ledger = mounts.find(({ target }) => target.endsWith('/ledger'));
  assert.equal(operator?.read_only, true);
  assert.notEqual(ledger?.read_only, true);
  for (const mount of mounts) {
    assert.equal(mount.type, 'bind');
    // A missing directory is an error at start, never an empty directory made on the spot.
    assert.equal(mount.bind?.create_host_path, false);
    assert.match(mount.source, /^\$\{SW_ENROLLMENT_CONTROL_DIR:\?[^}]+\}\/(operator|ledger)$/u);
  }
});

it('switches the interlock on in the application only, and keeps the one-off service off by default and minimal', () => {
  assert.deepEqual(Object.keys(control.services['swellwright']?.environment ?? {}).sort(), [
    'SW_ENROLLMENT_LEDGER_DIR',
    'SW_ENROLLMENT_OPERATOR_DIR',
  ]);
  const service = control.services['enrollment-control'];
  assert.deepEqual(service?.profiles, ['enrollment-control']);
  assert.equal(service.image, 'swellwright:${SW_IMAGE_TAG:-local}');
  assert.deepEqual(service.cap_drop, ['ALL']);
  assert.equal(service.read_only, true);
  assert.deepEqual(service.networks, ['backend']);
  // The tool that started a launch of its own is gone: a second launch on the database would be a second writer.
  assert.equal(control.services['enrollment-status'], undefined);
  // No secret in the file: the operator's tool reads the runtime password variable the application does, by name.
  assert.match(
    service.environment?.['SW_DATABASE_URL'] ?? '',
    /\$\{SW_DATABASE_RUNTIME_PASSWORD:\?/u,
  );
  assert.ok(
    !/(password|secret)\s*[:=]\s*[A-Za-z0-9]{8}/iu.test(
      read('docker-compose.enrollment-control.yml').replaceAll(/\$\{[^}]*\}/gu, ''),
    ),
  );
});
