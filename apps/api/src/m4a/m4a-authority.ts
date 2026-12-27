// The authority of a person's M4a request (ADR 0057, Delivery slice 4a): the API seals what its authentication guard
// produced of the session (`m4aIssueAuthority`), for one operation on one subject, and the transaction checks the session
// again inside its locks (`PrismaM4aOrchestrationStore`). Only a cookie session of a finished sign-in may act: an API
// token has no session and no second factor, and a session that only verified a password has not signed in.
//
// The issuer is not in the public index of the engine: this module is its one product caller, and it issues only for a
// context object the guard itself put on a request (`guardPrincipalOf`), with the values the guard saw then. Knowing a
// session ID, a user ID and an epoch, or building a context of the same shape, is not enough. Binding the authority to
// the one HTTP request and route that carries it is the obligation of the routes (PR 5). No route calls this yet.

import { UnauthorizedException } from '@nestjs/common';
import type { M4aAuthority, M4aAuthorityOperation } from '@swellwright/engine';
import { m4aIssueAuthority } from '@swellwright/engine/m4a-authority-issuer';

import type { AuthContext, RequestMeta } from '../auth/context.js';
import { guardPrincipalOf } from '../auth/guards.js';

export function m4aAuthorityOf(
  ctx: AuthContext,
  operation: M4aAuthorityOperation,
  subject: string,
  meta: RequestMeta | null,
): M4aAuthority {
  const principal = guardPrincipalOf(ctx);
  if (
    principal?.via !== 'session' ||
    principal.sessionEpoch === null ||
    principal.stage !== 'active'
  ) {
    throw new UnauthorizedException('Authentication required.');
  }
  return m4aIssueAuthority({
    sessionId: principal.sessionId,
    userId: principal.userId,
    sessionEpoch: principal.sessionEpoch.toString(),
    operation,
    subject,
    context: meta === null ? null : { ip: meta.ip ?? null, requestId: meta.requestId ?? null },
  });
}
