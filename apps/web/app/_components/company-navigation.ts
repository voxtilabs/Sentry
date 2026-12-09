import type { StaffCompany } from '@sentrycore/shared';
import { operationRequest } from './operations-client';
import { rememberSessionLifetime, withSessionChange } from './use-session-refresh';
import { guardarCodigoEmpresa } from '../_lib/codigo-empresa';
import type { ReportStatus } from './summary-actions';
import { staffViewQuery } from './panel-navigation';

export const STAFF_COMPANY_CHANGE_KEY='sentrycore.staff.company';

export async function switchStaffCompany(apiUrl:string,company:StaffCompany,currentTenantId:string|null):Promise<void> {
 if(company.tenantId!==currentTenantId) {
  await withSessionChange(async()=>{
   const session=await operationRequest<{expiresIn:number}>(`${apiUrl}/auth/switch-company`,'POST',{tenantId:company.tenantId});
   rememberSessionLifetime(session.expiresIn);
   guardarCodigoEmpresa(company.tenantSlug);
   // All staff tabs share the HttpOnly cookies; refresh their company context too.
   try {window.localStorage.setItem(STAFF_COMPANY_CHANGE_KEY,`${company.tenantId}:${Date.now()}`);} catch { /* Storage may be disabled. */ }
  });
 }
}

export async function openStaffCompany(apiUrl:string,company:StaffCompany,currentTenantId:string|null,view='recintos',siteId?:string,overviewScope?:string, range?:{from:string;to:string;status?:ReportStatus;operationalDay?:boolean}):Promise<void> {
 await switchStaffCompany(apiUrl, company, currentTenantId);
 const targetView=company.role==='ADMIN' && view==='terreno'?'recintos':view;
 const params = new URLSearchParams(staffViewQuery(targetView,siteId,overviewScope));
 if (range) {
  params.set('desde', range.from);
  params.set('hasta', range.to);
  if (range.status) params.set('estado', range.status);
  if (range.operationalDay) params.set('diaOperativo', 'true');
 }
 window.location.assign(`/app/${company.role.toLowerCase()}?${params}`);
}
