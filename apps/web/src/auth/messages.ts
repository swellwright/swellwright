import type { TFunction } from 'i18next';

import { SecretExpiredDetailsSchema } from '@swellwright/contracts';
import type { Namespace } from '@swellwright/i18n';

import { ApiRequestError, ApiUnreachableError, StepUpCancelledError } from '../api.js';

/** The endpoint and the field a `panel_contract_changed` error names in its details, when it names them. */
function contractChangedWhere(details: unknown): { endpoint: string; field: string } | undefined {
  if (details === null || typeof details !== 'object') {
    return undefined;
  }
  const { endpoint, field } = details as { endpoint?: unknown; field?: unknown };
  return typeof endpoint === 'string' && typeof field === 'string' && field !== ''
    ? { endpoint, field }
    : undefined;
}

/**
 * What the person sees for a failed call, in the language of the console. `unauthorized` reads differently on
 * each screen, so the caller says what it means there (already translated).
 */
export function describeError(
  t: TFunction<Namespace[]>,
  error: unknown,
  whenUnauthorized: string,
  whenForbidden?: string,
): string {
  if (error instanceof ApiUnreachableError) {
    return t('errors:unreachable');
  }
  if (error instanceof StepUpCancelledError) {
    return t('errors:stepUpCancelled');
  }
  if (error instanceof ApiRequestError) {
    switch (error.code) {
      case 'unauthorized':
        return whenUnauthorized;
      case 'rate_limited': {
        const seconds = error.retryAfterSeconds;
        if (!seconds) {
          return t('errors:rateLimitedShort');
        }
        // A sign-in that has to wait a few seconds (ADR 0049) says so in seconds, not as "about a minute".
        return seconds < 60
          ? t('errors:rateLimitedSeconds', { count: seconds })
          : t('errors:rateLimited', { count: Math.ceil(seconds / 60) });
      }
      case 'forbidden':
        return whenForbidden ?? t('errors:forbidden');
      case 'vault_sealed':
        return t('errors:vaultSealed');
      case 'secret_expired': {
        // The server names the secret (never its value): say which one has to be renewed.
        const named = SecretExpiredDetailsSchema.safeParse(error.details);
        return named.success
          ? t('errors:secretExpired', { name: named.data.secretName })
          : t('errors:secretExpiredUnnamed');
      }
      case 'step_up_required':
        return t('errors:stepUpRequired');
      case 'not_ready':
        return t('errors:notReady');
      // The Remnawave panel (ADR 0041). The server's message speaks English; these say it in the console's language.
      case 'panel_not_connected':
        return t('errors:panel.notConnected');
      case 'panel_confirmation_required':
        return t('errors:panel.confirmationRequired');
      case 'panel_check_required':
        return t('errors:panel.checkRequired');
      case 'secret_destination_unapproved':
        return t('errors:secretDestinationUnapproved');
      case 'destination_changed':
        return t('errors:destinationChanged');
      case 'panel_unauthorized':
        return t('errors:panel.unauthorized');
      case 'panel_forbidden':
        return t('errors:panel.forbidden');
      case 'panel_unreachable':
        return t('errors:panel.unreachable');
      case 'panel_timeout':
        return t('errors:panel.timeout');
      case 'panel_unsupported_version':
        return t('errors:panel.unsupportedVersion');
      case 'panel_rate_limited': {
        return error.retryAfterSeconds
          ? t('errors:panel.rateLimited', { count: error.retryAfterSeconds })
          : t('errors:panel.rateLimitedShort');
      }
      case 'panel_contract_changed': {
        const where = contractChangedWhere(error.details);
        return where
          ? t('errors:panel.contractChangedAt', where)
          : t('errors:panel.contractChanged');
      }
      // The API console (ADR 0046).
      case 'console_operation_unknown':
        return t('apiConsole:errors.unknownOperation');
      case 'console_operation_blocked':
        return t('apiConsole:errors.blocked');
      case 'console_user_data_disabled':
        return t('apiConsole:errors.userDataDisabled');
      case 'console_response_too_large':
        return t('apiConsole:errors.tooLarge');
      case 'console_response_unsupported':
        return t('apiConsole:errors.unsupported');
      // Snapshots of the panel (ADR 0043).
      case 'snapshot_other_panel':
        return t('errors:snapshot.otherPanel');
      case 'snapshot_too_large':
        return t('errors:snapshot.tooLarge');
      case 'snapshot_corrupt':
        return t('errors:snapshot.corrupt');
      case 'address_not_allowed':
        return t('errors:addressNotAllowed');
      case 'conflict':
      case 'confirmation_required':
      case 'bad_request':
        // The server says what is in the way (a name that is taken, the last owner, a secret of the wrong kind);
        // it speaks English.
        return error.message;
      case 'validation_failed':
        return t('errors:validation');
      default:
        return t('errors:server');
    }
  }
  return t('errors:generic');
}
