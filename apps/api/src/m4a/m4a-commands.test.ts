// The three M4a commands through the whole HTTP stack of the application, without a database (ADR 0057, Delivery PR 5b):
// the product's module with the session service, the audit and the read side replaced by synthetic ones, so that the
// guards, the contract, the boundary of the commands and their errors are the product's own. Every value is synthetic.
// The same commands over PostgreSQL, with the orchestration and the emulator, are in `m4a-commands-pg.test.ts`.

import 'reflect-metadata';

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { InternalServerErrorException, type ExecutionContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  ApiErrorSchema,
  createM4aRunRoute,
  createSecretRoute,
  decideM4aRunRoute,
  loginRoute,
  M4A_ERROR_MESSAGES,
  M4A_FIXTURES,
  M4A_WRITE_UNKNOWN_MESSAGE,
  M4aErrorSchema,
  M4aRunViewSchema,
  requestM4aRollbackRoute,
  unsealVaultRoute,
  type M4aRunView,
  type RouteDef,
} from '@swellwright/contracts';
import type { User } from '@swellwright/db';
import {
  M4aAuthorityError,
  M4aCommitUnknownError,
  M4aRefusedError,
  NotFoundError,
  StateConflictError,
} from '@swellwright/engine';
import { m4aIssueAuthority } from '@swellwright/engine/m4a-authority-issuer';
import type { Request } from 'express';
import { lastValueFrom, of } from 'rxjs';

import { AppModule } from '../app.module.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthContext } from '../auth/context.js';
import { asksForStepUp, AuthGuard, DEFAULT_ATTEMPT_POLICY } from '../auth/guards.js';
import { SessionService } from '../auth/session.service.js';
import type { TokenService } from '../auth/token.service.js';
import { configureApp } from '../bootstrap.js';
import { loadConfig } from '../config.js';
import { ROUTE_METADATA } from '../contract-route.js';
import {
  ContractRequestInterceptor,
  KEEPS_VALIDATED_METADATA,
  validatedRequestOf,
} from '../http.js';
import { M4aCommandFailure, m4aCommandAnswer, m4aCommitUnknownNote } from './m4a-command-errors.js';
import { M4aCommandController } from './m4a-command.controller.js';
import { m4aTestCommands } from './m4a-commands.test.support.js';
import {
  executeCurrentM4aCommand,
  M4A_COMMANDS_DISABLED,
  type M4aCommandOutcome,
  type M4aCommandPort,
  type M4aHttpCommand,
} from './m4a-http-commands.js';
import { M4aReadModel } from './m4a-read-model.js';

const HOUR = 3_600_000;
const RUN_A = '0193f5a0-7b3c-7000-8000-0000000003a1';
const RUN_B = '0193f5a0-7b3c-7000-8000-0000000003b1';
const R = M4A_FIXTURES.requests;
const VIEW: M4aRunView = M4A_FIXTURES.runs.awaitingApproval;

interface Person {
  readonly sessionId: string;
  readonly userId: string;
  readonly role: User['role'];
  readonly stage?: AuthContext['stage'];
  readonly elevated?: boolean;
}

const OWNER: Person = {
  sessionId: '0193f5a0-7b3c-7000-8000-0000000003c1',
  userId: '0193f5a0-7b3c-7000-8000-0000000003d1',
  role: 'owner',
};
/** The owner with a fresh step-up. */
const ELEVATED: Person = {
  sessionId: '0193f5a0-7b3c-7000-8000-0000000003c2',
  userId: '0193f5a0-7b3c-7000-8000-0000000003d2',
  role: 'owner',
  elevated: true,
};

/** The synthetic people, by the value of their session cookie. */
const PEOPLE: Readonly<Record<string, Person>> = {
  owner: OWNER,
  elevated: ELEVATED,
  operator: {
    sessionId: '0193f5a0-7b3c-7000-8000-0000000003c3',
    userId: '0193f5a0-7b3c-7000-8000-0000000003d3',
    role: 'operator',
    elevated: true,
  },
  observer: {
    sessionId: '0193f5a0-7b3c-7000-8000-0000000003c4',
    userId: '0193f5a0-7b3c-7000-8000-0000000003d4',
    role: 'observer',
    elevated: true,
  },
  pending: {
    sessionId: '0193f5a0-7b3c-7000-8000-0000000003c5',
    userId: '0193f5a0-7b3c-7000-8000-0000000003d5',
    role: 'owner',
    stage: 'password_verified',
    elevated: true,
  },
};

function contextOf(person: Person): AuthContext {
  return {
    sessionId: person.sessionId,
    stage: person.stage ?? 'active',
    user: {
      id: person.userId,
      username: `user-${person.role}`,
      displayName: null,
      email: null,
      role: person.role,
      status: 'active',
      language: null,
      theme: 'dark',
      lastLoginAt: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      credentialEpoch: 7n,
    },
    expiresAt: new Date(Date.now() + HOUR),
    elevatedUntil: person.elevated === true ? new Date(Date.now() + HOUR) : null,
    sessionEpoch: 7n,
    via: 'session',
    tokenId: null,
    grants: null,
  };
}

/** What a test watches of the application: the commands the port saw, the reads and the audit notes. */
interface Stand {
  readonly base: string;
  readonly app: NestExpressApplication;
  readonly seen: M4aHttpCommand[];
  readonly reads: string[];
  readonly notes: unknown[];
}

/**
 * The product's module, with synthetic sessions, audit and reads, and the given port of the commands (none: the
 * product's binding). `env` is the environment the configuration is read from.
 */
async function standUp(
  port: ((seen: M4aHttpCommand[]) => M4aCommandPort) | null,
  env: Record<string, string> = {},
  read: (id: string) => Promise<M4aRunView> = () => Promise.resolve(VIEW),
): Promise<Stand> {
  const config = loadConfig(
    { SW_LOG_LEVEL: 'silent', NODE_ENV: 'test', SW_HTTP_PORT: '0', ...env },
    '0.0.0-test',
  );
  const seen: M4aHttpCommand[] = [];
  const reads: string[] = [];
  const notes: unknown[] = [];
  const module = AppModule.register(config, {
    readinessChecks: [],
    engine: {
      tuning: { autostart: false },
      ...(port === null ? {} : { m4aCommands: port(seen) }),
    },
  });
  const sessions = {
    authenticate: (token: string) => {
      const person = Object.hasOwn(PEOPLE, token) ? PEOPLE[token] : undefined;
      return Promise.resolve(person === undefined ? null : contextOf(person));
    },
  };
  const audit = {
    note: (input: unknown) => {
      notes.push(input);
      return Promise.resolve();
    },
  };
  const view = {
    run: (id: string) => {
      reads.push(id);
      return read(id);
    },
  };
  module.providers = (module.providers ?? []).map((provider) => {
    if (provider === SessionService) {
      return { provide: SessionService, useValue: sessions };
    }
    if (provider === AuditService) {
      return { provide: AuditService, useValue: audit };
    }
    if (
      typeof provider === 'object' &&
      'provide' in provider &&
      provider.provide === M4aReadModel
    ) {
      return { provide: M4aReadModel, useValue: view };
    }
    return provider;
  });
  const app = await NestFactory.create<NestExpressApplication>(
    module,
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment
    { logger: false, abortOnError: false, bodyParser: false },
  );
  configureApp(app, config);
  await app.listen(0, '127.0.0.1');
  const { port: bound } = app.getHttpServer().address() as { port: number };
  return { base: `http://127.0.0.1:${String(bound)}/api/v1`, app, seen, reads, notes };
}

interface Reply {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Headers;
}

async function post(
  stand: Stand,
  path: string,
  body: unknown,
  options: { readonly as?: string; readonly headers?: Record<string, string> } = {},
): Promise<Reply> {
  const res = await fetch(`${stand.base}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(options.as === undefined ? {} : { cookie: `sw_session=${options.as}` }),
      ...options.headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: text ? (JSON.parse(text) as unknown) : undefined,
    headers: res.headers,
  };
}

const codeOf = (reply: Reply): string => ApiErrorSchema.parse(reply.body).error.code;

/** The three commands with a valid body each, and the step-up each needs. */
const COMMANDS = [
  { path: '/runs/m4a', body: R.create, stepUp: false },
  { path: `/runs/${RUN_A}/rollback`, body: R.rollback, stepUp: false },
  { path: `/runs/${RUN_A}/decisions`, body: R.approve, stepUp: true },
  { path: `/runs/${RUN_A}/decisions`, body: R.reject, stepUp: false },
  { path: `/runs/${RUN_A}/decisions`, body: R.revoke, stepUp: false },
  { path: `/runs/${RUN_A}/decisions`, body: R.resolveNoEffect, stepUp: true },
] as const;

/** A port that records the commands and answers each with a run, as new or not. */
const recording =
  (answer: (command: M4aHttpCommand) => M4aCommandOutcome | Promise<M4aCommandOutcome>) =>
  (seen: M4aHttpCommand[]): M4aCommandPort => ({
    execute: (command) => {
      seen.push(command);
      return Promise.resolve(answer(command));
    },
  });

const outcomeOf = (command: M4aHttpCommand): M4aCommandOutcome =>
  command.kind === 'request' || command.kind === 'rollback'
    ? { runId: command.ids.runId, created: true }
    : { runId: command.runId, created: false };

describe('the M4a commands in the product', () => {
  let stand: Stand;
  before(async () => {
    // An emulator mode in the environment composes nothing: the product's port stays the disabled one.
    stand = await standUp(null, { M4A_MODE: 'emulator', SW_M4A_MODE: 'emulator' });
  });
  after(async () => {
    await stand.app.close();
  });

  it('answers m4a_disabled to every command that passes the checks, and reads or writes nothing', async () => {
    for (const { path, body, stepUp } of COMMANDS) {
      const reply = await post(stand, path, body, { as: stepUp ? 'elevated' : 'owner' });
      assert.equal(reply.status, 503, `${path} ${JSON.stringify(reply.body)}`);
      const { error } = M4aErrorSchema.parse(reply.body);
      assert.equal(error.code, 'm4a_disabled');
      assert.equal(error.message, M4A_ERROR_MESSAGES.m4a_disabled);
      assert.deepEqual(error.details, { reason: 'build_disabled' });
      assert.equal(error.requestId, reply.headers.get('x-request-id'));
    }
    assert.deepEqual(stand.reads, []);
  });

  it('says nothing about whether a run exists', async () => {
    const bodies = new Set<string>();
    for (const id of [RUN_A, RUN_B, VIEW.id, '0193f5a0-7b3c-7000-8000-00000000dead']) {
      for (const [path, body] of [
        [`/runs/${id}/decisions`, R.reject],
        [`/runs/${id}/rollback`, R.rollback],
      ] as const) {
        const reply = await post(stand, path, body, { as: 'owner' });
        assert.equal(reply.status, 503, path);
        const { error } = ApiErrorSchema.parse(reply.body);
        bodies.add(JSON.stringify({ ...error, requestId: null }));
      }
    }
    assert.equal(bodies.size, 1, [...bodies].join(' | '));
    assert.deepEqual(stand.reads, []);
  });

  it('binds the disabled port, whatever the configuration of the process says', () => {
    // The port of the module is the boundary's own disabled one, and it refuses as the contract says.
    return assert.rejects(
      M4A_COMMANDS_DISABLED.execute({} as M4aHttpCommand),
      (error: unknown) =>
        error instanceof M4aRefusedError &&
        error.code === 'm4a_disabled' &&
        error.details.reason === 'build_disabled',
    );
  });
});

describe('who may send an M4a command', () => {
  let stand: Stand;
  before(async () => {
    stand = await standUp(recording(outcomeOf));
  });
  after(async () => {
    await stand.app.close();
  });

  it('refuses no session, a sign-in that is not finished, and a token, before any command', async () => {
    for (const { path, body } of COMMANDS) {
      for (const options of [
        {},
        { as: 'nobody' },
        { as: 'pending' },
        // A token cannot call a command, whatever it carries: the route takes a cookie session only.
        { headers: { authorization: 'Bearer sw_synthetic_token' } },
      ]) {
        const reply = await post(stand, path, body, options);
        assert.equal(reply.status, 401, `${path} ${JSON.stringify(options)}`);
        assert.equal(codeOf(reply), 'unauthorized');
      }
    }
    assert.deepEqual(stand.seen, []);
  });

  it('refuses another origin before the session is looked up', async () => {
    for (const { path, body } of COMMANDS) {
      const reply = await post(stand, path, body, {
        as: 'elevated',
        headers: { origin: 'https://attacker.invalid' },
      });
      assert.equal(reply.status, 403, path);
      assert.equal(codeOf(reply), 'forbidden');
    }
    assert.deepEqual(stand.seen, []);
  });

  it('keeps the commands with the owner: a role with the permission, or without it, is refused first', async () => {
    const before = stand.notes.length;
    for (const { path, body } of COMMANDS) {
      for (const as of ['operator', 'observer']) {
        const reply = await post(stand, path, body, { as });
        assert.equal(reply.status, 403, `${as} ${path}`);
        assert.equal(codeOf(reply), 'forbidden', `${as} ${path}`);
      }
    }
    // The refusals of the operator say that the permission was there and the role was not.
    const notes = stand.notes.slice(before) as { details: Record<string, unknown> }[];
    assert.ok(notes.some((note) => note.details['owner_only'] === true));
    assert.ok(notes.every((note) => note.details['permission'] === 'runs:execute'));
    assert.deepEqual(stand.seen, []);
  });

  it('asks a fresh code only for an approval and a resolution, after the role, before the body', async () => {
    for (const { path, body, stepUp } of COMMANDS) {
      const reply = await post(stand, path, body, { as: 'owner' });
      if (stepUp) {
        assert.equal(reply.status, 403, path);
        assert.equal(codeOf(reply), 'step_up_required');
      } else {
        assert.ok([200, 201].includes(reply.status), `${path} ${JSON.stringify(reply.body)}`);
      }
    }
    // An approval with a body the contract refuses still asks for the code first; with the code, the contract answers.
    const broken = { ...R.approve, planHash: 'not-a-hash' };
    const asked = await post(stand, `/runs/${RUN_A}/decisions`, broken, { as: 'owner' });
    assert.equal(codeOf(asked), 'step_up_required');
    const checked = await post(stand, `/runs/${RUN_A}/decisions`, broken, { as: 'elevated' });
    assert.equal(checked.status, 400);
    assert.equal(codeOf(checked), 'validation_failed');
    // A decision the contract does not know needs no code, and is refused by the contract.
    const unknown = await post(
      stand,
      `/runs/${RUN_A}/decisions`,
      { ...R.reject, decision: 'cancel' },
      { as: 'owner' },
    );
    assert.equal(unknown.status, 400);
    // The operator with a fresh code hears that the role may not do it, not a request for a code.
    const operator = await post(stand, `/runs/${RUN_A}/decisions`, R.approve, { as: 'operator' });
    assert.equal(codeOf(operator), 'forbidden');
    assert.deepEqual(
      stand.seen.map((command) => command.kind),
      ['request', 'rollback', 'decide', 'revoke'],
    );
    stand.seen.length = 0;
  });

  it('takes nothing of the body but the contract: no target, plan, actor, step-up or ID of a client', async () => {
    const extras = [
      { target: 'lab-two' },
      { plan: VIEW.plan },
      { actor: { id: OWNER.userId, name: 'someone' } },
      { stepUp: true },
      { accounted: true },
      { runId: RUN_B },
      { requestId: 'req-forged' },
    ];
    for (const extra of extras) {
      for (const { path, body } of COMMANDS) {
        const reply = await post(stand, path, { ...body, ...extra }, { as: 'elevated' });
        assert.equal(reply.status, 400, `${path} ${JSON.stringify(extra)}`);
        const { error } = ApiErrorSchema.parse(reply.body);
        assert.equal(error.code, 'validation_failed');
        // Where, and of what kind: never what was sent or what the schema expected.
        const { issues } = error.details as { issues: { path: unknown[]; code: string }[] };
        assert.ok(issues.length > 0);
        for (const issue of issues) {
          assert.deepEqual(Object.keys(issue).sort(), ['code', 'path']);
        }
        assert.ok(!JSON.stringify(reply.body).includes('lab-two'));
        assert.ok(!JSON.stringify(reply.body).includes('someone'));
      }
    }
    // A path that is not a run, and a body that is not an object.
    for (const [path, body] of [
      ['/runs/not-a-run/decisions', R.reject],
      ['/runs/m4a', ['not', 'an', 'object']],
    ] as const) {
      const reply = await post(stand, path, body, { as: 'elevated' });
      assert.equal(reply.status, 400, path);
      assert.equal(codeOf(reply), 'validation_failed');
    }
    assert.deepEqual(stand.seen, []);
  });
});

describe('the command an M4a request carries', () => {
  let stand: Stand;
  before(async () => {
    stand = await standUp(recording(outcomeOf));
  });
  after(async () => {
    await stand.app.close();
  });

  const elevated = ELEVATED;
  const sealedFor = (
    operation: Parameters<typeof m4aIssueAuthority>[0]['operation'],
    subject: string,
    requestId: string,
    command: { readonly request: unknown; readonly sourceRunId?: string },
  ) =>
    m4aIssueAuthority({
      sessionId: elevated.sessionId,
      userId: elevated.userId,
      sessionEpoch: '7',
      operation,
      subject,
      context: { ip: '127.0.0.1', requestId },
      command,
    });

  it('is derived from the route, the session and the validated body, with the server’s IDs', async () => {
    const cases = [
      {
        path: '/runs/m4a',
        body: R.create,
        status: 201,
        operation: 'request',
        subject: R.create.idempotencyKey,
      },
      {
        path: `/runs/${RUN_A}/rollback`,
        body: R.rollback,
        status: 201,
        operation: 'request',
        subject: R.rollback.idempotencyKey,
        sourceRunId: RUN_A,
      },
      {
        path: `/runs/${RUN_A}/decisions`,
        body: R.approve,
        status: 200,
        operation: 'approve',
        subject: RUN_A,
      },
      {
        path: `/runs/${RUN_B}/decisions`,
        body: R.reject,
        status: 200,
        operation: 'reject',
        subject: RUN_B,
      },
      {
        path: `/runs/${RUN_A}/decisions`,
        body: R.revoke,
        status: 200,
        operation: 'revoke',
        subject: RUN_A,
      },
      {
        path: `/runs/${RUN_B}/decisions`,
        body: R.resolveNoEffect,
        status: 200,
        operation: 'resolve',
        subject: RUN_B,
      },
    ] as const;
    for (const [index, entry] of cases.entries()) {
      const { path, body, status, operation, subject } = entry;
      const sourceRunId = 'sourceRunId' in entry ? entry.sourceRunId : undefined;
      const requestId = `trace.case-${String(index)}`;
      const reply = await post(stand, path, body, {
        as: 'elevated',
        headers: { 'x-request-id': requestId },
      });
      assert.equal(reply.status, status, `${path} ${JSON.stringify(reply.body)}`);
      M4aRunViewSchema.parse(reply.body);
      const command = stand.seen.at(-1);
      assert.ok(command !== undefined);
      // Exactly the grant of this session for this operation and subject, with this request's ID and address, for exactly
      // this command: its validated body, and for a rollback the run of its path.
      const exact = { request: body, ...(sourceRunId === undefined ? {} : { sourceRunId }) };
      assert.deepEqual(command.authority, sealedFor(operation, subject, requestId, exact), path);
      assert.notEqual(command.authority.commandDigest, null, path);
      // A rollback's authority is not the one of the same body without its run, and never one of another command.
      if (sourceRunId !== undefined) {
        assert.notDeepEqual(
          command.authority,
          sealedFor(operation, subject, requestId, { request: body }),
        );
      }
      assert.deepEqual(command.request, body);
    }
    const [create, rollback, approve, reject, revoke, resolve] = stand.seen;
    assert.ok(create?.kind === 'request');
    assert.ok(rollback?.kind === 'rollback');
    // The run of the path is the run the rollback is checked against, never a field of the body.
    assert.equal(rollback.sourceRunId, RUN_A);
    for (const made of [create.ids, rollback.ids]) {
      const ids = [made.runId, made.attemptId, made.approvalId];
      assert.equal(new Set(ids).size, 3);
      for (const id of ids) {
        assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
      }
    }
    assert.notDeepEqual(create.ids, rollback.ids);
    assert.deepEqual(
      [approve, reject, revoke, resolve].map((command) =>
        command !== undefined && 'runId' in command ? [command.kind, command.runId] : null,
      ),
      [
        ['decide', RUN_A],
        ['decide', RUN_B],
        ['revoke', RUN_A],
        ['resolve', RUN_B],
      ],
    );
    // The answer is the view the read side gave for the run the port named.
    assert.deepEqual(stand.reads.slice(-4), [RUN_A, RUN_B, RUN_A, RUN_B]);
    stand.seen.length = 0;
  });

  it('refuses an ID of the path or the body that is not in its lower-case form with 400, before the port', async () => {
    const upper = (value: string) => value.toUpperCase();
    const before = stand.seen.length;
    for (const [path, body] of [
      [`/runs/${upper(RUN_A)}/decisions`, R.reject],
      [`/runs/${upper(RUN_A)}/rollback`, R.rollback],
      ['/runs/m4a', { idempotencyKey: upper(R.create.idempotencyKey) }],
      [
        `/runs/${RUN_A}/rollback`,
        { ...R.rollback, sourceAttemptId: upper(R.rollback.sourceAttemptId) },
      ],
      [
        `/runs/${RUN_A}/decisions`,
        { ...R.approve, idempotencyKey: upper(R.approve.idempotencyKey) },
      ],
      [`/runs/${RUN_A}/decisions`, { ...R.revoke, approvalId: upper(R.revoke.approvalId) }],
      [
        `/runs/${RUN_A}/decisions`,
        { ...R.resolveNoEffect, attemptId: upper(R.resolveNoEffect.attemptId) },
      ],
      [
        `/runs/${RUN_A}/decisions`,
        { ...R.resolveNoEffect, evidenceId: upper(R.resolveNoEffect.evidenceId) },
      ],
    ] as const) {
      const reply = await post(stand, path, body, { as: 'elevated' });
      assert.equal(reply.status, 400, `${path} ${JSON.stringify(body)}`);
      assert.equal(codeOf(reply), 'validation_failed');
    }
    // Never folded and passed on, never read as "no such run".
    assert.equal(stand.seen.length, before);
  });

  it('answers 200 for a repeat of a key, as the port says', async () => {
    const repeat = await standUp(
      recording((command) => ({ ...outcomeOf(command), created: false })),
    );
    try {
      for (const [path, body] of [
        ['/runs/m4a', R.create],
        [`/runs/${RUN_A}/rollback`, R.rollback],
      ] as const) {
        const reply = await post(repeat, path, body, { as: 'owner' });
        assert.equal(reply.status, 200, path);
        M4aRunViewSchema.parse(reply.body);
      }
      // A decision that says it made a run is a mistake of the port, not a new run.
      const wrong = await standUp(
        recording((command) => ({ ...outcomeOf(command), created: true })),
      );
      try {
        const reply = await post(wrong, `/runs/${RUN_A}/decisions`, R.reject, { as: 'owner' });
        assert.equal(reply.status, 500);
        assert.deepEqual(wrong.reads, []);
      } finally {
        await wrong.app.close();
      }
    } finally {
      await repeat.app.close();
    }
  });

  it('is never another request’s: one session, one request ID, at the same time', async () => {
    // Both requests are inside the port before either is answered.
    let arrived = 0;
    let release: () => void = () => undefined;
    const both = new Promise<void>((resolve) => {
      release = resolve;
    });
    const racing = await standUp((seen) => ({
      execute: async (command) => {
        seen.push(command);
        arrived += 1;
        if (arrived === 2) {
          release();
        }
        await both;
        return outcomeOf(command);
      },
    }));
    try {
      const headers = { 'x-request-id': 'trace.same' };
      const [a, b] = await Promise.all([
        post(racing, `/runs/${RUN_A}/decisions`, R.reject, { as: 'owner', headers }),
        post(racing, `/runs/${RUN_B}/decisions`, R.revoke, { as: 'owner', headers }),
      ]);
      assert.equal(a.status, 200);
      assert.equal(b.status, 200);
      const byRun = new Map(
        racing.seen.map((command) => ['runId' in command ? command.runId : '', command]),
      );
      const ofA = byRun.get(RUN_A);
      const ofB = byRun.get(RUN_B);
      assert.equal(ofA?.authority.operation, 'reject');
      assert.equal(ofA.authority.subject, RUN_A);
      assert.deepEqual(ofA.request, R.reject);
      assert.equal(ofB?.authority.operation, 'revoke');
      assert.equal(ofB.authority.subject, RUN_B);
      assert.deepEqual(ofB.request, R.revoke);
    } finally {
      await racing.app.close();
    }
  });
});

describe('what an M4a command answers when it does not succeed', () => {
  let fail: (command: M4aHttpCommand) => Error = () => new Error('unset');
  let stand: Stand;
  before(async () => {
    stand = await standUp(() => ({ execute: (command) => Promise.reject(fail(command)) }));
  });
  after(async () => {
    await stand.app.close();
  });

  // A marker of what the driver's text could carry; not shaped as an address, so nothing reads it as a host.
  const SECRET = 'user=admin password=hunter2 dbname=swellwright';

  it('answers a refusal of the store with its code, the text of the catalogue, its details and its status', async () => {
    const attemptId = '0193f5a0-7b3c-7000-8000-0000000003e1';
    for (const [error, status] of [
      [new M4aRefusedError('m4a_guard_held', { attemptId }), 409],
      [new M4aRefusedError('m4a_idempotency_mismatch'), 409],
      [new M4aRefusedError('m4a_rollback_unavailable', { reason: 'source_not_succeeded' }), 409],
      [new M4aRefusedError('m4a_approval_stale', { staleReasons: ['plan_changed'] }), 409],
      [new M4aRefusedError('m4a_unsupported_action'), 400],
      // An owner's approval of their own request without the confirmation: told which field to send, nothing written.
      [new M4aRefusedError('m4a_self_approval_unconfirmed'), 400],
      [new M4aRefusedError('m4a_disarmed', { reason: 'disarm_confirmed' }), 503],
    ] as const) {
      fail = () => error;
      const reply = await post(stand, `/runs/${RUN_A}/decisions`, R.reject, { as: 'owner' });
      assert.equal(reply.status, status, error.code);
      const parsed = M4aErrorSchema.parse(reply.body);
      assert.equal(parsed.error.code, error.code);
      assert.equal(parsed.error.message, M4A_ERROR_MESSAGES[error.code]);
      assert.deepEqual(parsed.error.details, error.details);
    }
    // A refusal whose details do not fit its code is not passed on as it is.
    fail = () => new M4aRefusedError('m4a_guard_held', { reason: 'build_disabled' });
    const odd = await post(stand, `/runs/${RUN_A}/decisions`, R.reject, { as: 'owner' });
    assert.equal(odd.status, 500);
    assert.equal(codeOf(odd), 'internal_error');
  });

  it('answers an unknown commit with write_unknown, which says nothing of a send or of the driver', async () => {
    fail = (command) =>
      new M4aCommitUnknownError('decide', 'runId' in command ? command.runId : null, null, {
        cause: Object.assign(new Error(`connection to ${SECRET} reset`), { code: 'P1017' }),
      });
    for (const { path, body } of COMMANDS) {
      const reply = await post(stand, path, body, { as: 'elevated' });
      assert.equal(reply.status, 503, path);
      const { error } = ApiErrorSchema.parse(reply.body);
      assert.equal(error.code, 'write_unknown');
      assert.equal(error.message, M4A_WRITE_UNKNOWN_MESSAGE);
      assert.equal(error.details, undefined);
      assert.ok(!JSON.stringify(reply.body).includes('hunter2'));
      // Not the reservation's code, whose text says that nothing was sent.
      assert.notEqual(error.message, M4A_ERROR_MESSAGES.m4a_commit_unknown);
    }
    // What the server log keeps of it: the operation and the class and code of the cause, nothing of the driver's text.
    const unknown = new M4aCommitUnknownError('decide', RUN_A, null, {
      cause: Object.assign(new Error(`connection reset: ${SECRET}`), { code: 'P1017' }),
    });
    assert.equal(
      m4aCommitUnknownNote(unknown),
      'An M4a command may or may not have committed (decide; Error P1017).',
    );
    assert.equal(
      m4aCommitUnknownNote(new M4aCommitUnknownError(SECRET, null, null, { cause: SECRET })),
      'An M4a command may or may not have committed (unknown; unknown).',
    );
  });

  it('answers a committed command whose view cannot be read as 500, never as no such run', async () => {
    for (const error of [new NotFoundError('There is no such run.'), new Error(SECRET)]) {
      const committed = await standUp(recording(outcomeOf), {}, () => Promise.reject(error));
      try {
        for (const { path, body } of COMMANDS) {
          const reply = await post(committed, path, body, { as: 'elevated' });
          assert.equal(reply.status, 500, path);
          assert.equal(codeOf(reply), 'internal_error');
          assert.ok(!JSON.stringify(reply.body).includes('hunter2'));
        }
        assert.equal(committed.seen.length, COMMANDS.length);
      } finally {
        await committed.app.close();
      }
    }
  });

  it('answers what the session no longer allows as the guards would, and a missing or busy run as 404 or 409', async () => {
    for (const [error, status, code] of [
      [new M4aAuthorityError('session_invalid'), 401, 'unauthorized'],
      [new M4aAuthorityError('not_owner'), 403, 'forbidden'],
      [new M4aAuthorityError('step_up_required'), 403, 'step_up_required'],
      [new M4aAuthorityError('authority_mismatch'), 500, 'internal_error'],
      [new NotFoundError(`There is no run ${RUN_A}.`), 404, 'not_found'],
      [new StateConflictError(`The run ${RUN_A} is cancelled.`), 409, 'conflict'],
    ] as const) {
      fail = () => error;
      const reply = await post(stand, `/runs/${RUN_A}/decisions`, R.reject, { as: 'owner' });
      assert.equal(reply.status, status, error.message);
      assert.equal(codeOf(reply), code);
      assert.ok(!JSON.stringify(reply.body).includes(RUN_A), 'the store’s own text is not sent');
    }
  });

  it('answers anything else as 500 with the fixed text, and keeps only its class and Prisma code', async () => {
    fail = () => Object.assign(new Error(`could not connect to ${SECRET}`), { code: 'P1001' });
    const reply = await post(stand, '/runs/m4a', R.create, { as: 'owner' });
    assert.equal(reply.status, 500);
    const { error } = ApiErrorSchema.parse(reply.body);
    assert.equal(error.code, 'internal_error');
    assert.equal(error.message, 'Internal error.');
    assert.ok(!JSON.stringify(reply.body).includes('hunter2'));
    // What the server log keeps of it.
    const kept = m4aCommandAnswer(fail(undefined as unknown as M4aHttpCommand), 'req-1');
    assert.ok(kept instanceof M4aCommandFailure);
    assert.equal(kept.message, 'An M4a command failed (Error P1001).');
    assert.equal(kept.stack, `M4aCommandFailure: ${kept.message}`);
    // A class name or a code of another form is not kept either.
    class Weird extends Error {}
    Object.defineProperty(Weird, 'name', { value: `Weird ${SECRET}` });
    assert.equal(
      m4aCommandAnswer(Object.assign(new Weird(SECRET), { code: SECRET }), 'r').message,
      'An M4a command failed (Error).',
    );
    assert.equal(m4aCommandAnswer('a string', 'r').message, 'An M4a command failed (unknown).');
  });
});

/**
 * A request object that went through the product's authentication guard (with a session service that resolves to
 * `auth`) and the contract's interceptor for the handler of `route`, as Nest runs them for one request.
 */
async function throughPipeline(
  route: RouteDef,
  body: unknown,
  params: Record<string, string> = {},
  options: {
    /** The route the guard is told of, when it is not `route`. */
    readonly guardRoute?: RouteDef;
    /** Whether the handler asks for the frozen copy (`KeepsValidatedRequest`), as the commands' handlers do. */
    readonly keeps?: boolean;
  } = {},
): Promise<Request> {
  const handlerOf = (of: RouteDef, keeps: boolean) => {
    const handler = (): void => undefined;
    Reflect.defineMetadata(ROUTE_METADATA, of, handler);
    if (keeps) {
      Reflect.defineMetadata(KEEPS_VALIDATED_METADATA, true, handler);
    }
    return handler;
  };
  const guarding = handlerOf(options.guardRoute ?? route, true);
  const handler = handlerOf(route, options.keeps ?? true);
  const headers: Record<string, string> = { cookie: 'sw_session=synthetic' };
  const read = (name: string): string | undefined => headers[name.toLowerCase()];
  const res = { headersSent: false, writableEnded: false, locals: { requestId: 'trace.pipeline' } };
  const req = {
    ip: '192.0.2.7',
    header: read,
    get: read,
    body,
    params,
    query: {},
    res,
  } as unknown as Request;
  const contextFor = (of: () => void) =>
    ({
      getHandler: () => of,
      getClass: () => Object,
      switchToHttp: () => ({ getRequest: () => req }),
    }) as unknown as ExecutionContext;
  const context = contextFor(handler);
  const person = ELEVATED;
  const sessions = {
    authenticate: () => Promise.resolve(contextOf(person)),
  } as unknown as SessionService;
  assert.equal(
    await new AuthGuard(
      sessions,
      {} as unknown as TokenService,
      DEFAULT_ATTEMPT_POLICY,
    ).canActivate(contextFor(guarding)),
    true,
  );
  await lastValueFrom(
    new ContractRequestInterceptor().intercept(context, { handle: () => of(null) }),
  );
  return req;
}

describe('the boundary of the M4a commands', () => {
  const port = (seen: M4aHttpCommand[]): M4aCommandPort =>
    m4aTestCommands({
      store: {
        requestRun: () => Promise.reject(new Error('not in this test')),
        decide: (input) => {
          seen.push({ kind: 'decide', ...input });
          return Promise.resolve({ run: { id: input.runId } } as never);
        },
        requestRevoke: () => Promise.reject(new Error('not in this test')),
        resolve: () => Promise.reject(new Error('not in this test')),
      },
    });

  it('carries out one request once, and only for the route it reached', async () => {
    const seen: M4aHttpCommand[] = [];
    const req = await throughPipeline(decideM4aRunRoute, R.reject, { id: RUN_A });
    assert.deepEqual(await executeCurrentM4aCommand(req, decideM4aRunRoute, port(seen), Date.now), {
      runId: RUN_A,
      created: false,
    });
    await assert.rejects(executeCurrentM4aCommand(req, decideM4aRunRoute, port(seen), Date.now));
    // A request of one route, carried out as another.
    const other = await throughPipeline(decideM4aRunRoute, R.reject, { id: RUN_A });
    await assert.rejects(
      executeCurrentM4aCommand(other, requestM4aRollbackRoute, port(seen), Date.now),
    );
    assert.equal(seen.length, 1);
  });

  it('issues nothing for a request the guard did not authenticate, a copy of one, or one changed afterwards', async () => {
    const seen: M4aHttpCommand[] = [];
    const real = await throughPipeline(decideM4aRunRoute, R.reject, { id: RUN_A });
    for (const made of [
      { ...real },
      Object.assign(Object.create(null) as object, real),
      { body: R.reject, params: { id: RUN_A } },
    ]) {
      await assert.rejects(
        executeCurrentM4aCommand(made as Request, decideM4aRunRoute, port(seen), Date.now),
      );
    }
    // What the handler or anybody else does to the request afterwards is not what the contract checked.
    Object.assign(real, { body: { ...R.reject, decision: 'approve' }, params: { id: RUN_B } });
    Object.assign(real.params, { id: RUN_B });
    await executeCurrentM4aCommand(real, decideM4aRunRoute, port(seen), Date.now);
    assert.equal(seen.length, 1);
    const [command] = seen;
    assert.ok(command?.kind === 'decide');
    assert.equal(command.runId, RUN_A);
    assert.equal(command.authority.operation, 'reject');
    assert.equal(command.authority.subject, RUN_A);
  });

  it('seals where the request came from as the guard saw it, and opens nothing once the answer has begun', async () => {
    const seen: M4aHttpCommand[] = [];
    const req = await throughPipeline(decideM4aRunRoute, R.reject, { id: RUN_A });
    // A change of the address or the request ID after the guard ran is not what is sealed.
    Object.assign(req, { ip: '198.51.100.9' });
    Object.assign((req.res as unknown as { locals: Record<string, unknown> }).locals, {
      requestId: 'trace.forged',
    });
    await executeCurrentM4aCommand(req, decideM4aRunRoute, port(seen), Date.now);
    assert.deepEqual(seen[0]?.authority.context, {
      ip: '192.0.2.7',
      requestId: 'trace.pipeline',
    });
    // A request whose answer has begun or ended, or that has none: refused before anything is issued.
    for (const res of [
      { headersSent: true, writableEnded: false },
      { headersSent: false, writableEnded: true },
      undefined,
    ]) {
      const late = await throughPipeline(decideM4aRunRoute, R.reject, { id: RUN_A });
      Object.assign(late, { res });
      await assert.rejects(
        executeCurrentM4aCommand(late, decideM4aRunRoute, port(seen), Date.now),
        InternalServerErrorException,
      );
    }
    assert.equal(seen.length, 1);
  });

  it('asks for a code only for an own field of the body with one of the named values', () => {
    const when = decideM4aRunRoute.stepUpWhen;
    for (const body of [
      { decision: 'approve' },
      { decision: 'resolve_no_effect', idempotencyKey: 'x' },
      JSON.parse('{"decision":"reject","decision":"approve"}') as unknown,
    ]) {
      assert.equal(asksForStepUp(when, body), true, JSON.stringify(body));
    }
    const inherited = Object.create({ decision: 'approve' }) as object;
    for (const body of [
      { decision: 'reject' },
      { decision: 'revoke' },
      { decision: ['approve'] },
      { decision: 'APPROVE' },
      { other: 'approve' },
      inherited,
      JSON.parse('{"__proto__":{"decision":"approve"}}') as unknown,
      [{ decision: 'approve' }],
      'approve',
      null,
      undefined,
    ]) {
      assert.equal(asksForStepUp(when, body), false, JSON.stringify(body));
    }
  });

  it('carries a new pending revocation to the receiver once, and a replay of one never', async () => {
    const advanced: string[] = [];
    const answers: { replayed: boolean; effect: unknown }[] = [
      { replayed: false, effect: null },
      // The same request again while the revocation is still pending: a replay of what was recorded.
      { replayed: true, effect: null },
      { replayed: false, effect: { receiverSeq: 3 } },
    ];
    const carried = m4aTestCommands({
      store: {
        requestRun: () => Promise.reject(new Error('not in this test')),
        decide: () => Promise.reject(new Error('not in this test')),
        requestRevoke: () => {
          const next = answers.shift();
          assert.ok(next !== undefined);
          return Promise.resolve({
            replayed: next.replayed,
            record: { effect: next.effect },
          } as never);
        },
        resolve: () => Promise.reject(new Error('not in this test')),
      },
      advanceRevoke: (runId) => {
        advanced.push(runId);
        return Promise.resolve();
      },
    });
    for (let i = 0; i < 3; i += 1) {
      const req = await throughPipeline(decideM4aRunRoute, R.revoke, { id: RUN_A });
      await executeCurrentM4aCommand(req, decideM4aRunRoute, carried, Date.now);
    }
    // Only the first: the replay asks nobody, and an effective one needs nobody.
    assert.deepEqual(advanced, [RUN_A]);
  });

  it('takes a request only when the guard and the contract each checked it for the route of the handler', async () => {
    const seen: M4aHttpCommand[] = [];
    // The same request, checked by both for the route it is carried out as: the body and the path are valid for it.
    const both = await throughPipeline(decideM4aRunRoute, R.reject, { id: RUN_A });
    await executeCurrentM4aCommand(both, decideM4aRunRoute, port(seen), Date.now);
    assert.equal(seen.length, 1);
    // The guard checked it for another route, the contract for this one: refused, though the copy is a valid decision.
    const guardedElsewhere = await throughPipeline(
      decideM4aRunRoute,
      R.reject,
      { id: RUN_A },
      {
        guardRoute: createM4aRunRoute,
      },
    );
    await assert.rejects(
      executeCurrentM4aCommand(guardedElsewhere, decideM4aRunRoute, port(seen), Date.now),
      InternalServerErrorException,
    );
    // The contract checked it with a definition that only looks like the route (the same shapes, another identity),
    // the guard for the route itself: refused, though the copy parses as a decision of that route.
    const lookalike: RouteDef = { ...decideM4aRunRoute };
    const validatedElsewhere = await throughPipeline(
      lookalike,
      R.reject,
      { id: RUN_A },
      {
        guardRoute: decideM4aRunRoute,
      },
    );
    assert.equal(validatedRequestOf(validatedElsewhere)?.route, lookalike);
    await assert.rejects(
      executeCurrentM4aCommand(validatedElsewhere, decideM4aRunRoute, port(seen), Date.now),
      InternalServerErrorException,
    );
    // A handler that asks for no copy has none to carry out.
    const kept = await throughPipeline(
      decideM4aRunRoute,
      R.reject,
      { id: RUN_A },
      { keeps: false },
    );
    assert.equal(validatedRequestOf(kept), null);
    await assert.rejects(
      executeCurrentM4aCommand(kept, decideM4aRunRoute, port(seen), Date.now),
      InternalServerErrorException,
    );
    assert.equal(seen.length, 1);
  });

  it('keeps a frozen copy only for the handlers of the commands: never a password, a passphrase or a secret', async () => {
    const SECRET = 'hunter2-synthetic';
    const validated = async (route: RouteDef, body: unknown, keeps: boolean) => {
      const handler = (): void => undefined;
      Reflect.defineMetadata(ROUTE_METADATA, route, handler);
      if (keeps) {
        Reflect.defineMetadata(KEEPS_VALIDATED_METADATA, true, handler);
      }
      const req = { body, params: {}, query: {} } as unknown as Request;
      const context = {
        getHandler: () => handler,
        getClass: () => Object,
        switchToHttp: () => ({ getRequest: () => req }),
      } as unknown as ExecutionContext;
      await lastValueFrom(
        new ContractRequestInterceptor().intercept(context, { handle: () => of(null) }),
      );
      return validatedRequestOf(req);
    };
    for (const [route, body] of [
      [loginRoute, { username: 'owner', password: SECRET }],
      [unsealVaultRoute, { passphrase: SECRET }],
      [createSecretRoute, { name: 'synthetic-secret', type: 'ssh_password', value: SECRET }],
    ] as const) {
      // Checked by the contract, and nothing of it kept.
      assert.equal(await validated(route, body, false), null, route.operationId);
    }
    // The mark is what keeps a copy, and the three handlers of the commands carry it.
    assert.deepEqual((await validated(createM4aRunRoute, R.create, true))?.body, R.create);
    for (const name of ['create', 'rollback', 'decide'] as const) {
      assert.equal(
        Reflect.getMetadata(
          KEEPS_VALIDATED_METADATA,
          Object.getOwnPropertyDescriptor(M4aCommandController.prototype, name)?.value as object,
        ),
        true,
        name,
      );
    }
  });
});
