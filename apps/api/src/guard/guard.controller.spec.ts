import { ConflictException } from '@nestjs/common';
import type { Request } from 'express';
import type { AuthenticatedUser } from '../auth/auth.guard';
import type { DeviceSignatureService } from './device-signature.service';
import { GuardController } from './guard.controller';
import type { GuardService } from './guard.service';
import type { ReportEventDto } from './dto/report-event.dto';

describe('Novedades desde un equipo de relevo', () => {
  const body = { criticality:'panico' } as ReportEventDto;
  function request(scope?:string | string[]){
    return {
      headers:{ 'x-sentrycore-guard-scope':scope },
      user:{sub:'guardia',tenant_id:'empresa'},
    } as unknown as Request & {user:AuthenticatedUser};
  }
  const reportEvent = jest.fn();
  const controller = new GuardController({reportEvent} as unknown as GuardService, {} as DeviceSignatureService);
  beforeEach(()=>reportEvent.mockClear());
  it.each(['empresa:relevo','otra:guardia','', ['empresa:guardia','otra:relevo']])(
    'no atribuye una novedad a una sesión diferente (%j)', scope=>{
      expect(()=>controller.reportEvent(body,request(scope))).toThrow(ConflictException);
      expect(reportEvent).not.toHaveBeenCalled();
    });
  it.each([undefined,'empresa:guardia'])('acepta la sesión vigente y los clientes anteriores (%s)',scope=>{
    controller.reportEvent(body, request(scope));
    expect(reportEvent).toHaveBeenCalledWith('guardia',body);
  });
});
