import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { type ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { routes, type RouteDef } from '@swellwright/contracts';
import { m4aIssueAuthority } from '@swellwright/engine/m4a-authority-issuer';

import type { AuthContext } from '../auth/context.js';
import { AuthGuard, DEFAULT_ATTEMPT_POLICY, guardPrincipalOf } from '../auth/guards.js';
import type { SessionService } from '../auth/session.service.js';
import type { TokenService } from '../auth/token.service.js';
import { ROUTE_METADATA } from '../contract-route.js';
import { m4aAuthorityOf } from './m4a-authority.js';

const SESSION = '0193f5a0-7b3c-7000-8000-0000000000e1';
const USER = '0193f5a0-7b3c-7000-8000-0000000000e2';
const RUN = '0193f5a0-7b3c-7000-8000-0000000000e3';
const TOKEN = '0193f5a0-7b3c-7000-8000-0000000000e4';

/** A context of a finished cookie sign-in (only the fields the issuer reads matter). */
function sessionContext(extra: Partial<AuthContext> = {}): AuthContext {
  return {
    sessionId: SESSION,
    stage: 'active',
    user: { id: USER } as AuthContext['user'],
    expiresAt: new Date('2026-12-27T12:00:00.000Z'),
    elevatedUntil: new Date('2026-12-27T10:10:00.000Z'),
    sessionEpoch: 4n,
    via: 'session',
    tokenId: null,
    grants: null,
    ...extra,
  };
}

const routeWith = (auth: RouteDef['auth']): RouteDef => {
  const route = routes.find((r) => r.auth === auth && r.operationId !== 'stepUp');
  assert.ok(route, `a route with auth ${auth}`);
  return route;
};

/**
 * Runs the API's authentication guard on a request to a route of `auth`, with a session (or token) service that resolves
 * to `resolved`, and answers with what the guard put on the request.
 */
async function throughGuard(
  auth: RouteDef['auth'],
  resolved: AuthContext,
  headers: Readonly<Record<string, string>> = { cookie: 'sw_session=synthetic' },
): Promise<AuthContext> {
  const handler = (): void => undefined;
  Reflect.defineMetadata(ROUTE_METADATA, routeWith(auth), handler);
  const sessions = { authenticate: () => Promise.resolve(resolved) } as unknown as SessionService;
  const tokens = { authenticate: () => Promise.resolve(resolved) } as unknown as TokenService;
  const read = (name: string): string | undefined => headers[name.toLowerCase()];
  // What the guard reads of an Express request: the headers (`header`, and `get` for the request's origin) and the address.
  const req: {
    auth?: AuthContext;
    ip: string;
    header: (name: string) => string | undefined;
    get: (name: string) => string | undefined;
  } = { ip: '192.0.2.7', header: read, get: read };
  const context = {
    getHandler: () => handler,
    getClass: () => Object,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;
  assert.equal(
    await new AuthGuard(sessions, tokens, DEFAULT_ATTEMPT_POLICY).canActivate(context),
    true,
  );
  assert.ok(req.auth);
  return req.auth;
}

const META = { ip: '192.0.2.7', userAgent: 'test', requestId: 'req-e1' };

describe('the authority of an M4a request, as the API issues it', () => {
  it('seals the session the guard authenticated, for one operation on one subject, with the request’s origin', async () => {
    const ctx = await throughGuard('session', sessionContext());
    const authority = m4aAuthorityOf(ctx, 'approve', RUN, META);
    assert.deepEqual(
      authority,
      m4aIssueAuthority({
        sessionId: SESSION,
        userId: USER,
        sessionEpoch: '4',
        operation: 'approve',
        subject: RUN,
        context: { ip: '192.0.2.7', requestId: 'req-e1' },
      }),
    );
    // Its seal covers the operation and the subject: it is not the authority of another one.
    assert.notEqual(m4aAuthorityOf(ctx, 'cancel', RUN, META).seal, authority.seal);
    assert.equal(m4aAuthorityOf(ctx, 'approve', RUN, null).context, null);
  });

  it('issues none for a context the guard did not produce, however it is shaped', async () => {
    const ctx = await throughGuard('session', sessionContext());
    // Built by hand with the right IDs and epoch, or copied from the guard's: not the guard's object.
    for (const made of [sessionContext(), { ...ctx }, Object.assign(Object.create(null), ctx)]) {
      assert.throws(
        () => m4aAuthorityOf(made as AuthContext, 'approve', RUN, null),
        UnauthorizedException,
      );
    }
    // A change made to the guard's object afterwards is not what the guard saw: the authority is the guard's session.
    const other = '0193f5a0-7b3c-7000-8000-0000000000e9';
    Object.assign(ctx, { sessionId: other, user: { id: other }, sessionEpoch: 9n });
    const authority = m4aAuthorityOf(ctx, 'approve', RUN, null);
    assert.equal(authority.sessionId, SESSION);
    assert.equal(authority.userId, USER);
    assert.equal(authority.sessionEpoch, '4');
  });

  it('gives out a principal that nobody can change', async () => {
    const ctx = await throughGuard('session', sessionContext());
    const principal = guardPrincipalOf(ctx);
    assert.ok(principal);
    assert.throws(() => Object.assign(principal, { userId: TOKEN }), TypeError);
    assert.equal(m4aAuthorityOf(ctx, 'approve', RUN, null).userId, USER);
  });

  it('issues none for an API token, a sign-in that only verified a password, or a session of no epoch', async () => {
    const token = sessionContext({ via: 'token', tokenId: TOKEN, sessionEpoch: null });
    for (const ctx of [
      await throughGuard('any', token, { authorization: 'Bearer synthetic' }),
      await throughGuard('any', sessionContext({ via: 'token', tokenId: TOKEN }), {
        authorization: 'Bearer synthetic',
      }),
      await throughGuard('pending', sessionContext({ stage: 'password_verified' })),
      await throughGuard('session', sessionContext({ sessionEpoch: null })),
    ]) {
      assert.throws(() => m4aAuthorityOf(ctx, 'approve', RUN, null), UnauthorizedException);
    }
  });
});
