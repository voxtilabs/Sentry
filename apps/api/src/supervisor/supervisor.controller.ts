import { CompanyCodeDto } from '../auth/dto/company-code.dto';
import { Body, Controller, Delete, Get, Header, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { IsUUID } from 'class-validator';
import type { Request } from 'express';

import type { AuthenticatedUser } from '../auth/auth.guard';
import { UpdateCompanyCardDto } from '../auth/dto/company-card.dto';
import { SiteFilter } from '../operations/operations.dto';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { TenantScope } from '../auth/decorators/tenant-scope.decorator';
import { CreatePatrolDto } from './dto/create-patrol.dto';
import { CreateRouteDto, UpdateRouteDto } from './dto/create-route.dto';
import {
  AssignShiftDto,
  CreateShiftDto,
  ReassignShiftDto,
  WeekScheduleQueryDto,
} from './dto/create-shift.dto';
import { UpdateActiveDto } from '../admin/dto/update-active.dto';
import { AssignGuardNfcCardDto } from './dto/guard-nfc.dto';
import { SupervisorService } from './supervisor.service';

class SiteParam {
  @IsUUID()
  siteId!: string;
}

class GuardParam {
  @IsUUID()
  guardId!: string;
}

class RouteParam {
  @IsUUID()
  routeId!: string;
}

class ShiftParam {
  @IsUUID()
  shiftId!: string;
}

class ShiftAssignmentParam {
  @IsUUID()
  assignmentId!: string;
}

type Autenticado = Request & { user: AuthenticatedUser };

@Controller('supervisor')
@TenantScope()
export class SupervisorController {
  constructor(private readonly supervisor: SupervisorService) {}

  @Get('company-card')
  @Permissions('shifts:manage')
  companyCard(@Req() request: Autenticado) { return this.supervisor.companyCard(request.user.sub); }

  @Get('company-code')
  @Header('Cache-Control', 'no-store')
  @Permissions('shifts:manage')
  companyCode(@Req() request: Autenticado) { return this.supervisor.companyCode(request.user.sub); }

  @Put('company-code')
  @Header('Cache-Control', 'no-store')
  @Permissions('shifts:manage')
  rememberCode(@Body() input: CompanyCodeDto, @Req() req: Autenticado) {
    return this.supervisor.rememberCode(req.user.sub, input.code);
  }

  @Post('company-code')
  @Header('Cache-Control', 'no-store')
  @Permissions('shifts:manage')
  renewCompanyCode(@Req() request: Autenticado) { return this.supervisor.renewCompanyCode(request.user.sub); }

  @Put('company-card')
  @Permissions('shifts:manage')
  setCompanyCard(@Body() input: UpdateCompanyCardDto, @Req() request: Autenticado) {
    return this.supervisor.setCompanyCard(request.user.sub, input.cardUid);
  }

  /**
   * Los recintos asignados al supervisor. Va ANTES de la ruta con :siteId a
   * proposito: Nest resuelve por orden de declaracion y 'sites' no debe caer
   * en el patron 'sites/:siteId/...'.
   *
   * Permiso patrols:monitor y no routes:manage: elegir en cual de mis recintos
   * mirar es lo primero que hace cualquier pantalla del supervisor, no una
   * operacion de edicion de rutas.
   */
  /**
   * Tablero en vivo (#97): donde esta cada guardia con ronda en curso.
   * Va antes de las rutas con :siteId — Nest resuelve por orden de declaracion.
   */
  @Get('live')
  @Header('Cache-Control', 'no-store')
  @Permissions('patrols:monitor')
  liveBoard(@Req() request: Autenticado, @Query() filter: SiteFilter) {
    return this.supervisor.liveBoard(request.user.sub, filter.siteId);
  }

  @Get('jornadas')
  @Header('Cache-Control', 'no-store')
  @Permissions('patrols:monitor')
  guardArrivals(@Req() request: Autenticado, @Query() filter: SiteFilter) {
    return this.supervisor.guardArrivals(request.user.sub, filter.siteId);
  }

  @Get('route-editor/sites')
  @Permissions('routes:manage')
  routeEditorSites(@Req() request: Autenticado) {
    return this.supervisor.routeEditorSites(request.user.sub);
  }

  @Get('sites')
  @Permissions('patrols:monitor')
  listSites(@Req() request: Autenticado) {
    return this.supervisor.listAssignedSites(request.user.sub);
  }

  @Get('sites/:siteId/routes')
  @Permissions('routes:manage')
  listRoutes(@Param() params: SiteParam, @Req() request: Autenticado) {
    return this.supervisor.listRoutes(params.siteId, request.user.sub);
  }

  @Post('sites/:siteId/routes')
  @Permissions('routes:manage')
  createRoute(
    @Param() params: SiteParam,
    @Body() input: CreateRouteDto,
    @Req() request: Autenticado,
  ) {
    return this.supervisor.createRoute(params.siteId, request.user.sub, input);
  }

  @Put('routes/:routeId')
  @Permissions('routes:manage')
  updateRoute(
    @Param() params: RouteParam,
    @Body() input: UpdateRouteDto,
    @Req() request: Autenticado,
  ) {
    return this.supervisor.updateRoute(params.routeId, request.user.sub, input);
  }

  @Patch('routes/:routeId/active')
  @Permissions('routes:manage')
  setRouteActive(
    @Param() params: RouteParam,
    @Body() input: UpdateActiveDto,
    @Req() request: Autenticado,
  ) {
    return this.supervisor.setRouteActive(params.routeId, request.user.sub, input.isActive);
  }

  @Post('routes/:routeId/patrols')
  @Permissions('shifts:manage')
  createPatrol(
    @Param() params: RouteParam,
    @Body() input: CreatePatrolDto,
    @Req() request: Autenticado,
  ) {
    return this.supervisor.createPatrol(params.routeId, request.user.sub, input);
  }

  @Get('sites/:siteId/patrols')
  @Permissions('patrols:monitor')
  listPatrols(@Param() params: SiteParam, @Req() request: Autenticado) {
    return this.supervisor.listPatrols(params.siteId, request.user.sub);
  }

  @Get('sites/:siteId/shifts')
  @Permissions('shifts:manage')
  listShifts(@Param() params: SiteParam, @Req() request: Autenticado) {
    return this.supervisor.listShifts(params.siteId, request.user.sub);
  }

  @Get('sites/:siteId/guards')
  @Permissions('shifts:manage')
  listGuards(@Param() params: SiteParam, @Req() request: Autenticado) {
    return this.supervisor.listGuards(params.siteId, request.user.sub);
  }

  @Post('guards/:guardId/nfc-card')
  @Permissions('shifts:manage')
  assignGuardNfcCard(
    @Param() params: GuardParam,
    @Body() input: AssignGuardNfcCardDto,
    @Req() request: Autenticado,
  ) {
    return this.supervisor.assignGuardNfcCard(params.guardId, request.user.sub, input);
  }

  /**
   * Le da al guardia un codigo de ingreso nuevo, o le quita el que tenia.
   *
   * El codigo lo GENERA el servidor y se devuelve UNA sola vez, en claro, para
   * que el supervisor se lo pase: despues queda hasheado y no hay forma de
   * recuperarlo. Si se pierde, se genera otro.
   *
   * No se deja elegirlo a mano a proposito: un supervisor apurado pondria
   * 123456 o el año, y ese es justo el codigo que un atacante prueba primero.
   */
  @Post('guards/:guardId/login-code')
  @Permissions('shifts:manage')
  asignarCodigoDeIngreso(@Param() params: GuardParam, @Req() request: Autenticado) {
    return this.supervisor.asignarCodigoDeIngreso(params.guardId, request.user.sub);
  }

  @Delete('guards/:guardId/login-code')
  @Permissions('shifts:manage')
  quitarCodigoDeIngreso(@Param() params: GuardParam, @Req() request: Autenticado) {
    return this.supervisor.quitarCodigoDeIngreso(params.guardId, request.user.sub);
  }

  @Get('sites/:siteId/schedule')
  @Permissions('shifts:manage')
  weeklySchedule(
    @Param() params: SiteParam,
    @Query() query: WeekScheduleQueryDto,
    @Req() request: Autenticado,
  ) {
    return this.supervisor.weeklySchedule(params.siteId, request.user.sub, query.from);
  }

  @Post('sites/:siteId/shifts')
  @Permissions('shifts:manage')
  createShift(
    @Param() params: SiteParam,
    @Body() input: CreateShiftDto,
    @Req() request: Autenticado,
  ) {
    return this.supervisor.createShift(params.siteId, request.user.sub, input);
  }

  /**
   * Retira un turno del calendario, o lo vuelve a poner.
   *
   * `PATCH .../active` y no `DELETE` a proposito: el turno tiene asignaciones,
   * y esas tienen rondas con escaneos, fotos e informes. Borrarlo dejaria ese
   * historial sin dueño. Dado de baja deja de generar rondas y sale de las
   * listas, que es lo que se busca al querer "eliminarlo".
   */
  @Patch('shifts/:shiftId/active')
  @Permissions('shifts:manage')
  cambiarActivoTurno(
    @Param() params: ShiftParam,
    @Body() input: UpdateActiveDto,
    @Req() request: Autenticado,
  ) {
    return this.supervisor.cambiarActivoTurno(params.shiftId, request.user.sub, input.isActive);
  }

  @Post('shifts/:shiftId/assignments')
  @Permissions('shifts:manage')
  assignShift(
    @Param() params: ShiftParam,
    @Body() input: AssignShiftDto,
    @Req() request: Autenticado,
  ) {
    return this.supervisor.assignShift(params.shiftId, request.user.sub, input);
  }

  @Post('shifts/:shiftId/conflicts')
  @Permissions('shifts:manage')
  checkShiftConflict(
    @Param() params: ShiftParam,
    @Body() input: AssignShiftDto,
    @Req() request: Autenticado,
  ) {
    return this.supervisor.checkShiftConflict(params.shiftId, request.user.sub, input);
  }

  @Patch('assignments/:assignmentId')
  @Permissions('shifts:manage')
  reassignShift(
    @Param() params: ShiftAssignmentParam,
    @Body() input: ReassignShiftDto,
    @Req() request: Autenticado,
  ) {
    return this.supervisor.reassignShift(params.assignmentId, request.user.sub, input.guardId);
  }

  @Get('sites/:siteId/on-duty')
  @Permissions('patrols:monitor')
  onDutyNow(@Param() params: SiteParam, @Req() request: Autenticado) {
    return this.supervisor.onDutyNow(params.siteId, request.user.sub);
  }

  @Get('sites/:siteId/events')
  @Permissions('patrols:monitor')
  listEvents(@Param() params: SiteParam, @Req() request: Autenticado) {
    return this.supervisor.listEvents(params.siteId, request.user.sub);
  }
}
