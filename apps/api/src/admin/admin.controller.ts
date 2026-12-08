import { CreateTrialCompanyDto } from './dto/create-trial-company.dto';
import { CompanyCodeDto } from '../auth/dto/company-code.dto';
import { GuardPersonalService, normalizeGuardRut } from '../operations/guard-personal.service';
import { Body, Controller, Delete, Get, Header, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { IsBoolean, IsUUID } from 'class-validator';
import type { Request } from 'express';

import type { AuthenticatedUser } from '../auth/auth.guard';
import { UpdateCompanyCardDto } from '../auth/dto/company-card.dto';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { TenantScope } from '../auth/decorators/tenant-scope.decorator';
import { AdminService } from './admin.service';
import { CreateCheckpointDto } from './dto/create-checkpoint.dto';
import { CreateContractorSiteDto, CreateSiteDto } from './dto/create-site.dto';
import { CreateTenantUserDto, UpdateTenantUserDto } from './dto/create-user.dto';
import { ImportCheckpointsDto } from './dto/import-checkpoints.dto';
import { UpdateActiveDto } from './dto/update-active.dto';
import { UpdateAuthPolicyDto } from './dto/update-auth-policy.dto';
import { RegisterTagDto, ResolveTagQuery } from './dto/register-tag.dto';
import {
  ReplaceSiteBusinessHoursDto,
  ReplaceSiteHolidaysDto,
} from './dto/site-calendar.dto';
import { UpdateSiteDto } from './dto/update-site.dto';
import { PhotoOverrideDto, UpdateCheckpointDto } from './dto/update-checkpoint.dto';

class UserParam {
  @IsUUID()
  userId!: string;
}

class ClientParam {
  @IsUUID()
  clientId!: string;
}

class SiteParam {
  @IsUUID()
  siteId!: string;
}

class AssignmentParam extends UserParam {
  @IsUUID()
  siteId!: string;
}

class CheckpointParam {
  @IsUUID()
  checkpointId!: string;
}

class TagParam {
  @IsUUID()
  tagId!: string;
}

class AssignmentDto {
  @IsBoolean()
  assigned!: boolean;
}

type Autenticado = Request & { user: AuthenticatedUser };

@Controller('admin')
@TenantScope()
export class AdminController {
  constructor(private readonly admin: AdminService, private readonly personal: GuardPersonalService) {}

  @Get('company-card')
  @Permissions('tenant:users:manage')
  companyCard() { return this.admin.companyCard(); }

  @Get('company-code')
  @Header('Cache-Control', 'no-store')
  @Permissions('tenant:users:manage')
  companyCode() { return this.admin.companyCode(); }

  @Put('company-code')
  @Header('Cache-Control', 'no-store')
  @Permissions('tenant:users:manage')
  rememberCode(@Body() input: CompanyCodeDto) { return this.admin.rememberCode(input.code); }

  @Post('company-code')
  @Header('Cache-Control', 'no-store')
  @Permissions('tenant:users:manage')
  renewCompanyCode() { return this.admin.renewCompanyCode(); }

  @Put('company-card')
  @Permissions('tenant:users:manage')
  setCompanyCard(@Body() input: UpdateCompanyCardDto) { return this.admin.setCompanyCard(input.cardUid); }

  @Get('users')
  @Permissions('tenant:users:manage')
  listUsers() {
    return this.admin.listUsers();
  }

  @Get('quota')
  @Permissions('tenant:users:manage')
  getQuota() {
    return this.admin.getTenantQuota();
  }

  @Get('security/policy')
  @Permissions('tenant:security:manage')
  getAuthPolicy() {
    return this.admin.getAuthPolicy();
  }

  @Patch('security/policy')
  @Permissions('tenant:security:manage')
  updateAuthPolicy(@Body() input: UpdateAuthPolicyDto) {
    return this.admin.updateAuthPolicy(input);
  }

  @Get('security/events')
  @Permissions('tenant:security:manage')
  securityEvents() {
    return this.admin.listSecurityEvents();
  }

  @Post('users')
  @Permissions('tenant:users:manage')
  async createUser(@Body() input: CreateTenantUserDto,@Req() req:Autenticado) {
    if(input.rut !== undefined) normalizeGuardRut(input.rut);
    const result=await this.admin.createUser(input);
    if(input.role==='GUARDIA' && (input.rut || input.phone || input.emergencyName || input.emergencyPhone || input.shiftCategory)) {
      await this.personal.write(result.id, input, req.user);
    }
    return result;
  }

  @Patch('users/:userId')
  @Permissions('tenant:users:manage')
  async updateUser(@Param() params: UserParam, @Body() input: UpdateTenantUserDto,@Req() req:Autenticado) {
    if(input.rut !== undefined) normalizeGuardRut(input.rut);
    const result=await this.admin.updateUser(params.userId,input);
    if(input.role==='GUARDIA' && [input.rut, input.phone, input.emergencyName, input.emergencyPhone, input.shiftCategory].some(value => value !== undefined)) {
      await this.personal.write(params.userId, input, req.user);
    }
    if(input.role!=='GUARDIA')await this.personal.clearForRoleChange(params.userId,req.user);
    return result;
  }

  @Patch('users/:userId/active')
  @Permissions('tenant:users:manage')
  setUserActive(@Param() params: UserParam, @Body() input: UpdateActiveDto) {
    return this.admin.setUserActive(params.userId, input.isActive);
  }

  @Delete('users/:userId/sessions')
  @Permissions('tenant:users:manage')
  revokeUserSessions(@Param() params: UserParam) {
    return this.admin.revokeUserSessions(params.userId);
  }

  @Get('trial-companies')
  @Header('Cache-Control', 'no-store')
  @Permissions('tenant:sites:manage')
  trialCompanyStatus() { return this.admin.trialCompanyStatus(); }

  @Post('trial-companies')
  @Permissions('tenant:sites:manage')
  createTrialCompany(@Body() input: CreateTrialCompanyDto) { return this.admin.createTrialCompany(input); }

  @Patch('trial-companies/:clientId/active')
  @Permissions('tenant:sites:manage')
  setClientActive(@Param() params: ClientParam, @Body() input: UpdateActiveDto) {
    return this.admin.archiveClient(params.clientId, !input.isActive);
  }

  @Get('sites/:siteId/team')
  @Header('Cache-Control', 'no-store')
  @Permissions('tenant:users:manage')
  siteTeam(@Param() params: SiteParam) {
    return this.admin.siteTeam(params.siteId);
  }

  @Patch('sites/:siteId/team/:userId')
  @Permissions('tenant:users:manage')
  assignWorkspaceGuard(@Param() params: AssignmentParam, @Body() input: AssignmentDto) {
    return this.admin.assignWorkspaceGuard(params.userId, params.siteId, input.assigned);
  }

  @Get('sites')
  @Permissions('tenant:sites:manage')
  listSites() {
    return this.admin.listSites();
  }

  @Post('sites')
  @Permissions('tenant:sites:manage')
  createSite(@Body() input: CreateSiteDto) {
    return this.admin.createSite(input);
  }

  @Post('sites/contractor')
  @Permissions('tenant:sites:manage')
  createContractorSite(@Body() input: CreateContractorSiteDto) {
    return this.admin.createContractorSite(input);
  }

  @Patch('sites/:siteId')
  @Permissions('tenant:sites:manage')
  updateSite(@Param() params: SiteParam, @Body() input: UpdateSiteDto) {
    return this.admin.updateSite(params.siteId, input);
  }

  @Patch('sites/:siteId/active')
  @Permissions('tenant:sites:manage')
  setSiteActive(@Param() params: SiteParam, @Body() input: UpdateActiveDto) {
    return this.admin.setSiteActive(params.siteId, input.isActive);
  }

  /**
   * Borra un recinto SIN historia. Con rondas o novedades responde 409 y dice
   * cuantas: el esquema protege la evidencia con ON DELETE RESTRICT y esto solo
   * traduce esa negativa a algo que el administrador entienda.
   */
  @Delete('sites/:siteId')
  @Permissions('tenant:sites:manage')
  deleteSite(@Param() params: SiteParam, @Req() request: Autenticado) {
    return this.admin.deleteSite(params.siteId, { actorId: request.user.sub });
  }

  @Get('sites/:siteId/business-hours')
  @Permissions('tenant:sites:manage')
  listBusinessHours(@Param() params: SiteParam) {
    return this.admin.listBusinessHours(params.siteId);
  }

  @Put('sites/:siteId/business-hours')
  @Permissions('tenant:sites:manage')
  replaceBusinessHours(
    @Param() params: SiteParam,
    @Body() input: ReplaceSiteBusinessHoursDto,
  ) {
    return this.admin.replaceBusinessHours(params.siteId, input.hours);
  }

  @Get('sites/:siteId/holidays')
  @Permissions('tenant:sites:manage')
  listHolidays(@Param() params: SiteParam) {
    return this.admin.listHolidays(params.siteId);
  }

  @Put('sites/:siteId/holidays')
  @Permissions('tenant:sites:manage')
  replaceHolidays(@Param() params: SiteParam, @Body() input: ReplaceSiteHolidaysDto) {
    return this.admin.replaceHolidays(params.siteId, input.holidays);
  }

  @Patch('users/:userId/sites/:siteId')
  @Permissions('tenant:users:manage', 'tenant:sites:manage')
  setSupervisorSite(
    @Param() params: AssignmentParam,
    @Body() input: AssignmentDto,
  ) {
    return this.admin.setSupervisorSite(params.userId, params.siteId, input.assigned);
  }

  @Get('sites/:siteId/checkpoints')
  @Permissions('tenant:sites:manage')
  listCheckpoints(@Param() params: SiteParam) {
    return this.admin.listCheckpoints(params.siteId);
  }

  // El actor de las escrituras de terreno sale SIEMPRE de `request.user.sub`
  // (el token), nunca del cuerpo ni de la URL: es lo que queda en audit_log.
  // Estas rutas siguen siendo del ADMIN y operan sobre el tenant entero — el
  // SUPERVISOR entra por PuntosSupervisorController, acotado a sus recintos.
  @Post('sites/:siteId/checkpoints')
  @Permissions('tenant:sites:manage')
  createCheckpoint(
    @Param() params: SiteParam,
    @Body() input: CreateCheckpointDto,
    @Req() request: Autenticado,
  ) {
    return this.admin.createCheckpoint(params.siteId, input, { actorId: request.user.sub });
  }

  @Post('sites/:siteId/checkpoints/import')
  @Permissions('tenant:sites:manage')
  importCheckpoints(
    @Param() params: SiteParam,
    @Body() input: ImportCheckpointsDto,
    @Req() request: Autenticado,
  ) {
    return this.admin.importCheckpoints(params.siteId, input.checkpoints, {
      actorId: request.user.sub,
    });
  }

  @Patch('checkpoints/:checkpointId')
  @Permissions('tenant:sites:manage')
  updateCheckpoint(
    @Param() params: CheckpointParam,
    @Body() input: UpdateCheckpointDto,
    @Req() request: Autenticado,
  ) {
    return this.admin.updateCheckpoint(params.checkpointId, input, { actorId: request.user.sub });
  }

  @Patch('checkpoints/:checkpointId/photo')
  @Permissions('tenant:sites:manage')
  setCheckpointPhoto(
    @Param() params: CheckpointParam,
    @Body() input: PhotoOverrideDto,
    @Req() request: Autenticado,
  ) {
    return this.admin.setCheckpointPhoto(params.checkpointId, input.requiresPhoto, {
      actorId: request.user.sub,
    });
  }

  @Patch('checkpoints/:checkpointId/active')
  @Permissions('tenant:sites:manage')
  setCheckpointActive(
    @Param() params: CheckpointParam,
    @Body() input: UpdateActiveDto,
    @Req() request: Autenticado,
  ) {
    return this.admin.setCheckpointActive(params.checkpointId, input.isActive, {
      actorId: request.user.sub,
    });
  }

  @Get('checkpoints/:checkpointId/tags')
  @Permissions('tenant:sites:manage')
  listTags(@Param() params: CheckpointParam) {
    return this.admin.listTags(params.checkpointId);
  }

  @Post('checkpoints/:checkpointId/tags')
  @Permissions('tenant:sites:manage')
  registerTag(
    @Param() params: CheckpointParam,
    @Body() input: RegisterTagDto,
    @Req() request: Autenticado,
  ) {
    return this.admin.registerTag(params.checkpointId, input, { actorId: request.user.sub });
  }

  @Delete('tags/:tagId')
  @Permissions('tenant:sites:manage')
  retireTag(@Param() params: TagParam, @Req() request: Autenticado) {
    return this.admin.retireTag(params.tagId, { actorId: request.user.sub });
  }

  @Get('tags/resolve')
  @Permissions('tenant:sites:manage')
  resolveTag(@Query() query: ResolveTagQuery) {
    return this.admin.resolveTag(query.uid);
  }
}
