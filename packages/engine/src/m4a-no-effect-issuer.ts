// The issuer of the seal of the evidence that a lost M4a attempt had no effect (ADR 0057, Delivery slice 4c.2), kept out
// of the public index of the engine. That evidence may come only from the live answer of the receiver the composition of
// the executor is built with, so the seal is only worth what its one product caller does: the decisions of that
// composition (`apps/api/src/m4a/m4a-decisions.ts`) seal what they read from that answer, and a test of the API holds every
// other product module away from this entry.

export { m4aIssueNoEffect, type M4aSealedNoEffect } from './m4a/no-effect-seal.js';
