import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { AdminService } from '../admin/admin.service';
import type { AuthenticatedUser } from '../auth/auth.guard';
import { ChecklistsService } from '../checklists/checklists.service';
import type { ChecklistItemDto } from '../checklists/dto/checklist-template.dto';
import { TenantContextService } from '../database/tenant-context/tenant-context.service';
import { GpsPolicyService } from '../geo/gps-policy.service';
import { RulesService } from '../rules/rules.service';
import { SupervisorService } from '../supervisor/supervisor.service';
import type { ReferenceNfcFixDto, ReferencePointDto, ReferenceScanDto, ReferenceSetupDto } from './reference.dto';
interface Point { id: string; name: string; position: number; uids: string[] }
interface ScanRow { checkpoint_id: string; scanned_at: Date; gps_fix: ReferenceNfcFixDto | null }
interface Walk { id: string; site_id: string; route_id: string; operator_id: string; status: string;
  started_at: Date; deadline: Date; ended_at: Date | null; target_accuracy_m: number; checkpoints: Point[]; location_notice_acknowledged_at: Date | null }

/** Versioned observations that can fill the initial positions of newly created points. */
@Injectable()
export class ReferenceService {
  constructor(private readonly ctx: TenantContextService, private readonly supervisors: SupervisorService,
    private readonly gps: GpsPolicyService, private readonly rules: RulesService, private readonly admin: AdminService,
    private readonly checklists: ChecklistsService) {}
  private get db() { return this.ctx.manager; }
  private async scope(site: string, user: AuthenticatedUser) {
    if (user.role === 'SUPERVISOR') await this.supervisors.ensureAssignedSite(site, user.sub);
    else if (user.role !== 'ADMIN') throw new ForbiddenException();
  }
  async catalog(user: AuthenticatedUser) {
    const rows = await this.db.query(`SELECT r.id,r.name,r.site_id,s.name AS site_name FROM routes r
      JOIN sites s ON s.tenant_id=r.tenant_id AND s.id=r.site_id WHERE r.is_active AND s.is_active AND NOT r.is_free_roam AND
      ($1::text='ADMIN' OR EXISTS(SELECT 1 FROM supervisor_sites ss WHERE ss.tenant_id=r.tenant_id AND ss.site_id=r.site_id AND ss.supervisor_id=$2)) ORDER BY s.name,r.name`, [user.role,user.sub]);
    const active = await this.db.query(`SELECT * FROM reference_walks WHERE operator_id=$1 AND status='recording' ORDER BY started_at DESC LIMIT 1`, [user.sub]);
    const sites = await this.db.query<Array<{id: string; name: string; branch_name: string; address: string}>>(
      `SELECT id,name,branch_name,address FROM sites s WHERE s.is_active
        AND ($1::text='ADMIN' OR EXISTS (SELECT 1 FROM supervisor_sites ss
          WHERE ss.tenant_id=s.tenant_id AND ss.site_id=s.id AND ss.supervisor_id=$2))
        ORDER BY s.name`, [user.role,user.sub],
    );
    return { routes: rows, active: active[0] ?? null, sites };
  }
  async setup(input: ReferenceSetupDto, user: AuthenticatedUser) {
    if (user.role !== 'ADMIN' && user.role !== 'SUPERVISOR') throw new ForbiddenException();
    if (input.points.reduce((total, point) => total + (point.tasks?.length ?? 0), 0) > 100) {
      throw new BadRequestException('La ruta admite hasta 100 tareas en total.');
    }
    const supervisorId = user.role === 'SUPERVISOR' ? user.sub : null;
    await this.db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [input.setupId]);
    const [existing] = await this.db.query<Array<{ site_id: string }>>('SELECT site_id FROM routes WHERE id=$1', [input.setupId]);
    if (existing) {
      await this.scope(existing.site_id, user);
      if (input.siteId && existing.site_id !== input.siteId) throw new ConflictException('La ruta pertenece a otra instalación.');
      return { routeId: input.setupId, siteId: existing.site_id };
    }

    let site: { id: string };
    if (input.siteId) {
      await this.scope(input.siteId, user);
      const [existingSite] = await this.db.query<Array<{ id: string }>>(
        'SELECT id FROM sites WHERE id=$1 AND is_active FOR UPDATE', [input.siteId],
      );
      if (!existingSite) throw new NotFoundException('Instalación no disponible');
      site = existingSite;
    } else {
      site = await this.admin.createSite(input, supervisorId ?? undefined);
    }
    const context = { actorId: user.sub, actorLabel: user.role, ...(supervisorId ? { supervisorId } : {}) };
    const checkpoints = [];
    const items: ChecklistItemDto[] = [];
    for (const [index, point] of input.points.entries()) {
      const created = await this.admin.createCheckpoint(site.id,
        { name: point.name.trim(), suggestedOrder: index+1, ...(point.requiresPhoto ? { requiresPhoto:true } : {}),
          ...(point.fix ? { latitude:point.fix.latitude, longitude:point.fix.longitude } : {}) }, context);
      if (point.fix) await this.db.query(`UPDATE checkpoints SET reference_initial_fix=
        jsonb_build_object('latitude',latitude,'longitude',longitude,'accuracy',$2::numeric) WHERE id=$1`,
      [created.id,point.fix.accuracyM]);
      await this.admin.registerTag(created.id, { uid: point.uid, tech: 'nfc' }, context);
      checkpoints.push({ checkpointId: created.id });
      for (const task of point.tasks ?? []) {
        items.push({ label: task.label, responseType: task.responseType, checkpointId: created.id,
          requiresPhoto: task.responseType === 'foto' || task.requiresPhoto === true });
      }
    }
    const route = await this.supervisors.createRoute(site.id, supervisorId, {
      name: input.routeName.trim(), estimatedDurationMin: input.estimatedDurationMin,
      orderMode: 'fijo', checkpoints,
    }, input.setupId);
    await this.db.query('UPDATE routes SET reference_setup_points=$2 WHERE id=$1',
      [route.id, checkpoints.map(checkpoint => checkpoint.checkpointId)]);
    if (items.length) await this.checklists.createTemplate({ siteId: site.id, name: input.routeName, items });
    return { routeId: route.id, siteId: site.id };
  }

  async start(routeId: string, user: AuthenticatedUser, noticeAccepted = false) {
    const routes = await this.db.query(`SELECT id,site_id FROM routes WHERE id=$1 AND is_active`, [routeId]);
    if (!routes[0]) throw new NotFoundException('Ruta no disponible');
    await this.scope(routes[0].site_id, user);
    const policy = await this.gps.policy(user.sub, routes[0].site_id);
    if (!noticeAccepted && !policy.consent.granted) throw new ForbiddenException('Acepta el aviso de geolocalización antes de capturar.');
    const points = await this.db.query<Point[]>(`SELECT c.id,c.name,rc.position,
      coalesce(array_agg(t.uid) FILTER(WHERE t.uid IS NOT NULL),'{}') AS uids
      FROM route_checkpoints rc JOIN checkpoints c ON c.tenant_id=rc.tenant_id AND c.id=rc.checkpoint_id
      LEFT JOIN tags t ON t.tenant_id=c.tenant_id AND t.checkpoint_id=c.id AND t.tech='nfc' AND t.is_active
      WHERE rc.route_id=$1 AND c.is_active GROUP BY c.id,rc.position ORDER BY rc.position`, [routeId]);
    if (points.length < 2 || points.some(p => !p.uids.length)) throw new ConflictException('Instala las etiquetas NFC en todos los puntos de la ruta antes de comenzar.');
    await this.db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [user.sub]);
    const rules = await this.rules.effective({ siteId: routes[0].site_id });
    await this.db.query(`UPDATE reference_walks SET status='cancelled',ended_at=deadline WHERE operator_id=$1 AND status='recording' AND deadline<now()`, [user.sub]);
    const existing = await this.db.query(`SELECT id FROM reference_walks WHERE operator_id=$1 AND status='recording'`,[user.sub]);
    if (existing.length) throw new ConflictException('Ya tienes una ronda patrón activa. Retómala o cancélala.');
    const rows = await this.db.query(`INSERT INTO reference_walks(tenant_id,site_id,route_id,operator_id,checkpoints,target_accuracy_m,deadline,location_notice_acknowledged_at)
      VALUES(app_tenant_id(),$1,$2,$3,$4::jsonb,$5,now()+make_interval(mins=>$6),CASE WHEN $7 THEN now() END) RETURNING *`,
      [routes[0].site_id, routeId,user.sub,JSON.stringify(points), rules.referenceGpsTargetAccuracyM,rules.referenceCaptureMaxMinutes,noticeAccepted]);
    return rows[0];
  }
  private async own(id: string, user: AuthenticatedUser): Promise<Walk> {
    const rows = await this.db.query<Walk[]>('SELECT * FROM reference_walks WHERE id=$1 FOR UPDATE',[id]);
    const walk = rows[0];
    if (!walk || walk.operator_id !== user.sub) throw new NotFoundException('Captura no disponible');
    await this.scope(walk.site_id,user); return walk;
  }
  private time(w: Walk, at: string) {
    const ms = Date.parse(at);
    if (ms < new Date(w.started_at).getTime()-5000 || ms > new Date(w.deadline).getTime() || ms > Date.now()+5000)
      throw new ConflictException('La muestra está fuera de la ventana de captura.');
  }
  async samples(id: string, points: ReferencePointDto[], user: AuthenticatedUser) {
    const w = await this.own(id,user);
    if (!w.location_notice_acknowledged_at && !(await this.gps.policy(user.sub,w.site_id)).consent.granted) throw new ForbiddenException('Se retiró el consentimiento GPS. La captura debe detenerse.');
    for (const p of points) {
      const existing = await this.db.query('SELECT client_point_id FROM reference_samples WHERE walk_id=$1 AND client_point_id=$2',[id,p.clientPointId]);
      if (existing.length) continue;
      if (w.status !== 'recording') throw new ConflictException('La captura ya terminó');
      this.time(w,p.recordedAt);
      await this.db.query(`INSERT INTO reference_samples(tenant_id,walk_id,client_point_id,recorded_at,point)
        VALUES(app_tenant_id(),$1,$2,$3,$4::jsonb) ON CONFLICT DO NOTHING`,[id,p.clientPointId,p.recordedAt,JSON.stringify(p)]);
    }
    return { acknowledged: points.map(p=>p.clientPointId) };
  }
  async scan(id: string, input: ReferenceScanDto, user: AuthenticatedUser) {
    const w = await this.own(id,user);
    const existing = await this.db.query('SELECT * FROM reference_scans WHERE walk_id=$1 AND client_scan_id=$2',[id,input.clientScanId]);
    if (existing[0]) return existing[0];
    if (w.status !== 'recording') throw new ConflictException('La captura ya terminó');
    this.time(w,input.scannedAt);
    const point = w.checkpoints.find(p=>p.uids.includes(input.uid));
    if (!point) throw new ConflictException('La etiqueta no pertenece a esta ronda patrón.');
    const marked = new Set((await this.db.query<Array<{ checkpoint_id: string }>>(
      'SELECT DISTINCT checkpoint_id FROM reference_scans WHERE walk_id=$1', [id],
    )).map(row => row.checkpoint_id));
    const nextPoint = w.checkpoints.find(checkpoint => !marked.has(checkpoint.id));
    if (!marked.has(point.id) && nextPoint?.id !== point.id) {
      throw new ConflictException({ code: 'REFERENCE_SCAN_ORDER', message: `Primero escanea ${nextPoint?.name ?? 'el siguiente punto'}.` });
    }
    const rows = await this.db.query(`INSERT INTO reference_scans(tenant_id,walk_id,client_scan_id,checkpoint_id,scanned_at,gps_fix)
      VALUES(app_tenant_id(),$1,$2,$3,$4,$5::jsonb) RETURNING *`,[id,input.clientScanId,point.id,input.scannedAt,input.fix ?? null]);
    return rows[0];
  }
  async detail(id: string, user: AuthenticatedUser) {
    const walk=await this.own(id,user);
    const samples=await this.db.query<Array<{point: ReferencePointDto}>>('SELECT point FROM reference_samples WHERE walk_id=$1 ORDER BY recorded_at',[id]);
    const scans=await this.db.query<ScanRow[]>('SELECT checkpoint_id,scanned_at,gps_fix FROM reference_scans WHERE walk_id=$1 ORDER BY scanned_at',[id]);
    const checkpoints=walk.checkpoints.map(cp=>{
      const observations=scans.filter(s=>s.checkpoint_id===cp.id);
      const candidates=samples.map(s=>s.point).filter(p=>observations.some(s=>Math.abs(Date.parse(p.recordedAt)-new Date(s.scanned_at).getTime())<=6000));
      const stable=candidates.filter(p=>p.stationary && p.accelSamples>=20 && p.gyroSamples>=20 && p.accuracyM<=walk.target_accuracy_m);
      const nfc=observations.flatMap(scan=>scan.gps_fix ? [scan.gps_fix] : []);
      const group=(stable.length?stable:[...candidates,...nfc]).sort((a,b)=>a.accuracyM-b.accuracyM).slice(0,5);
      const best=group[0];
      const good=best ? group.filter(p=>{
        const lat=(p.latitude-best.latitude)*Math.PI/180,lng=(p.longitude-best.longitude)*Math.PI/180;
        const a=Math.sin(lat/2)**2+Math.cos(p.latitude*Math.PI/180)*Math.cos(best.latitude*Math.PI/180)*Math.sin(lng/2)**2;
        const distance=12742000*Math.asin(Math.min(1,Math.sqrt(a)));
        const accuracyLimit=best.accuracyM<=walk.target_accuracy_m ? walk.target_accuracy_m : best.accuracyM*1.5;
        return p.accuracyM<=accuracyLimit && distance<=Math.max(best.accuracyM+p.accuracyM,walk.target_accuracy_m*2);
      }) : [];
      const weight=good.reduce((a,p)=>a+1/(p.accuracyM*p.accuracyM),0);
      return { id:cp.id,name:cp.name,position:cp.position,scans:observations.length,
        estimate: best ? { latitude:good.reduce((a,p)=>a+p.latitude/(p.accuracyM*p.accuracyM),0)/weight,
          longitude:good.reduce((a,p)=>a+p.longitude/(p.accuracyM*p.accuracyM),0)/weight,
          accuracyM:Math.max(...good.map(p=>p.accuracyM)),samples:good.length,stationary:stable.length>0 } : null };
    });
    const step = Math.max(1, Math.ceil(samples.length/1500));
    return { walk,checkpoints,points:samples.filter((_,i)=>i%step===0 || i===samples.length-1).map(s=>s.point) };
  }
  async finish(id: string, user: AuthenticatedUser, cancel=false) {
    const data=await this.detail(id,user);
    if (data.walk.status!=='recording') return data;
    if (!cancel && (data.points.length<2 || data.checkpoints.some(p=>!p.estimate || p.estimate.accuracyM>data.walk.target_accuracy_m)))
      throw new ConflictException('Falta escanear puntos con la precisión objetivo. Revisa los puntos marcados y vuelve a escanearlos.');
    if (!cancel) await this.db.query(`
      UPDATE checkpoints c SET latitude=p.latitude, longitude=p.longitude, reference_initial_fix=NULL
      FROM routes r, jsonb_to_recordset($2::jsonb) AS p(id uuid, latitude double precision, longitude double precision, "accuracyM" double precision)
      WHERE r.id=$1 AND c.tenant_id=r.tenant_id AND c.site_id=r.site_id
        AND c.id=p.id AND c.id=ANY(r.reference_setup_points) AND c.is_active
        AND ((c.latitude IS NULL AND c.longitude IS NULL)
          OR (c.latitude=(c.reference_initial_fix->>'latitude')::numeric
            AND c.longitude=(c.reference_initial_fix->>'longitude')::numeric
            AND p."accuracyM"<(c.reference_initial_fix->>'accuracy')::numeric))`,
    [data.walk.route_id, JSON.stringify(data.checkpoints.map(point => ({ id:point.id, ...point.estimate })))]);
    await this.db.query(`UPDATE reference_walks SET status=$2,ended_at=least(now(),deadline) WHERE id=$1`,[id,cancel?'cancelled':'completed']);
    return this.detail(id,user);
  }
}
