// The issuer of the seal of a receiver's acknowledgement of a revocation (ADR 0057, Delivery slice 4c.1), kept out of the
// public index of the engine. Where a revocation stands in the receiver order may come only from the live answer of the
// receiver the composition of the executor is built with, so the seal is only worth what its one product caller does: the
// decisions of that composition (`apps/api/src/m4a/m4a-decisions.ts`) seal an acknowledgement they read from that answer,
// and a test of the API holds every other product module away from this entry.

export { m4aIssueRevocationAck, type M4aSealedRevocationAck } from './m4a/revocation-seal.js';
