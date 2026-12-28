import { Controller, Inject, Req } from '@nestjs/common';
import {
  getM4aRunRoute,
  listM4aRunEventsRoute,
  M4aEventsQuerySchema,
  M4aRunIdParamsSchema,
  type M4aEventPage,
  type M4aRunView,
} from '@swellwright/contracts';
import type { Request } from 'express';

import { ContractRoute } from '../contract-route.js';
import { M4aReadModel } from './m4a-read-model.js';

/**
 * The read side of the M4a runs (ADR 0057, Delivery PR 5a). The authentication, the permission (`runs:read`, for a session
 * or a token that carries it) and the validation of the path and the query are the contract's; the reads are the read
 * model's, and nothing here writes, sends or asks a receiver.
 */
@Controller()
export class M4aReadController {
  constructor(@Inject(M4aReadModel) private readonly reads: M4aReadModel) {}

  @ContractRoute(getM4aRunRoute)
  getRun(@Req() req: Request): Promise<M4aRunView> {
    return this.reads.run(M4aRunIdParamsSchema.parse(req.params).id);
  }

  @ContractRoute(listM4aRunEventsRoute)
  listEvents(@Req() req: Request): Promise<M4aEventPage> {
    // Express exposes the query read-only and the interceptor only checks it: read it through the contract.
    const { id } = M4aRunIdParamsSchema.parse(req.params);
    return this.reads.events(id, M4aEventsQuerySchema.parse(req.query));
  }
}
