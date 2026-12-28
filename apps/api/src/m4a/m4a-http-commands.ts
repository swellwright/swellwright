// The boundary of the three M4a commands (ADR 0057, Delivery PR 5b): the one product caller of the issuer of a person's
// authority. Nothing here takes an operation, a subject, an actor or an ID from a caller: for the one request it is
// given, it reads what the authentication guard established of that very request object (the registered route it
// reached and the principal of its session, `guardedRequestOf`) and what the contract made of its path and body (a
// frozen copy, `validatedRequestOf`), checks that both are of the route its handler is bound to, derives the command
// from them, makes the server's IDs, seals the authority for that command and hands both to the port. A request is
// carried out once: a second call for the same request object is refused before anything is issued. The transaction
// of the store checks the session again under its locks, a repeat included (`authorize` in the engine).
//
// The product binds the disabled port (`M4A_COMMANDS_DISABLED`): every request that passed the guards and the contract
// answers `m4a_disabled` before any store is reached, whatever the configuration says (`M4A_MODE=emulator` included).

import { InternalServerErrorException } from '@nestjs/common';
import {
  createM4aRunRoute,
  decideM4aRunRoute,
  requestM4aRollbackRoute,
  CreateM4aRunRequestSchema,
  M4aDecisionRequestSchema,
  M4aCommandRunIdParamsSchema,
  RequestM4aRollbackRequestSchema,
  type CreateM4aRunRequest,
  type M4aDecisionRequest,
  type RequestM4aRollbackRequest,
  type RouteDef,
} from '@swellwright/contracts';
import {
  M4aRefusedError,
  uuidv7,
  type M4aAuthority,
  type M4aAuthorityCommand,
  type M4aAuthorityOperation,
  type M4aRunIds,
} from '@swellwright/engine';
import { m4aIssueAuthority } from '@swellwright/engine/m4a-authority-issuer';
import type { Request } from 'express';
import type { ZodType } from 'zod';

import { guardedRequestOf } from '../auth/guards.js';
import { validatedRequestOf } from '../http.js';

type Decision<D extends M4aDecisionRequest['decision']> = Extract<
  M4aDecisionRequest,
  { decision: D }
>;

/** One command, as the boundary derived it from one request; the authority is sealed for exactly it. */
export type M4aHttpCommand =
  | {
      readonly kind: 'request';
      readonly request: CreateM4aRunRequest;
      readonly ids: M4aRunIds;
      readonly authority: M4aAuthority;
    }
  | {
      readonly kind: 'rollback';
      /** The run of the path: the transaction checks that the attempt the body names is this run's. */
      readonly sourceRunId: string;
      readonly request: RequestM4aRollbackRequest;
      readonly ids: M4aRunIds;
      readonly authority: M4aAuthority;
    }
  | {
      readonly kind: 'decide';
      readonly runId: string;
      readonly request: Decision<'approve' | 'reject'>;
      readonly authority: M4aAuthority;
    }
  | {
      readonly kind: 'revoke';
      readonly runId: string;
      readonly request: Decision<'revoke'>;
      readonly authority: M4aAuthority;
    }
  | {
      readonly kind: 'resolve';
      readonly runId: string;
      readonly request: Decision<'resolve_no_effect'>;
      readonly authority: M4aAuthority;
    };

/** What a command committed: the run whose view answers it, and whether it is a new run (201) or not (200). */
export interface M4aCommandOutcome {
  readonly runId: string;
  readonly created: boolean;
}

/** How a command is carried out. The product has the disabled one only. */
export interface M4aCommandPort {
  execute(command: M4aHttpCommand): Promise<M4aCommandOutcome>;
}

/** The product's port: no execution is composed, so every command is refused before any store, and nothing is read. */
export const M4A_COMMANDS_DISABLED: M4aCommandPort = Object.freeze({
  execute: (): Promise<M4aCommandOutcome> =>
    Promise.reject(new M4aRefusedError('m4a_disabled', { reason: 'build_disabled' })),
});

/** The three routes of the commands, by identity: a definition that only looks like one of them is not one. */
const COMMAND_ROUTES: ReadonlySet<RouteDef> = new Set<RouteDef>([
  createM4aRunRoute,
  requestM4aRollbackRoute,
  decideM4aRunRoute,
]);

/** The request objects a command was derived for: each is carried out once. */
const CARRIED = new WeakSet<object>();

/** A mistake of the server's own wiring, never of the request: 500, with nothing of it in the answer. */
const miswired = (): InternalServerErrorException => new InternalServerErrorException();

/**
 * The frozen copy parsed again with the contract: the types it gives, and nothing the copy does not hold. The contract
 * already accepted these very values, so a failure is the server's own (500), never a fault of the request (400).
 */
function reparse<T>(schema: ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw miswired();
  }
  return result.data;
}

/** Three distinct IDs of the server for a new run, its attempt and its approval. */
function newRunIds(now: number): M4aRunIds {
  const ids = { runId: uuidv7(now), attemptId: uuidv7(now), approvalId: uuidv7(now) };
  if (new Set(Object.values(ids)).size !== 3) {
    throw miswired();
  }
  return ids;
}

const OPERATION_OF_DECISION = {
  approve: 'approve',
  reject: 'reject',
  revoke: 'revoke',
  resolve_no_effect: 'resolve',
} as const satisfies Record<M4aDecisionRequest['decision'], M4aAuthorityOperation>;

/**
 * Carries out the command of `req`, a request to the route `route` (the one its handler is bound to), through `port`.
 * `now` is the clock the server's IDs are made from.
 */
export async function executeCurrentM4aCommand(
  req: Request,
  route: RouteDef,
  port: M4aCommandPort,
  now: () => number,
): Promise<M4aCommandOutcome> {
  // Closed after one use, and never opened for a request whose answer has begun or ended: the context of a request
  // exists only while its handler runs, before anything of the answer is sent.
  if (CARRIED.has(req)) {
    throw miswired();
  }
  CARRIED.add(req);
  const res: unknown = req.res;
  if (
    typeof res !== 'object' ||
    res === null ||
    (res as { headersSent?: unknown }).headersSent !== false ||
    (res as { writableEnded?: unknown }).writableEnded !== false
  ) {
    throw miswired();
  }
  const guarded = guardedRequestOf(req);
  const validated = validatedRequestOf(req);
  if (
    !COMMAND_ROUTES.has(route) ||
    guarded === null ||
    validated === null ||
    guarded.route !== route ||
    validated.route !== route
  ) {
    throw miswired();
  }
  const { principal } = guarded;
  // The guards admit only a finished cookie sign-in of the owner here; anything else is a mistake of their wiring.
  if (
    principal.via !== 'session' ||
    principal.stage !== 'active' ||
    principal.sessionEpoch === null
  ) {
    throw miswired();
  }
  // Where the request came from, as the guard saw it: nothing set on the request afterwards is sealed.
  const { origin } = guarded;
  const sessionEpoch = principal.sessionEpoch.toString();
  // Sealed for exactly the command it carries: the store's write of it compares its own input with this.
  const authorityFor = (
    operation: M4aAuthorityOperation,
    subject: string,
    command: M4aAuthorityCommand,
  ): M4aAuthority =>
    m4aIssueAuthority({
      sessionId: principal.sessionId,
      userId: principal.userId,
      sessionEpoch,
      operation,
      subject,
      context: { ip: origin.ip, requestId: origin.requestId },
      command,
    });
  // Parsed again from the frozen copy: the types the contract gives, and nothing the copy does not hold.
  if (route === createM4aRunRoute) {
    const request = reparse(CreateM4aRunRequestSchema, validated.body);
    return port.execute({
      kind: 'request',
      request,
      ids: newRunIds(now()),
      authority: authorityFor('request', request.idempotencyKey, { request }),
    });
  }
  const { id } = reparse(M4aCommandRunIdParamsSchema, validated.params);
  if (route === requestM4aRollbackRoute) {
    const request = reparse(RequestM4aRollbackRequestSchema, validated.body);
    return port.execute({
      kind: 'rollback',
      sourceRunId: id,
      request,
      ids: newRunIds(now()),
      authority: authorityFor('request', request.idempotencyKey, { request, sourceRunId: id }),
    });
  }
  const request = reparse(M4aDecisionRequestSchema, validated.body);
  const authority = authorityFor(OPERATION_OF_DECISION[request.decision], id, { request });
  switch (request.decision) {
    case 'approve':
    case 'reject':
      return port.execute({ kind: 'decide', runId: id, request, authority });
    case 'revoke':
      return port.execute({ kind: 'revoke', runId: id, request, authority });
    case 'resolve_no_effect':
      return port.execute({ kind: 'resolve', runId: id, request, authority });
  }
}
