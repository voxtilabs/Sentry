import {
  Body,
  ConflictException,
  Controller,
  Get,
  GoneException,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';

import type { AuthenticatedUser } from '../auth/auth.guard';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { TenantScope } from '../auth/decorators/tenant-scope.decorator';
import { CreateScanDto } from './dto/create-scan.dto';
import { FinishEarlyDto } from './dto/finish-early.dto';
import { EnrollDeviceKeyDto } from './dto/enroll-device-key.dto';
import { ReportEventDto } from './dto/report-event.dto';
import { ShiftMarkDto } from './dto/shift-mark.dto';
import { GuardService } from './guard.service';
import { DeviceSignatureService } from './device-signature.service';

@Controller('guard')
@TenantScope()
export class GuardController {
  constructor(
    private readonly guardService: GuardService,
    private readonly signatures: DeviceSignatureService,
  ) {}

  /*
   * La clave de firma la registra cualquiera que use la app en su telefono, no
   * solo el guardia: desde #231 el SUPERVISOR da de alta puntos con el lector
   * NFC, y el puente aborta el saludo si esto responde 403 —dejandolo sin
   * escaneo y sin explicacion en pantalla—.
   */
  @Post('device-signing-key')
  @Permissions('device:signing-key:enroll')
  enrollDeviceKey(
    @Body() input: EnrollDeviceKeyDto,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    return this.signatures.enroll(request.user.sub, input.deviceId, input.key);
  }

  @Get('home')
  @Permissions('patrols:execute')
  async home(
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    const home = await this.guardService.getHome(request.user.sub, request.user.site_id);
    return { ...home, recoveryScope: `${request.user.tenant_id}:${request.user.sub}` };
  }

  @Post('patrols/:patrolId/start')
  @Permissions('patrols:execute')
  start(
    @Param('patrolId') patrolId: string,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    return this.guardService.startPatrol(patrolId, request.user.sub);
  }

  @Post('patrols/:patrolId/scans')
  @Permissions('patrols:execute')
  scan(
    @Param('patrolId') patrolId: string,
    @Body() input: CreateScanDto,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    return this.guardService.registerScan(patrolId, request.user.sub, input);
  }

  @Post('patrols/:patrolId/confirm-flow')
  @Permissions('patrols:execute')
  confirmRoundFlow(@Param('patrolId', ParseUUIDPipe) id: string, @Req() r: Request & { user: AuthenticatedUser }) {
    return this.guardService.confirmRoundFlow(id,r.user.sub);
  }

  @Get('patrols/:patrolId/scans/:scanId/gps-context')
  @Header('Cache-Control', 'private, no-store')
  @Permissions('patrols:execute')
  scanGpsContext(
    @Param('patrolId', ParseUUIDPipe) patrolId: string,
    @Param('scanId', ParseUUIDPipe) scanId: string,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    return this.guardService.scanGpsContext(patrolId, scanId, request.user.sub, request.user.site_id);
  }

  @Post('shift/start')
  @Permissions('patrols:execute')
  startShift(@Body() input: ShiftMarkDto, @Req() request: Request & { user: AuthenticatedUser }) {
    return this.guardService.startShift(request.user.sub, input);
  }

  @Post('shift/end')
  @Permissions('patrols:execute')
  endShift(@Body() input: ShiftMarkDto, @Req() request: Request & { user: AuthenticatedUser }) {
    return this.guardService.endShift(request.user.sub, input);
  }

  @Post('routes/:routeId/voluntary-patrol')
  @Permissions('patrols:execute')
  startVoluntaryPatrol(
    @Param('routeId') routeId: string,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    return this.guardService.startVoluntaryPatrol(request.user.sub, routeId);
  }

  // Una pantalla guardada en el teléfono todavía puede intentar esta llamada.
  @Post('sites/:siteId/free-roam')
  @Permissions('patrols:execute')
  startFreeRoamPatrol(): never {
    throw new GoneException('El recorrido libre ya no está disponible. Puedes iniciar una ronda voluntaria.');
  }

  /*
   * Cerrarlo es parte de la funcion, no un extra: sin esto el recorrido queda
   * abierto hasta vencer y la traza sigue registrando la posicion del guardia
   * despues de que volvio a su puesto.
   */
  @Post('patrols/:patrolId/free-roam/finish')
  @Permissions('patrols:execute')
  finishFreeRoamPatrol(
    @Param('patrolId') patrolId: string,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    return this.guardService.finishFreeRoamPatrol(request.user.sub, patrolId);
  }

  /*
   * Pausar y reanudar (#231). La pausa DETIENE la traza: el servidor rechaza
   * las posiciones de una ronda que no esta `en_curso`, asi que no depende de
   * que el telefono deje de mandarlas.
   */
  @Post('patrols/:patrolId/pause')
  @Permissions('patrols:execute')
  pausePatrol(
    @Param('patrolId') patrolId: string,
    @Body() input: FinishEarlyDto,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    return this.guardService.pausePatrol(request.user.sub, patrolId, input.reason);
  }

  @Post('patrols/:patrolId/resume')
  @Permissions('patrols:execute')
  resumePatrol(
    @Param('patrolId') patrolId: string,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    return this.guardService.resumePatrol(request.user.sub, patrolId);
  }

  /*
   * Terminar la ronda sin haber marcado todos los puntos (#231). Queda
   * `incompleta` con el cumplimiento REAL: es una salida para el guardia, no
   * una forma de fingir que recorrio.
   */
  @Post('patrols/:patrolId/finish-early')
  @Permissions('patrols:execute')
  finishPatrolEarly(
    @Param('patrolId') patrolId: string,
    @Body() input: FinishEarlyDto,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    return this.guardService.finishPatrolEarly(request.user.sub, patrolId, input.reason);
  }

  @Get('events')
  @Permissions('patrols:execute')
  listEvents(@Req() req: Request & { user: AuthenticatedUser }) {
    return this.guardService.listOwnEvents(req.user.sub);
  }

  @Post('events')
  @Permissions('patrols:execute')
  reportEvent(
    @Body() input: ReportEventDto,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    // La cookie puede haber rotado durante la captura de una foto o un relevo.
    // El alcance de la vista solo puede impedir la operación, nunca autorizarla.
    const expected = request.headers['x-sentrycore-guard-scope'];
    if (expected !== undefined && expected !== `${request.user.tenant_id}:${request.user.sub}`) {
      throw new ConflictException('Este registro pendiente pertenece a otra sesión');
    }
    return this.guardService.reportEvent(request.user.sub, input);
  }

  /**
   * ¿Alguien recibio y acuso el evento de panico? (#125)
   *
   * Es la mitad que le falta al boton: apretarlo y no saber si llego deja al
   * guardia igual de solo que antes. Devuelve la ETIQUETA de quien acuso, nunca
   * su id — a el no le sirve un UUID y expone al otro sin motivo.
   */
  @Get('events/:eventId/acuse')
  @Permissions('patrols:execute')
  eventAcknowledgement(
    @Param('eventId') eventId: string,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    return this.guardService.eventAcknowledgement(eventId, request.user.sub);
  }
}
