import {
  Controller,
  Inject,
  InternalServerErrorException,
  Req,
  Res,
  UseFilters,
} from '@nestjs/common';
import {
  createM4aRunRoute,
  decideM4aRunRoute,
  requestM4aRollbackRoute,
  type M4aRunView,
  type RouteDef,
} from '@swellwright/contracts';
import type { Request, Response } from 'express';

import { ContractRoute } from '../contract-route.js';
import { KeepsValidatedRequest } from '../http.js';
import { CLOCK, M4A_COMMANDS } from '../tokens.js';
import {
  M4aCommandExceptionFilter,
  M4aCommandFailure,
  m4aErrorKind,
} from './m4a-command-errors.js';
import { executeCurrentM4aCommand, type M4aCommandPort } from './m4a-http-commands.js';
import { M4aReadModel } from './m4a-read-model.js';

/**
 * The three M4a commands (ADR 0057, Delivery PR 5b). The origin, the session, the permission, the owner role, the
 * step-up where the body asks for one and the contract of the path and the body are the guards' and the interceptor's;
 * the command and its authority are the boundary's (`m4a-http-commands.ts`); the answer is the view of the run read from
 * committed records after the command, by the read side (PR 5a). In the product the port is the disabled one: nothing
 * is written or read.
 */
@Controller()
@UseFilters(M4aCommandExceptionFilter)
export class M4aCommandController {
  constructor(
    @Inject(M4A_COMMANDS) private readonly port: M4aCommandPort,
    @Inject(M4aReadModel) private readonly reads: Pick<M4aReadModel, 'run'>,
    @Inject(CLOCK) private readonly clock: () => number,
  ) {}

  @ContractRoute(createM4aRunRoute)
  @KeepsValidatedRequest()
  create(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<M4aRunView> {
    return this.answer(req, res, createM4aRunRoute);
  }

  @ContractRoute(requestM4aRollbackRoute)
  @KeepsValidatedRequest()
  rollback(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<M4aRunView> {
    return this.answer(req, res, requestM4aRollbackRoute);
  }

  @ContractRoute(decideM4aRunRoute)
  @KeepsValidatedRequest()
  decide(@Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<M4aRunView> {
    return this.answer(req, res, decideM4aRunRoute);
  }

  private async answer(req: Request, res: Response, route: RouteDef): Promise<M4aRunView> {
    const outcome = await executeCurrentM4aCommand(req, route, this.port, this.clock);
    const status = outcome.created ? 201 : 200;
    if (route.responses[status] === undefined) {
      // A decision never makes a run: a port that says so is wrong.
      throw new InternalServerErrorException();
    }
    let view: M4aRunView;
    try {
      view = await this.reads.run(outcome.runId);
    } catch (error) {
      // The command is committed: a failed read of its view is the server's (500), never "no such run" or a refusal,
      // and the same key again shows it.
      throw new M4aCommandFailure(`view after commit, ${m4aErrorKind(error)}`);
    }
    res.status(status);
    return view;
  }
}
