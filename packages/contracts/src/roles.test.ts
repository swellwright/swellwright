import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { z } from 'zod';

import { buildOpenApi } from './openapi.js';
import type { RouteDef } from './routes.js';
import {
  AUDIT_ACTIONS,
  AuditDetailsSchema,
  ERROR_CODES,
  STEP_UP_PERMISSIONS,
  AuditEventSchema,
  AuditQuerySchema,
  hasPermission,
  IMPLIED_PERMISSIONS,
  PERMISSION_INFO,
  PERMISSIONS,
  permissionsOf,
  ROLE_INFO,
  roleCatalog,
  RoleCatalogSchema,
  ROUTES_OPEN_TO_ANY_SESSION,
  routes,
  USER_ROLES,
} from './index.js';

type Json = Record<string, unknown>;

describe('permission catalogue', () => {
  it('names permissions as resource:action', () => {
    for (const permission of PERMISSIONS) {
      assert.match(permission, /^[a-z]+:[a-z]+$/u);
      assert.ok(PERMISSION_INFO[permission].length > 0, permission);
    }
  });

  it('gives the owner every permission, computed from the catalogue', () => {
    assert.deepEqual([...permissionsOf('owner')].sort(), [...PERMISSIONS].sort());
  });

  it('holds only catalogue permissions in every role, each once', () => {
    for (const role of USER_ROLES) {
      const held = permissionsOf(role);
      assert.equal(new Set(held).size, held.length, `${role} lists a permission twice`);
      for (const permission of held) {
        assert.ok(PERMISSIONS.includes(permission), `${role}: ${permission}`);
      }
    }
  });

  it('never grants a permission without the one it implies', () => {
    for (const role of USER_ROLES) {
      for (const permission of permissionsOf(role)) {
        const needed = IMPLIED_PERMISSIONS[permission];
        if (needed) {
          assert.ok(hasPermission(role, needed), `${role} has ${permission} but not ${needed}`);
        }
      }
    }
  });

  it('keeps the dangerous permissions with the owner', () => {
    for (const role of USER_ROLES.filter((r) => r !== 'owner')) {
      for (const permission of ['vault:reveal', 'vault:manage', 'users:write'] as const) {
        assert.ok(!hasPermission(role, permission), `${role} must not have ${permission}`);
      }
    }
    assert.ok(hasPermission('terminal', 'terminal:use'));
    assert.ok(!hasPermission('operator', 'terminal:use'));
    // Running code on servers is the operator's job, and the observer's, the terminal's and the auditor's it is not.
    assert.ok(hasPermission('operator', 'servers:exec'));
    for (const role of ['observer', 'terminal', 'auditor'] as const) {
      assert.ok(!hasPermission(role, 'servers:exec'), `${role} must not have servers:exec`);
    }
    assert.ok(!hasPermission('observer', 'servers:write'));
    assert.ok(!hasPermission('operator', 'audit:read'));
  });

  it('lets only the auditor and the owner read the audit log', () => {
    const readers = USER_ROLES.filter((role) => hasPermission(role, 'audit:read'));
    assert.deepEqual(readers, ['owner', 'auditor']);
  });

  it('lets only the owner and the operator send requests to the panel from the API console', () => {
    const senders = USER_ROLES.filter((role) => hasPermission(role, 'panel:console'));
    assert.deepEqual(senders, ['owner', 'operator']);
    // Browsing the catalogue is a plain panel read, and sending needs it too.
    assert.equal(IMPLIED_PERMISSIONS['panel:console'], 'panel:read');
    for (const role of ['observer', 'terminal', 'auditor'] as const) {
      assert.ok(hasPermission(role, 'panel:read') && !hasPermission(role, 'panel:console'), role);
    }
    const console = routes.find((r) => r.operationId === 'sendPanelConsoleRequest');
    assert.ok(console && 'permission' in console);
    assert.equal(console.permission, 'panel:console');
    // A cookie session only: the console uses the stored token of the panel, and a token of Swellwright has no second
    // factor to prove for the operations about people.
    assert.equal(console.auth, 'session');
    for (const id of ['listPanelConsoleOperations', 'getPanelConsoleOperation']) {
      const browse = routes.find((r) => r.operationId === id);
      assert.ok(browse && 'permission' in browse);
      assert.equal(browse.permission, 'panel:read');
    }
  });

  it('has a description for every role and an entry for every built-in role', () => {
    assert.deepEqual(Object.keys(ROLE_INFO).sort(), [...USER_ROLES].sort());
    for (const role of USER_ROLES) {
      assert.ok(ROLE_INFO[role].description.length > 0);
    }
  });

  it('sends a catalogue that matches its own schema', () => {
    const catalog = RoleCatalogSchema.parse(roleCatalog());
    assert.equal(catalog.roles.length, USER_ROLES.length);
    assert.equal(catalog.permissions.length, PERMISSIONS.length);
  });
});

describe('route permissions', () => {
  it('names a permission on every signed-in route, except the short open list', () => {
    for (const route of routes) {
      if (route.auth === 'none' || route.auth === 'pending') {
        assert.ok(
          !('permission' in route),
          `${route.operationId} is not for a signed-in user but names a permission`,
        );
        continue;
      }
      const open = ROUTES_OPEN_TO_ANY_SESSION.includes(route.operationId);
      const named = 'permission' in route;
      assert.ok(
        named !== open,
        open
          ? `${route.operationId} is on the open list and names a permission`
          : `${route.operationId} needs a permission (or a place on the open list)`,
      );
    }
  });

  it('keeps the open list short and real', () => {
    const ids: readonly string[] = routes.map((r) => r.operationId);
    for (const id of ROUTES_OPEN_TO_ANY_SESSION) {
      assert.ok(ids.includes(id), id);
    }
    // Your own account only: who you are, your password, your code, your sessions and your tokens; and the
    // update information, which is public data about the project and carries nothing of the instance; and the
    // attention feed of the dashboard, which leaves out every source the caller may not read (ADR 0047).
    assert.ok(ROUTES_OPEN_TO_ANY_SESSION.includes('getUpdates'));
    assert.ok(ROUTES_OPEN_TO_ANY_SESSION.includes('getDashboardAttention'));
    assert.ok(ROUTES_OPEN_TO_ANY_SESSION.length <= 11);
  });

  it('puts the permission into the OpenAPI description', () => {
    const doc = buildOpenApi() as { paths: Record<string, Record<string, Json>> };
    assert.equal(doc.paths['/audit']?.['get']?.['x-sw-permission'], 'audit:read');
    assert.equal(doc.paths['/audit/verify-chain']?.['post']?.['x-sw-permission'], 'audit:verify');
    assert.equal(doc.paths['/roles']?.['get']?.['x-sw-permission'], 'roles:read');
    assert.equal(doc.paths['/auth/me']?.['get']?.['x-sw-permission'], undefined);
  });
});

describe('step-up authentication on routes', () => {
  it('is declared by every route that holds a permission that always needs it', () => {
    for (const route of routes) {
      const permission = 'permission' in route ? route.permission : undefined;
      if (permission && STEP_UP_PERMISSIONS.includes(permission)) {
        assert.ok(
          'stepUp' in route,
          `${route.operationId} holds ${permission} and must declare stepUp`,
        );
      }
    }
  });

  it('is only for a signed-in cookie session, and not for the route that grants it', () => {
    for (const route of routes) {
      if ('stepUp' in route) {
        assert.equal(route.auth, 'session', `${route.operationId} needs a cookie session`);
        assert.notEqual(route.operationId, 'stepUp', 'asking for a code cannot need a code');
      }
    }
  });

  it('covers user management, password change, vault access and decisions about credential destinations', () => {
    const stepped = routes
      .filter((r) => 'stepUp' in r)
      .map((r) => r.operationId)
      .sort();
    assert.deepEqual(stepped, [
      'approveServerSecretDestination',
      'cancelCommandRun',
      'changePassword',
      'changeVaultPassphrase',
      'checkPlugin',
      'connectPanel',
      'connectPanelWithToken',
      'createBaseline',
      'createCommandRun',
      'createScript',
      'createSecret',
      'createToken',
      'createUser',
      'deleteBaseline',
      'deletePanelSnapshot',
      'deleteScript',
      'deleteSecret',
      'deleteUser',
      'disablePlugin',
      'disconnectPanel',
      'enablePlugin',
      'exportAudit',
      'getPluginSidecar',
      'initializeVault',
      'pushServerArtifact',
      'putConventionPack',
      'removeServerArtifact',
      'resetConventionPack',
      'resetCredentials',
      'revealSecret',
      'revokeServerSecretDestination',
      'revokeSession',
      'revokeToken',
      'revokeUserSessions',
      'rotateDataKeys',
      'rotateKek',
      'rotateRecoveryKey',
      'runServerEnrollmentPreflight',
      'sealVault',
      'setBaselineAssignments',
      'startBaselineRuns',
      'startServerBaselineRun',
      'unsealVault',
      'updateBaseline',
      'updatePluginConfig',
      'updateScript',
      'updateSecret',
      'updateUser',
    ]);
  });

  it('is asked by the body only where a route says which field and values, on a session route, never with `stepUp`', () => {
    const conditional = routes.filter((r) => 'stepUpWhen' in r);
    assert.deepEqual(
      conditional.map((r) => r.operationId),
      ['decideM4aRun'],
    );
    for (const route of conditional) {
      const def = route as RouteDef;
      const when = def.stepUpWhen;
      assert.ok(when);
      assert.equal(def.auth, 'session', def.operationId);
      assert.ok(!('stepUp' in def), `${def.operationId} declares both kinds of step-up`);
      // Each value is a value of the discriminator of the body, as the contract parses it.
      const body = def.request?.body;
      assert.ok(body, `${def.operationId} has a body to read the field from`);
      const options = (body as unknown as { options: readonly z.ZodObject[] }).options;
      const seen = options.map((option) => {
        const literal = option.shape[when.field] as z.ZodLiteral<string>;
        return literal.value;
      });
      for (const value of when.values) {
        assert.ok(seen.includes(value), `${def.operationId}: ${value}`);
      }
      assert.equal(new Set(when.values).size, when.values.length);
    }
    // The permission of the commands is not one that always needs a code: a rejection and a revocation need none.
    assert.ok(!STEP_UP_PERMISSIONS.includes('runs:execute'));
  });

  it('keeps the owner-only routes to a cookie session and a permission of their own', () => {
    const owners = routes.filter((r) => 'ownerOnly' in r).map((r) => r as RouteDef);
    assert.deepEqual(
      owners.map((r) => r.operationId),
      ['createM4aRun', 'requestM4aRollback', 'decideM4aRun'],
    );
    for (const route of owners) {
      assert.equal(route.ownerOnly, true);
      assert.equal(route.auth, 'session', route.operationId);
      assert.equal(route.permission, 'runs:execute', route.operationId);
    }
    // The operator holds the permission: the role is what keeps the commands with the owner.
    assert.ok(hasPermission('operator', 'runs:execute'));
  });

  it('marks the operations in the OpenAPI description and names the error code', () => {
    const doc = buildOpenApi() as { paths: Record<string, Record<string, Json>> };
    const marked = (path: string, method: string): unknown =>
      doc.paths[path]?.[method]?.['x-sw-step-up'];
    assert.equal(marked('/users', 'post'), true);
    assert.equal(marked('/auth/password', 'post'), true);
    assert.equal(marked('/users', 'get'), undefined);
    assert.equal(marked('/auth/step-up', 'post'), undefined);
    assert.ok((ERROR_CODES as readonly string[]).includes('step_up_required'));
  });
});

describe('audit schemas', () => {
  it('names actions as area.subject.what', () => {
    for (const action of AUDIT_ACTIONS) {
      // An area may carry a digit after its first letter (`m4a`, ADR 0057); the subject and the verb may not.
      assert.match(action, /^[a-z][a-z0-9]*(\.[a-z_]+){1,2}$/u, action);
    }
    assert.equal(new Set(AUDIT_ACTIONS).size, AUDIT_ACTIONS.length);
  });

  it('accepts only flat, short details', () => {
    assert.ok(
      AuditDetailsSchema.safeParse({ reason: 'locked', attempts: 5, ok: true, x: null }).success,
    );
    assert.ok(!AuditDetailsSchema.safeParse({ nested: { a: 1 } }).success);
    assert.ok(!AuditDetailsSchema.safeParse({ list: [1] }).success);
    assert.ok(!AuditDetailsSchema.safeParse({ ratio: 0.5 }).success);
    assert.ok(!AuditDetailsSchema.safeParse({ long: 'x'.repeat(201) }).success);
    assert.ok(!AuditDetailsSchema.safeParse({ 'Bad Key': 'x' }).success);
  });

  it('reads a query from strings, as it arrives in a URL', () => {
    const query = AuditQuerySchema.parse({ limit: '25', cursor: '120', outcome: 'denied' });
    assert.deepEqual(query, { limit: 25, cursor: 120, outcome: 'denied' });
    assert.ok(!AuditQuerySchema.safeParse({ limit: '0' }).success);
    assert.ok(!AuditQuerySchema.safeParse({ limit: '1000' }).success);
    assert.ok(!AuditQuerySchema.safeParse({ outcome: 'maybe' }).success);
    assert.ok(!AuditQuerySchema.safeParse({ actorId: 'not-a-uuid' }).success);
  });

  it('describes an event with its two hashes', () => {
    const event = AuditEventSchema.parse({
      seq: 1,
      occurredAt: '2026-11-18T12:00:00.000Z',
      actor: null,
      action: 'setup.owner.refused',
      outcome: 'failure',
      object: null,
      ip: null,
      requestId: null,
      details: { reason: 'invalid_token' },
      prevHash: '0'.repeat(64),
      hash: 'a'.repeat(64),
    });
    assert.equal(event.seq, 1);
  });
});
