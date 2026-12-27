// The issuer of the seal of an M4a observation (ADR 0057, Delivery slice 4b), kept out of the public index of the engine.
// What an observation says about a late writer and the ledger may come only from the live answer of the receiver to one
// look, so the seal is only worth what its one product caller does: the receiver adapter of the API
// (`apps/api/src/m4a/m4a-emulator-adapter.ts`) seals an observation it built from that answer, and a test of the API holds
// every other product module away from this entry.

export { m4aIssueObservation, type M4aSealedObservation } from './m4a/observation-seal.js';
