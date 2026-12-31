import { Body, Controller, Inject, Req, Res } from '@nestjs/common';
import {
  type ConfirmHostKeyRequest,
  confirmHostKeyRoute,
  type EnrollmentPreflightRequest,
  type EnrollmentReport,
  type EnrollmentState,
  getEnrollmentRoute,
  type HostKeyConfirmation,
  runEnrollmentPreflightRoute,
  ServerIdParamsSchema,
} from '@swellwright/contracts';
import type { Request, Response } from 'express';

import { type AuthedRequest, requestMeta, requireAuth } from '../auth/context.js';
import { ContractRoute } from '../contract-route.js';
import { EnrollmentService } from './enrollment.service.js';

const actorOf = (req: AuthedRequest): { id: string; name: string } => {
  const { user } = requireAuth(req);
  return { id: user.id, name: user.username };
};

/** The first steps of enrolling a clean server (ADR 0060): the host key, then one read-only look. */
@Controller()
export class EnrollmentController {
  constructor(@Inject(EnrollmentService) private readonly enrollment: EnrollmentService) {}

  @ContractRoute(getEnrollmentRoute)
  state(@Req() req: Request): Promise<EnrollmentState> {
    return this.enrollment.state(ServerIdParamsSchema.parse(req.params).id);
  }

  @ContractRoute(confirmHostKeyRoute)
  async confirmHostKey(
    @Body() body: ConfirmHostKeyRequest,
    @Req() req: AuthedRequest,
    @Res({ passthrough: true }) res: Response,
  ): Promise<HostKeyConfirmation> {
    const { id } = ServerIdParamsSchema.parse(req.params);
    const confirmation = await this.enrollment.confirmHostKey(
      actorOf(req),
      id,
      body,
      requestMeta(req),
    );
    res.status(confirmation.created ? 201 : 200);
    return confirmation;
  }

  @ContractRoute(runEnrollmentPreflightRoute)
  preflight(
    @Body() body: EnrollmentPreflightRequest,
    @Req() req: AuthedRequest,
  ): Promise<EnrollmentReport> {
    const { id } = ServerIdParamsSchema.parse(req.params);
    return this.enrollment.preflight(actorOf(req), id, body, requestMeta(req));
  }
}
