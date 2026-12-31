import { z } from 'zod';

import { M4A_ERROR_CODES } from './m4a.js';

/** Stable, machine-readable error codes. Clients branch on `code`, never on `message`. */
export const ERROR_CODES = [
  'bad_request',
  'validation_failed',
  'unauthorized',
  'forbidden',
  'step_up_required',
  'vault_sealed',
  // A secret whose expiry has passed is never handed to a consumer (ADR 0042). `details` has `secretId`, `secretName`.
  'secret_expired',
  // A stored secret goes only to a destination that was approved for it (ADR 0051). `secret_destination_unapproved`:
  // no current approval (`details` has `secretId`, `purpose` and `reason`: `missing` or `stale`). `destination_changed`:
  // the server or the panel connection changed after the request or the operation was prepared.
  'secret_destination_unapproved',
  'destination_changed',
  'not_found',
  'conflict',
  'rate_limited',
  'not_ready',
  // Servers over SSH (ADR 0037). `host_key_mismatch` and `host_key_replace_required` carry `details`.
  'host_key_not_pinned',
  'host_key_mismatch',
  'host_key_replace_required',
  'address_not_allowed',
  'no_access_entry',
  'ssh_connect_failed',
  'ssh_auth_failed',
  'ssh_key_invalid',
  'ssh_timeout',
  'ssh_failed',
  'facts_unreadable',
  // Enrolling a clean server (ADR 0060). `enrollment_outcome_unknown` carries `details.reportId`: the login of that
  // request may or may not have happened and is never repeated for it.
  'enrollment_host_key_unconfirmed',
  'enrollment_access_unsupported',
  'enrollment_busy',
  'enrollment_deadline',
  'enrollment_outcome_unknown',
  'enrollment_request_mismatch',
  'enrollment_request_refused',
  // Commands and scripts (ADR 0038). `confirmation_required` carries `details: { level }`.
  'confirmation_required',
  // Artifacts and their distribution (ADR 0039). `artifact_hash_mismatch` carries `details`.
  'artifact_broken',
  'artifact_busy',
  'artifact_destination_conflict',
  'artifact_hash_mismatch',
  'sudo_unavailable',
  // The Remnawave panel (ADR 0041). `panel_contract_changed` names the endpoint and the field in its details.
  'panel_not_connected',
  // A saved connection that has not been tested yet: nothing is read from it until a test has run (ADR 0051).
  'panel_check_required',
  'panel_confirmation_required',
  'panel_unauthorized',
  'panel_forbidden',
  'panel_unreachable',
  'panel_timeout',
  'panel_contract_changed',
  'panel_unsupported_version',
  'panel_rate_limited',
  // The API console (ADR 0046). The refusals say what is wrong; `console_operation_blocked` carries `details.reason`.
  'console_operation_unknown',
  'console_operation_blocked',
  'console_user_data_disabled',
  'console_response_too_large',
  'console_response_unsupported',
  // Snapshots of the panel (ADR 0043).
  'snapshot_other_panel',
  'snapshot_too_large',
  'snapshot_corrupt',
  // A write whose commit may or may not have happened (an M4a command, ADR 0057): repeat it with the same idempotency
  // key. The text is `M4A_WRITE_UNKNOWN_MESSAGE`.
  'write_unknown',
  // The M4a lab action (ADR 0057): the closed codes of `M4A_ERROR_CODES`, each with its text, its details and its status.
  ...M4A_ERROR_CODES,
  'internal_error',
] as const;

export const ErrorCodeSchema = z.enum(ERROR_CODES).meta({ id: 'ErrorCode' });
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

/** The envelope of every non-2xx response. */
export const ApiErrorSchema = z
  .object({
    error: z.object({
      code: ErrorCodeSchema,
      message: z
        .string()
        .describe('Human-readable text for logs and developers, not for branching.'),
      requestId: z.string().describe('Also sent in the x-request-id response header.'),
      details: z
        .unknown()
        .optional()
        .describe('Optional structured details, for example validation issues.'),
    }),
  })
  .meta({ id: 'ApiError', description: 'Error envelope.' });
export type ApiError = z.infer<typeof ApiErrorSchema>;
