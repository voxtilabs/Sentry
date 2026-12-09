import { Body,Controller,Delete,Get,Header,Param,ParseUUIDPipe,Post,Put,Query,Req } from '@nestjs/common';
import { IsUUID } from 'class-validator';
import type { Request } from 'express';
import type { AuthenticatedUser } from '../auth/auth.guard';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { TenantScope } from '../auth/decorators/tenant-scope.decorator';
import { OperationsQuery,SiteFilter,MailSettingsDto,GuardContactDto,CloseReviewDto } from './operations.dto';
import { OperationsService } from './operations.service';
import { PlatformReviewScope } from './platform-review-scope';
import { SkipTenantContext } from '../database/tenant-context/skip-tenant-context.decorator';
import { GuardPersonalService } from './guard-personal.service';
class SiteParam{@IsUUID() siteId!:string;}
class UserParam{@IsUUID() userId!:string;}
type Authed=Request&{user:AuthenticatedUser};
@Controller('operations')
export class OperationsController {
 constructor(private readonly ops:OperationsService,private readonly personal:GuardPersonalService,private readonly reviewScope:PlatformReviewScope){}
 @Get('sites') @Header('Cache-Control','no-store') @Permissions('reports:read') @TenantScope() sites(@Req() req:Authed){return this.ops.sites(req.user);}
 @Get('patrols') @Header('Cache-Control','no-store') @Permissions('reports:read') @TenantScope() recent(@Query() query:OperationsQuery,@Req() req:Authed){return this.ops.recent(query,req.user);}
 @Get('sites/:siteId/recipients') @Header('Cache-Control','no-store') @Permissions('reports:read') @TenantScope() recipients(@Param() p:SiteParam,@Req() req:Authed){return this.ops.recipients(p.siteId,req.user);}
 @Put('sites/:siteId/recipients') @Header('Cache-Control','no-store') @Permissions('reports:read') @TenantScope() setRecipients(@Param() p:SiteParam,@Body() input:MailSettingsDto,@Req() req:Authed){return this.ops.setRecipients(p.siteId,input.recipients,req.user,input);}
 @Get('reviews/:tenantId') @Header('Cache-Control','no-store') @SkipTenantContext()
 @Permissions('platform:tenants:manage')
 reviews(@Param('tenantId',ParseUUIDPipe) tenantId:string,@Req() req:Authed,@Query() filter:OperationsQuery) {
  return this.reviewScope.run(tenantId,req.user,()=>this.ops.reviews(filter,req.user));
 }
 @Post('reviews/:tenantId/:patrolId') @SkipTenantContext() @Permissions('platform:tenants:manage')
 finishReview(@Param('tenantId',ParseUUIDPipe) tenantId:string,@Param('patrolId',ParseUUIDPipe) patrolId:string,
  @Body() input:CloseReviewDto,@Req() req:Authed) {
  return this.reviewScope.run(tenantId,req.user,()=>this.ops.finishReview(patrolId,input.note,req.user));
 }
 @Get('guards') @Header('Cache-Control','no-store') @Permissions('reports:read') @TenantScope() guards(@Req() req:Authed,@Query() filter:SiteFilter){return this.ops.guards(req.user,filter.siteId);}
 @Get('guards/:userId') @Header('Cache-Control','no-store') @Permissions('reports:read') @TenantScope() guard(@Param() p:UserParam,@Req() req:Authed){return this.personal.read(p.userId,req.user);}
 @Put('guards/:userId') @Header('Cache-Control','no-store') @Permissions('reports:read') @TenantScope() setGuard(@Param() p:UserParam,@Body() input:GuardContactDto,@Req() req:Authed){return this.personal.write(p.userId,input,req.user);}
 @Delete('guards/:userId') @Permissions('shifts:manage') @TenantScope() archiveGuard(@Param() p:UserParam,@Req() req:Authed){return this.personal.archive(p.userId,req.user);}
}
