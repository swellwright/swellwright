// The composition of the three M4a commands for the tests only (ADR 0057, Delivery PR 5b): the boundary's commands
// carried out by an orchestration store (in these tests over the emulator of the receiver; no host is contacted). The
// product never builds this: it binds `M4A_COMMANDS_DISABLED`, and the image removes every `*.test.*` file
// (`deployment.test.ts`). It takes the authority the boundary sealed and passes it on as it is; it prepares no evidence,
// and after a revocation that the store recorded as pending it carries it to the receiver at most once.

import { NotFoundError, type M4aOrchestrationStore } from '@swellwright/engine';

import type { M4aCommandOutcome, M4aCommandPort, M4aHttpCommand } from './m4a-http-commands.js';

export interface M4aTestCommandsDeps {
  readonly store: Pick<
    M4aOrchestrationStore,
    'requestRun' | 'decide' | 'requestRevoke' | 'resolve'
  >;
  /**
   * One pass of the composition's carrying of a revocation to the receiver (`M4aDecisions.advanceRevoke`), or none.
   * What it came to is not the answer: the answer is the view of the run as committed afterwards.
   */
  readonly advanceRevoke?: (runId: string) => Promise<unknown>;
  /** Every command the port was given, in order: what a test checks of the boundary. */
  readonly seen?: M4aHttpCommand[];
}

const CANONICAL = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** A run of the path that is not in its lower-case form is no run, as the reads say (404). */
function canonicalRun(runId: string): string {
  if (!CANONICAL.test(runId)) {
    throw new NotFoundError('There is no such run.');
  }
  return runId;
}

export function m4aTestCommands(deps: M4aTestCommandsDeps): M4aCommandPort {
  const execute = async (command: M4aHttpCommand): Promise<M4aCommandOutcome> => {
    deps.seen?.push(command);
    switch (command.kind) {
      case 'request': {
        const write = await deps.store.requestRun({
          request: command.request,
          ids: command.ids,
          authority: command.authority,
        });
        return { runId: write.run.id, created: !write.replayed };
      }
      case 'rollback': {
        const write = await deps.store.requestRun({
          request: command.request,
          sourceRunId: canonicalRun(command.sourceRunId),
          ids: command.ids,
          authority: command.authority,
        });
        return { runId: write.run.id, created: !write.replayed };
      }
      case 'decide': {
        const write = await deps.store.decide({
          runId: canonicalRun(command.runId),
          request: command.request,
          authority: command.authority,
        });
        return { runId: write.run.id, created: false };
      }
      case 'revoke': {
        const runId = canonicalRun(command.runId);
        const write = await deps.store.requestRevoke({
          runId,
          request: command.request,
          authority: command.authority,
        });
        // Only after the store confirmed a pending revocation, and once: the receiver is asked, and the view says what
        // was committed after it. A failure of that pass leaves the revocation pending, which the view shows.
        if (write.record.effect === null && deps.advanceRevoke !== undefined) {
          await deps.advanceRevoke(runId).catch(() => undefined);
        }
        return { runId, created: false };
      }
      case 'resolve': {
        const runId = canonicalRun(command.runId);
        await deps.store.resolve({
          runId,
          request: command.request,
          authority: command.authority,
        });
        return { runId, created: false };
      }
    }
  };
  return { execute };
}
