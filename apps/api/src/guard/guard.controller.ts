import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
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

  /*
   * `siteId` se valida como UUID aqui y no en el servicio: la consulta lo
   * compara con `$2::uuid` y un valor mal formado —la URL la puede editar
   * cualquiera— saldria como 22P02, o sea un 500 en la pantalla principal del
   * guardia. Opcional: sin recinto elegido se responde la ronda que haya.
   */
  @Get('home')
  @Permissions('patrols:execute')
  async home(
    @Req() request: Request & { user: AuthenticatedUser },
    @Query('siteId', new ParseUUIDPipe({ optional: true })) siteId?: string,
  ) {
    const home = await this.guardService.getHome(request.user.sub, siteId);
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

  /*
   * El recorrido libre (#231). Es la excepcion —un ruido, una alarma, una
   * vuelta fuera de lo planificado— y por eso va aparte de la ronda
   * voluntaria: aquella recorre una ruta de verdad, esta no tiene ninguna.
   */
  @Post('sites/:siteId/free-roam')
  @Permissions('patrols:execute')
  startFreeRoamPatrol(
    @Param('siteId') siteId: string,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    return this.guardService.startFreeRoamPatrol(request.user.sub, siteId);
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
