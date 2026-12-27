// The issuer of a person's M4a authority (ADR 0057, slice 4a), kept out of the public index of the engine. Knowing a
// session ID, a user ID and an epoch is enough to fill a grant, so the seal is only worth what its one product caller
// checks first: the API issues an authority only for a principal its authentication guard produced
// (`apps/api/src/m4a/m4a-authority.ts`), and a test of the API holds every other product module away from this entry.

export { m4aIssueAuthority, type M4aAuthorityGrant } from './m4a/orchestration.js';
