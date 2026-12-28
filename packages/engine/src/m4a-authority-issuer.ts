// The issuer of a person's M4a authority (ADR 0057, slice 4a), kept out of the public index of the engine. Knowing a
// session ID, a user ID and an epoch is enough to fill a grant, so the seal is only worth what its one product caller
// checks first: the API issues an authority only inside the boundary of its three commands
// (`apps/api/src/m4a/m4a-http-commands.ts`, PR 5b), for a principal its authentication guard produced and for the one
// command it derives from the route and the validated body of that request, and a test of the API holds every other
// product module away from this entry.

export { m4aIssueAuthority, type M4aAuthorityGrant } from './m4a/orchestration.js';
