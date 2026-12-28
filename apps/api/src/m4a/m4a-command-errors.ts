// What the three M4a commands answer when they do not succeed (ADR 0057, Delivery PR 5b). The codes are closed: every
// refusal of the store is one of `M4A_ERROR_CODES` with the text of the catalogue, its closed details and its status
// (`M4A_ERROR_STATUS`); a commit whose outcome is unknown is 503 `write_unknown`, which says nothing about a send; a
// request that does not fit the contract names only the paths and the kinds of its problems, never what was sent or
// what the schema expected. Anything else is 500 `internal_error`, and the server log keeps only the class of the error
// and its Prisma code, never the driver's message, its stack or its details.

import {
  type ArgumentsHost,
  Catch,
  type ExceptionFilter,
  HttpException,
  Logger,
} from '@nestjs/common';
import {
  M4A_ERROR_MESSAGES,
  M4A_ERROR_STATUS,
  M4A_WRITE_UNKNOWN_MESSAGE,
  M4aErrorSchema,
} from '@swellwright/contracts';
import {
  M4aAuthorityError,
  M4aCommitUnknownError,
  M4aRefusedError,
  NotFoundError,
  StateConflictError,
} from '@swellwright/engine';
import type { Response } from 'express';
import { ZodError } from 'zod';

import {
  ApiExceptionFilter,
  CodedHttpException,
  requestId,
  StepUpRequiredException,
} from '../http.js';

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/u;
const PRISMA_CODE = /^P\d{4}$/u;
const PATH_KEY = /^[A-Za-z0-9_]{1,64}$/u;

/**
 * A failure of a command that is not a refusal: it answers 500 like any unexpected error, and what the server logs of it
 * is this fixed text with the class of the error and its Prisma code, both checked against their form.
 */
export class M4aCommandFailure extends Error {
  constructor(kind: string) {
    super(`An M4a command failed (${kind}).`);
    this.name = 'M4aCommandFailure';
    // Where it was made is the boundary below, and says nothing more.
    this.stack = `${this.name}: ${this.message}`;
  }
}

/** The class of an error and its Prisma code, each only in its own form: what the server log may keep of it. */
export function m4aErrorKind(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'unknown';
  }
  const name = error.constructor.name;
  let kind = NAME.test(name) ? name : 'Error';
  const code: unknown = (error as { code?: unknown }).code;
  if (typeof code === 'string' && PRISMA_CODE.test(code)) {
    kind = `${kind} ${code}`;
  }
  return kind;
}

/** The issues of a request that does not fit the contract: where, and of what kind; nothing of the value. */
function issuesOf(
  error: ZodError,
): { readonly path: (string | number)[]; readonly code: string }[] {
  return error.issues.slice(0, 20).map((issue) => ({
    path: issue.path
      .slice(0, 8)
      .map((part) =>
        typeof part === 'number'
          ? part
          : typeof part === 'string' && PATH_KEY.test(part)
            ? part
            : '?',
      ),
    code: NAME.test(issue.code) ? issue.code : 'invalid',
  }));
}

/** The answer of a refusal of the store, as the contract has it (`M4aError`); anything that does not fit is a failure. */
function refusal(error: M4aRefusedError, id: string): Error {
  const message = M4A_ERROR_MESSAGES[error.code];
  const parsed = M4aErrorSchema.safeParse({
    error: { code: error.code, message, requestId: id, details: error.details },
  });
  if (!parsed.success) {
    return new M4aCommandFailure('M4aRefusedError');
  }
  return new CodedHttpException(
    M4A_ERROR_STATUS[error.code],
    error.code,
    message,
    parsed.data.error.details,
  );
}

/** What an error of a command is answered as: an HTTP answer, or a failure that answers 500. */
export function m4aCommandAnswer(error: unknown, id: string): Error {
  if (error instanceof HttpException) {
    return error;
  }
  if (error instanceof ZodError) {
    return new CodedHttpException(
      400,
      'validation_failed',
      'The request does not match the contract.',
      { issues: issuesOf(error) },
    );
  }
  if (error instanceof M4aRefusedError) {
    return refusal(error, id);
  }
  if (error instanceof M4aCommitUnknownError) {
    // The command may or may not have committed: the same key again either replays it or makes it.
    return new CodedHttpException(503, 'write_unknown', M4A_WRITE_UNKNOWN_MESSAGE);
  }
  if (error instanceof M4aAuthorityError) {
    switch (error.reason) {
      case 'session_invalid':
        return new CodedHttpException(401, 'unauthorized', 'Authentication required.');
      case 'not_owner':
        return new CodedHttpException(403, 'forbidden', 'Your role does not allow this.');
      case 'step_up_required':
        return new StepUpRequiredException();
      default:
        // An authority of another operation or not sealed: a mistake of the server's own wiring.
        return new M4aCommandFailure(`M4aAuthorityError ${error.reason}`);
    }
  }
  if (error instanceof NotFoundError) {
    return new CodedHttpException(404, 'not_found', 'There is no such run.');
  }
  if (error instanceof StateConflictError) {
    return new CodedHttpException(409, 'conflict', 'The run is not in a state that allows this.');
  }
  if (error instanceof M4aCommandFailure) {
    return error;
  }
  return new M4aCommandFailure(m4aErrorKind(error));
}

/**
 * What the server log keeps of a commit whose outcome is unknown: the operation and the class and Prisma code of its
 * cause, never the driver's message, nor the run or the key.
 */
export function m4aCommitUnknownNote(error: M4aCommitUnknownError): string {
  const operation = NAME.test(error.operation) ? error.operation : 'unknown';
  const cause: unknown = (error as { cause?: unknown }).cause;
  return `An M4a command may or may not have committed (${operation}; ${m4aErrorKind(cause)}).`;
}

/**
 * The exception filter of the commands' controller: every error of a command request, from the guards to the handler,
 * as `m4aCommandAnswer` says, then in the API's envelope (`ApiExceptionFilter`).
 */
@Catch()
export class M4aCommandExceptionFilter implements ExceptionFilter {
  private readonly envelope = new ApiExceptionFilter();
  private readonly logger = new Logger('Http');

  catch(exception: unknown, host: ArgumentsHost): void {
    const id = requestId(host.switchToHttp().getResponse<Response>());
    if (exception instanceof M4aCommitUnknownError) {
      // Answered as 503 like a known failure, so the envelope logs nothing of it: the fixed note is kept here.
      this.logger.warn(`request ${id}: ${m4aCommitUnknownNote(exception)}`);
    }
    this.envelope.catch(m4aCommandAnswer(exception, id), host);
  }
}
