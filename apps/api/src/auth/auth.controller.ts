import { AllowBillingOnly } from './decorators/billing-only.decorator';
import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Put,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IsUUID } from 'class-validator';
import type { Request, Response } from 'express';

import { SkipTenantContext } from '../database/tenant-context/skip-tenant-context.decorator';
import type { AuthenticatedUser } from './auth.guard';
import { SwitchCompanyDto, SupervisionAccessDto } from './dto/staff-access.dto';
import { AuthService } from './auth.service';
import { HandoffService, type HandoffTicket } from './handoff.service';
import { CompleteAuthActionDto } from './dto/complete-auth-action.dto';
import { HandoffTokenParams } from './dto/handoff-token.dto';
import { Public } from './decorators/public.decorator';
import { Permissions } from './decorators/permissions.decorator';
import { TenantScope } from './decorators/tenant-scope.decorator';
import { LoginDto } from './dto/login.dto';
import { CodeLoginDto } from './dto/code-login.dto';
import { CompanyCodeDto } from './dto/company-code.dto';
import { CompanyCardDto, SelectCompanyGuardDto } from './dto/company-card.dto';
import { NfcLoginDto } from './dto/nfc-login.dto';
import { RequestPasswordResetDto } from './dto/request-password-reset.dto';
import { clearSessionCookies, setSessionCookies, setCompanyCookie, clearCompanyCookie } from './session-cookies';

class SessionParam {
  @IsUUID()
  sessionId!: string;
}

@Controller('auth')
@SkipTenantContext()
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly handoff: HandoffService,
    private readonly config: ConfigService,
  ) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @Public()
  async login(
    @Body() input: LoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.auth.login(
      input,
      request.ip,
      request.get('user-agent') ?? 'Dispositivo desconocido',
    );
    if ('requiresTenantSelection' in result) return result;

    setSessionCookies(response, result);
    return {
      accessToken: result.accessToken,
      expiresIn: result.expiresIn,
      user: result.user,
    };
  }

  @Get('companies') @Header('Cache-Control','no-store') @Permissions('account:sessions:manage')
  companies(@Req() request: Request & {user:AuthenticatedUser}) {return this.auth.staffCompanies(request.user);}

  @Get('site-codes') @Header('Cache-Control','no-store') @Permissions('tenant:dashboard:read')
  siteCodes(@Req() request: Request & {user:AuthenticatedUser}) {return this.auth.staffSiteCodes(request.user);}

  @Post('switch-company') @HttpCode(HttpStatus.OK) @Permissions('account:sessions:manage')
  async switchCompany(@Body() input:SwitchCompanyDto,@Req() request:Request & {user:AuthenticatedUser},@Res({passthrough:true}) response:Response) {
    const session=await this.auth.switchCompany(request.user,input.tenantId,request.get('user-agent')??'Dispositivo desconocido');
    setSessionCookies(response,session);clearCompanyCookie(response);
    return {expiresIn:session.expiresIn,user:session.user};
  }
  @Get('supervision-access') @Header('Cache-Control','no-store') @Permissions('account:sessions:manage')
  supervisionDirectory(@Req() request:Request & {user:AuthenticatedUser}) {return this.auth.supervisionDirectory(request.user);}
  @Put('supervision-access') @Permissions('account:sessions:manage')
  setSupervisionAccess(@Body() input:SupervisionAccessDto,@Req() request:Request & {user:AuthenticatedUser}) {return this.auth.setSupervisionAccess(request.user,input);}

  @Post('nfc-login')
  @HttpCode(HttpStatus.OK)
  @Public()
  async nfcLogin(
    @Body() input: NfcLoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.auth.nfcLogin(
      input,
      request.ip,
      request.get('user-agent') ?? 'Dispositivo desconocido',
    );
    if ('requiresTenantSelection' in result) return result;

    setSessionCookies(response, result);
    return {
      accessToken: result.accessToken,
      expiresIn: result.expiresIn,
      user: result.user,
    };
  }

  /**
   * Ingreso del guardia con el codigo de empresa y sus seis digitos.
   *
   * Separado de `/login` y no un modo mas de aquel: tiene su propio bloqueo por
   * empresa + IP y su propia tolerancia, mas corta. Mezclarlos haria que los
   * intentos de un carril gastaran el margen del otro.
   */
  @Post('code-login')
  @HttpCode(HttpStatus.OK)
  @Public()
  async codeLogin(
    @Body() input: CodeLoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.auth.codeLogin(
      input,
      request.ip,
      request.get('user-agent') ?? 'Dispositivo desconocido',
    );
    if ('requiresTenantSelection' in result) return result;

    setSessionCookies(response, result);
    return {
      accessToken: result.accessToken,
      expiresIn: result.expiresIn,
      user: result.user,
    };
  }

  @Post('company-card')
  @HttpCode(HttpStatus.OK)
  @Public()
  async companyCard(@Body() input: CompanyCardDto, @Req() request: Request,
    @Res({ passthrough: true }) response: Response) {
    const { contextToken, ...picker } = await this.auth.companyCard(input.cardUid, request.ip ?? 'unknown', request.get('user-agent') ?? '');
    setCompanyCookie(response, contextToken);
    response.setHeader('Cache-Control', 'no-store');
    return picker;
  }

  @Post('company-code')
  @HttpCode(HttpStatus.OK)
  @Public()
  async companyCode(@Body() input: CompanyCodeDto, @Req() request: Request,
    @Res({ passthrough: true }) response: Response) {
    const { contextToken, ...picker } = await this.auth.companyCode(input.code, request.ip ?? 'unknown', request.get('user-agent') ?? '');
    setCompanyCookie(response, contextToken);
    response.setHeader('Cache-Control', 'no-store');
    return picker;
  }

  @Get('company-picker')
  @Public()
  async companyPicker(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    response.setHeader('Cache-Control', 'no-store');
    const token = request.cookies?.sentrycore_company;
    const picker = await this.auth.companyPicker(token, request.ip ?? 'unknown', request.get('user-agent') ?? '');
    if (token) setCompanyCookie(response, token);
    return picker;
  }

  @Post('guard-day/end')
  @HttpCode(HttpStatus.OK)
  @Permissions('patrols:execute')
  async endGuardDay(@Req() request: Request & { user: AuthenticatedUser },
    @Res({ passthrough: true }) response: Response) {
    const previous = request.cookies?.sentrycore_company;
    const token = await this.auth.endGuardDay(request.user, request.get('user-agent') ?? '', previous);
    if (token !== previous) await this.auth.revokeCompanyContext(previous);
    if (token) setCompanyCookie(response, token);
    else clearCompanyCookie(response);
    clearSessionCookies(response);
    return { next: '/?guardias=1' };
  }

  @Post('company-card/select')
  @HttpCode(HttpStatus.OK)
  @Public()
  async selectCompanyGuard(@Body() input: SelectCompanyGuardDto, @Req() request: Request,
    @Res({ passthrough: true }) response: Response) {
    const result = await this.auth.selectCompanyGuard(input, request.ip ?? 'unknown', request.get('user-agent') ?? '');
    setSessionCookies(response, result);
    response.setHeader('Cache-Control', 'no-store');
    return { user: result.user, expiresIn: result.expiresIn };
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Public()
  async logout(
    @Req() request: Request & { cookies?: Record<string, string> },
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.logout(request.cookies?.sentrycore_refresh, request.cookies?.sentrycore_company);
    await this.auth.revokeCompanyContext(request.cookies?.sentrycore_company);
    clearCompanyCookie(response);
    clearSessionCookies(response);
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @Public()
  async refresh(
    @Req() request: Request & { cookies?: Record<string, string> },
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.auth.refresh(request.cookies?.sentrycore_refresh, request.cookies?.sentrycore_company);
    setSessionCookies(response, result);
    return {
      accessToken: result.accessToken,
      expiresIn: result.expiresIn,
      user: result.user,
    };
  }

  /**
   * Traspaso de sesion del shell Expo al WebView (#37). Lo pide el shell con su
   * Bearer; no concede nada que el llamante no tenga ya, por eso alcanza con el
   * permiso que poseen los cuatro roles.
   */
  @Post('handoff')
  @HttpCode(HttpStatus.OK)
  @Permissions('account:sessions:manage')
  issueHandoff(@Req() request: Request & { user: AuthenticatedUser }): Promise<HandoffTicket> {
    return this.handoff.issue({
      userId: request.user.sub,
      tenantId: request.user.tenant_id,
      role: request.user.role,
      familyId: request.user.sid,
    });
  }

  /**
   * Publico por necesidad: el WebView todavia no tiene cookies, y es justamente
   * lo que viene a buscar. Lo sostiene que el token sea de un solo uso, dure 60
   * segundos y quede atado a la sesion que lo pidio.
   */
  @Get('handoff/:token')
  @Public()
  async redeemHandoff(
    @Param() params: HandoffTokenParams,
    @Res() response: Response,
  ): Promise<void> {
    const session = await this.handoff.redeem(params.token);
    setSessionCookies(response, session);
    response.setHeader('Cache-Control', 'no-store');
    // El destino sale del entorno, nunca de la peticion: aceptar un ?next=
    // convertiria el canje en un redirector abierto con cookies recien puestas.
    // 303 deja la URL con el token fuera del flujo de navegacion siguiente.
    response.redirect(
      HttpStatus.SEE_OTHER,
      new URL('/app', this.config.getOrThrow<string>('WEB_PUBLIC_URL')).toString(),
    );
  }

  /**
   * Levanta el bloqueo por intentos fallidos de un guardia.
   *
   * Va con `shifts:manage` porque quien lo necesita es el supervisor que tiene
   * al guardia parado en la puerta: el bloqueo dura hasta una hora y hasta hoy
   * no habia forma de acortarlo. Queda auditado por el interceptor, como el
   * resto de las acciones del supervisor.
   */
  @Post('desbloquear/:userId')
  @HttpCode(HttpStatus.OK)
  @Permissions('shifts:manage')
  @TenantScope()
  desbloquearAcceso(
    @Param('userId', ParseUUIDPipe) userId: string,
    @Req() request: Request & { user: AuthenticatedUser },
  ): Promise<{ identidadesLiberadas: number }> {
    return this.auth.desbloquearAcceso(userId, request.user.tenant_id);
  }

  @Post('password-reset/request')
  @HttpCode(HttpStatus.ACCEPTED)
  @Public()
  async requestPasswordReset(
    @Body() input: RequestPasswordResetDto,
    @Req() request: Request,
  ): Promise<{ message: string }> {
    await this.auth.requestPasswordReset(input.email, request.ip ?? 'unknown');
    return {
      message: 'Si el correo está registrado, recibirás instrucciones para continuar.',
    };
  }

  @Post('password-reset/complete')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Public()
  completePasswordReset(@Body() input: CompleteAuthActionDto): Promise<void> {
    return this.auth.completePasswordReset(input);
  }

  @Post('invitations/complete')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Public()
  completeInvitation(@Body() input: CompleteAuthActionDto): Promise<void> {
    return this.auth.completeInvitation(input);
  }

  @Get('session')
  @AllowBillingOnly()
  @Permissions('account:sessions:manage')
  session(@Req() request: Request & { user?: AuthenticatedUser }) {
    return {
      user: request.user
        ? {
            id: request.user.sub,
            tenantId: request.user.tenant_id,
            role: request.user.role,
            ...(request.user.billingOnly ? { billingOnly: true } : {}),
          }
        : null,
    };
  }

  @Get('sessions')
  @Permissions('account:sessions:manage')
  sessions(@Req() request: Request & { user: AuthenticatedUser }) {
    return this.auth.listSessions(request.user.sub, request.user.sid);
  }

  @Delete('sessions/:sessionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Permissions('account:sessions:manage')
  async revokeSession(
    @Param() params: SessionParam,
    @Req() request: Request & { user: AuthenticatedUser },
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const revoked = await this.auth.revokeSession(request.user.sub, params.sessionId);
    if (!revoked) throw new NotFoundException('Sesión no encontrada');
    if (params.sessionId === request.user.sid) clearSessionCookies(response);
  }

  @Delete('sessions')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Permissions('account:sessions:manage')
  async revokeAllSessions(
    @Req() request: Request & { user: AuthenticatedUser },
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.revokeAllSessions(request.user.sub);
    clearSessionCookies(response);
  }
}
