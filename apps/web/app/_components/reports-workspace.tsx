'use client';
import { useEffect,useState } from 'react';
import { InformesPanel,type RondaInformable } from './informes-panel';
import { operationRequest,operationError,type OperationSite } from './operations-client';
import { isReportStatus, reportStatuses, type ReportStatus } from './summary-actions';

interface ReportPatrol extends RondaInformable{siteId:string;guardName:string;timezone:string;}
interface Recent{patrols:ReportPatrol[];hasMore:boolean;nextOffset:number;}
export function ReportsWorkspace({apiUrl,initialSiteId,scopeInHeader=false,initialFrom='',initialTo='',initialStatus='',operationalDay=false}:{
  apiUrl:string;initialSiteId?:string;scopeInHeader?:boolean;initialFrom?:string;initialTo?:string;initialStatus?:string;operationalDay?:boolean;
}){
 const [sites,setSites]=useState<OperationSite[]>([]),[localSite,setSite]=useState(initialSiteId??''),[from,setFrom]=useState(initialFrom),[to,setTo]=useState(initialTo),[offset,setOffset]=useState(0),[photos,setPhotos]=useState(false),[guardNames,setGuardNames]=useState(true),[data,setData]=useState<Recent|null>(null),[error,setError]=useState(''),[loading,setLoading]=useState(true),[downloading,setDownloading]=useState(false);
 const [status,setStatus]=useState<ReportStatus|''>(isReportStatus(initialStatus)?initialStatus:'');
 const [useOperationalDay,setUseOperationalDay]=useState(operationalDay);
 const site=scopeInHeader ? (initialSiteId??'') : localSite;
 useEffect(()=>{if(scopeInHeader)return;const c=new AbortController();void operationRequest<OperationSite[]>(`${apiUrl}/operations/sites`,'GET',undefined,c.signal).then(setSites).catch(e=>{if(!c.signal.aborted)setError(operationError(e));});return()=>c.abort();},[apiUrl,scopeInHeader]);
 useEffect(() => {
   const controller = new AbortController();
   const query = new URLSearchParams({ limit: '50', offset: String(offset) });
   if (site) query.set('siteId', site);
   if (from) query.set('from', from);
   if (to) query.set('to', to);
   if (status) query.set('status', status);
   if (useOperationalDay) query.set('operationalDay', 'true');
   let timer: ReturnType<typeof setTimeout> | undefined;
   let fetching = false;
   let delay = 0;
   const refresh = async (initial = false) => {
     if (controller.signal.aborted || fetching || (!initial && document.hidden)) return;
     clearTimeout(timer);
     fetching = true;
     const request = new AbortController();
     const abort = () => request.abort();
     controller.signal.addEventListener('abort', abort, { once: true });
     const deadline = setTimeout(abort, 12_000);
     try {
       const result = await operationRequest<Recent>(
         `${apiUrl}/operations/patrols?${query}`, 'GET', undefined,
         request.signal,
       );
       if (controller.signal.aborted) return;
       setData(result);
       setError('');
       // Tras el último NFC la ronda ya tiene cumplimiento. La emisión del
       // informe termina recién cuando llega la evidencia o vence su plazo.
       delay = result.patrols.some(p => p.reportPending) ? 4_000 :
         result.patrols.some(p => p.status === 'en_curso' || p.status === 'pausada') ? 20_000 : 0;
     } catch (cause) {
       if (controller.signal.aborted) return;
       if (initial) setError(operationError(cause));
       delay = 15_000;
     } finally {
       clearTimeout(deadline);
       controller.signal.removeEventListener('abort', abort);
       fetching = false;
       if (!controller.signal.aborted) {
         if (initial) setLoading(false);
         if (delay) timer = setTimeout(() => void refresh(), delay);
       }
     }
   };
   const resume = () => { if (delay) void refresh(); };
   setLoading(true);
   setError('');
   void refresh(true);
   document.addEventListener('visibilitychange', resume);
   window.addEventListener('online', resume);
   return () => {
     controller.abort();
     clearTimeout(timer);
     document.removeEventListener('visibilitychange', resume);
     window.removeEventListener('online', resume);
   };
 }, [apiUrl, site, from, to, offset, status, useOperationalDay]);
 async function summary(){setDownloading(true);setError('');const q=new URLSearchParams({photos:String(photos),guardNames:String(guardNames)});if(from)q.set('from',from);if(to)q.set('to',to);try{const response=await fetch(`${apiUrl}/reports/sites/${site}?${q}`,{credentials:'include',cache:'no-store'});if(!response.ok){const d=await response.json() as {message?:string};throw new Error(d.message??'No pudimos generar el resumen.');}const url=URL.createObjectURL(await response.blob());const a=document.createElement('a');a.href=url;a.download=`resumen-rondas-${photos?'con-fotos':'sin-fotos'}.pdf`;a.click();window.setTimeout(()=>URL.revokeObjectURL(url),10000);}catch(e){setError(operationError(e));}finally{setDownloading(false);}}
 return <section className="operations-reports"><div className="management-card"><div className="card-heading"><div><span className="eyebrow">Historial de operación</span><h2>Informes recientes</h2></div></div><p className="section-explanation">{scopeInHeader ? (site ? 'Rondas del recinto seleccionado, de la más reciente a la más antigua.' : 'Rondas de tus recintos en la empresa actual. Usa el selector de arriba para cambiar de recinto.') : 'Todas las rondas de tus recintos, de la más reciente a la más antigua.'}</p><div className="operations-filters" data-tour-detail="informes">{!scopeInHeader && <label>Recinto<select aria-label="Recinto" value={site} onChange={e=>{setSite(e.target.value);setOffset(0);}}><option value="">Todos los recintos</option>{sites.map(s=><option key={s.id} value={s.id}>{s.name} · {s.branchName}</option>)}</select></label>}<label>Desde<input type="date" value={from} onChange={e=>{setFrom(e.target.value);setOffset(0);}}/></label><label>Hasta<input type="date" value={to} min={from||undefined} onChange={e=>{setTo(e.target.value);setOffset(0);}}/></label><label>Estado<select aria-label="Estado" value={status} onChange={event=>{ const value=event.target.value;setStatus(isReportStatus(value)?value:'');setOffset(0); }}>
   <option value="">Todos los estados</option>
   {Object.entries(reportStatuses).map(([value,label])=><option key={value} value={value}>{label}</option>)}
 </select></label>
 <button type="button" className="secondary-button" onClick={()=>{if(!scopeInHeader)setSite('');setFrom('');setTo('');setStatus('');setOffset(0);setUseOperationalDay(false);}}>Limpiar filtros</button></div>
 <div className="operations-summary"><label>Resumen de rondas<select aria-label="Resumen de rondas" value={String(photos)} onChange={e=>setPhotos(e.target.value==='true')}><option value="false">Sin fotos · más liviano</option><option value="true">Con fotos de las rondas</option></select></label><label className="report-name-option"><input type="checkbox" checked={guardNames} onChange={e=>setGuardNames(e.target.checked)}/>Incluir nombre y apellido del guardia</label><button type="button" className="primary-button" disabled={!site||downloading} onClick={()=>void summary()}>{downloading?'Generando resumen…':'Descargar resumen PDF'}</button><p className="form-note">{site?'El PDF incluye todas las rondas del recinto en las fechas elegidas. Sin fechas, incluye los últimos 30 días.':'Selecciona un recinto para descargar su resumen.'}</p></div></div>
 {error&&<p role="alert" className="management-message">{error}</p>}{loading&&<p role="status">Actualizando informes…</p>}{!loading&&!error&&data&&<InformesPanel rondas={data.patrols.map(p=>({...p,routeName:`${p.routeName} · ${p.guardName}`}))} apiUrl={apiUrl}/>}
 {!loading && !error && data && (offset > 0 || data.hasMore) && (
   <nav className="row-actions informes-paginas" aria-label="Páginas de informes">
     <button className="secondary-button" type="button" disabled={offset===0} onClick={()=>setOffset(Math.max(0,offset-50))}>Más recientes</button>
     <span>Página {Math.floor(offset/50)+1}</span>
     <button className="secondary-button" type="button" disabled={!data.hasMore} onClick={()=>setOffset(data.nextOffset)}>Más antiguas</button>
   </nav>
 )}
 </section>;
}
