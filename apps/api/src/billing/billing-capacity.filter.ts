import { Catch, HttpStatus, type ArgumentsHost } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import type { Response } from 'express';
import { QueryFailedError } from 'typeorm';

@Catch(QueryFailedError)
export class BillingCapacityFilter extends BaseExceptionFilter {
  override catch(error: QueryFailedError, host: ArgumentsHost) {
    if ((error.driverError as { constraint?: string } | undefined)?.constraint !== 'billing_capacity') return super.catch(error, host);
    host.switchToHttp().getResponse<Response>().status(HttpStatus.CONFLICT).json({
      statusCode: HttpStatus.CONFLICT,
      message: 'El cambio supera la cantidad de recintos o supervisores contratada.',
    });
  }
}
