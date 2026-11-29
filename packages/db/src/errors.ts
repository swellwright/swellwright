export type SchemaProblem = 'MIGRATIONS_PENDING' | 'SCHEMA_AHEAD';
export type DatabaseProblem =
  | SchemaProblem
  | 'UNSAFE_DATABASE_ROLE'
  | 'DATABASE_CONNECT_DENIED'
  | 'DATABASE_READ_ONLY'
  | 'DATABASE_ACL_INVALID'
  | 'DATABASE_UNAVAILABLE'
  | 'DATABASE_TIMEOUT';

/** A failed readiness probe. `code` is a short, secret-free reason; the message never carries driver text. */
export class DatabaseNotReadyError extends Error {
  readonly code: DatabaseProblem;

  constructor(code: DatabaseProblem, message: string) {
    super(message);
    this.name = 'DatabaseNotReadyError';
    this.code = code;
  }
}
