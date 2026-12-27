// Test support only: the record-only store of PR 3 over PostgreSQL, which the shared record suite
// (`runM4aStoreContract`) drives. Its writers (a request, a decision, a reservation, an outcome, a resolution, the
// revocation records, evidence, and an observation with the findings the caller gives: slice 4b) leave the run or the
// trusted receiver adapter behind, so nothing in the product may construct it (ADR 0057, slice 4a):
// the product reaches only `PrismaM4aRecords` and the orchestration. A test asserts that no product module imports this.

import {
  m4aAssertId,
  m4aRecordDecision,
  m4aRecordEvidence,
  m4aRecordObservation,
  m4aRecordOutcome,
  m4aRecordRequest,
  m4aRecordRevocationEffect,
  m4aRequestRevocation,
  m4aReserve,
  m4aResolveNoEffect,
  m4aSnapshot,
  type M4aAttemptRecord,
  type M4aDecisionRecord,
  type M4aEvidenceRecord,
  type M4aObservationRecord,
  type M4aRequestRecord,
  type M4aRevocationRecord,
  type M4aStore,
  type M4aWrite,
  type NewM4aDecision,
  type NewM4aEvidence,
  type NewM4aObservation,
  type NewM4aOutcome,
  type NewM4aRequest,
  type NewM4aReservation,
  type NewM4aResolution,
  type NewM4aRevocation,
  type NewM4aRevocationEffect,
} from '@swellwright/engine';

import { PrismaM4aRecords } from './prisma-m4a-store.js';

export class PrismaM4aStore extends PrismaM4aRecords implements M4aStore {
  // Every write copies its input here, when it is called, before its transaction waits for a connection or a lock.

  recordRequest(given: NewM4aRequest): Promise<M4aWrite<M4aRequestRecord>> {
    const input = m4aSnapshot(given);
    return this.write(
      'recordRequest',
      { runId: input.plan.binding.runId, attemptId: input.plan.binding.attemptId },
      (u) => m4aRecordRequest(u, input),
    );
  }

  recordDecision(given: NewM4aDecision): Promise<M4aWrite<M4aDecisionRecord>> {
    const input = m4aSnapshot(given);
    return this.write('recordDecision', { runId: input.runId, attemptId: null }, (u) =>
      m4aRecordDecision(u, input),
    );
  }

  requestRevocation(given: NewM4aRevocation): Promise<M4aWrite<M4aRevocationRecord>> {
    const input = m4aSnapshot(given);
    return this.write('requestRevocation', { runId: input.runId, attemptId: null }, (u) =>
      m4aRequestRevocation(u, input),
    );
  }

  recordRevocationEffect(given: NewM4aRevocationEffect): Promise<M4aWrite<M4aRevocationRecord>> {
    const input = m4aSnapshot(given);
    return this.write('recordRevocationEffect', { runId: null, attemptId: null }, (u) =>
      m4aRecordRevocationEffect(u, input),
    );
  }

  async reserve(given: NewM4aReservation): Promise<M4aWrite<M4aAttemptRecord>> {
    const input = m4aSnapshot(given);
    m4aAssertId(input.runId, 'The run ID');
    // The attempt ID was chosen with the plan, before anything could be sent: an unknown answer names it for the lookup.
    const planned = await this.client.m4aRequest.findUnique({
      where: { runId: input.runId },
      select: { attemptId: true },
    });
    return this.write(
      'reserve',
      { runId: input.runId, attemptId: planned?.attemptId ?? null },
      (u) => m4aReserve(u, input),
    );
  }

  recordEvidence(given: NewM4aEvidence): Promise<M4aWrite<M4aEvidenceRecord>> {
    const input = m4aSnapshot(given);
    return this.write('recordEvidence', { runId: null, attemptId: input.attemptId }, (u) =>
      m4aRecordEvidence(u, input),
    );
  }

  recordOutcome(given: NewM4aOutcome): Promise<M4aWrite<M4aAttemptRecord>> {
    const input = m4aSnapshot(given);
    return this.write('recordOutcome', { runId: null, attemptId: input.attemptId }, (u) =>
      m4aRecordOutcome(u, input),
    );
  }

  recordObservation(given: NewM4aObservation): Promise<M4aWrite<M4aObservationRecord>> {
    const input = m4aSnapshot(given);
    return this.write(
      'recordObservation',
      { runId: input.runId, attemptId: input.attemptId },
      (u) => m4aRecordObservation(u, input),
    );
  }

  resolveNoEffect(given: NewM4aResolution): Promise<M4aWrite<M4aAttemptRecord>> {
    const input = m4aSnapshot(given);
    return this.write(
      'resolveNoEffect',
      { runId: input.runId, attemptId: input.request.attemptId },
      (u) => m4aResolveNoEffect(u, input),
    );
  }
}
