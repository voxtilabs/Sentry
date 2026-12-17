import { Transform } from 'class-transformer';
import { Body,Controller,Delete,Param,ParseUUIDPipe,Patch,Post,Req } from '@nestjs/common';
import { IsString,IsUUID,Length } from 'class-validator';
import { randomBytes,randomUUID } from 'node:crypto';
import type { Request } from 'express';
import type { AuthenticatedUser } from '../auth/auth.guard';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { TenantScope } from '../auth/decorators/tenant-scope.decorator';
import { OperationsService } from '../operations/operations.service';
import { GuardPersonalService,normalizeGuardRut } from '../operations/guard-personal.service';
import { AuditService } from '../audit/audit.service';
import { AdminService } from './admin.service';
import { UpdateSiteDto } from './dto/update-site.dto';
import { CreateSiteDto } from './dto/create-site.dto';
import { GuardContactDto } from '../operations/operations.dto';
class CreateGuardDto extends GuardContactDto {
 @IsUUID() siteId!:string;
 @Transform(({value}:{value:unknown})=>typeof value==='string'?value.trim():value) @IsString() @Length(2,80) givenName!:string;
 @Transform(({value}:{value:unknown})=>typeof value==='string'?value.trim():value) @IsString() @Length(2,80) familyName!:string;
}
@Controller('personnel') @TenantScope()
export class GuardRegistrationController{
 constructor(private readonly admin:AdminService,private readonly ops:OperationsService,private readonly personal:GuardPersonalService,private readonly audit:AuditService){}
 @Post('sites') @Permissions('shifts:manage')
 async createSite(@Body() input: CreateSiteDto, @Req() req: Request & { user: AuthenticatedUser }) {
  return this.admin.createSite(input, req.user.sub);
 }
 @Delete('sites/:id') @Permissions('shifts:manage')
 async deleteSite(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request & { user: AuthenticatedUser }) {
  await this.ops.site(id, req.user);
  return this.admin.deleteSite(id, { actorId: req.user.sub, supervisorId: req.user.sub });
 }
 @Patch('sites/:id') @Permissions('shifts:manage')
 async updateSite(@Param('id', ParseUUIDPipe) id: string, @Body() input: UpdateSiteDto,
   @Req() req: Request & { user: AuthenticatedUser }) {
  await this.ops.site(id, req.user);
  const result = await this.admin.updateSite(id, input);
  await this.audit.record({ actorId: req.user.sub, actorLabel: req.user.role,
    action: 'recinto.actualizado', entityType: 'site', entityId: id, summary: 'Datos del recinto actualizados' });
  return result;
 }
 @Post('guards') @Permissions('reports:read')
 async create(@Body() input:CreateGuardDto,@Req() req:Request&{user:AuthenticatedUser}){
  await this.ops.site(input.siteId,req.user);
  if(input.rut!==undefined)normalizeGuardRut(input.rut);
  const result=await this.admin.createSiteGuard({givenName:input.givenName.trim(),familyName:input.familyName.trim(),username:'guard.'+randomUUID(),password:randomBytes(32).toString('base64url')},input.siteId);
  if(input.rut || input.phone || input.emergencyName || input.emergencyPhone || input.shiftCategory)
    await this.personal.write(result.id, input, req.user);
  await this.audit.record({actorId:req.user.sub,actorLabel:req.user.role,action:'usuario.creado',entityType:'user',entityId:result.id,summary:'Guardia creado y asignado a un recinto autorizado'});
  return result;
 }
}
