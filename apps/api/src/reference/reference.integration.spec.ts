import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, type QueryRunner } from 'typeorm';
import { DEFAULT_PATROL_RULES } from '@sentrycore/shared';
import { TenantContextService } from '../database/tenant-context/tenant-context.service';
import { SupervisorService } from '../supervisor/supervisor.service';
import { RulesService } from '../rules/rules.service';
import { GpsPolicyService } from '../geo/gps-policy.service';
import type { AuthenticatedUser } from '../auth/auth.guard';
import { AuditService } from '../audit/audit.service';
import { CompanyContext } from '../auth/company-context';
import type Redis from 'ioredis';
import { AdminService } from '../admin/admin.service';
import { ChecklistsService } from '../checklists/checklists.service';
import type { EventsStreamService } from '../events-stream/events-stream.service';
import type { MailQueueService } from '../mail/mail-queue.service';
import type { AuthService } from '../auth/auth.service';
import type { MailService } from '../auth/mail.service';
import type { GuardQuotaService } from '../operations/guard-quota.service';
import { ReferenceService } from './reference.service';
import type { ReferencePointDto, ReferenceSetupDto } from './reference.dto';
const describeDb=process.env.DATABASE_TEST_URL?describe:describe.skip;
describeDb('ronda patrón y relevo con PostgreSQL/RLS reales',()=>{
  let db:DataSource,q:QueryRunner,ctx:TenantContextService,service:ReferenceService;
  let admin: AdminService;
  let tenant:string,otherTenant:string,site:string,route:string,user:AuthenticatedUser,guard:string,walk:string;
  let points:string[],uids:string[];
  const policy=jest.fn(),rules={effective:jest.fn(async()=>DEFAULT_PATROL_RULES)} as unknown as RulesService;
  beforeAll(() => {
    // Entorno de Jest aislado por archivo. No depende de una clave de la plataforma.
    process.env.LOGIN_CODE_PEPPER ??= randomUUID();
  });
  beforeAll(async()=>{db=await new DataSource({type:'postgres',url:process.env.DATABASE_TEST_URL,entities:[]}).initialize()});
  afterAll(async()=>{await db.destroy()});
  beforeEach(async()=>{
    q=db.createQueryRunner();await q.connect();await q.startTransaction();
    tenant=randomUUID();otherTenant=randomUUID();site=randomUUID();route=randomUUID();guard=randomUUID();
    user={sub:randomUUID(),tenant_id:tenant,role:'SUPERVISOR',sid:randomUUID()};points=[randomUUID(),randomUUID()];uids=points.map(()=>randomUUID().replaceAll('-','').toUpperCase());
    for(const id of [tenant,otherTenant])await q.query("INSERT INTO tenants(id,slug,legal_name,display_name) VALUES($1::uuid,$1::text,'Prueba','Prueba')",[id]);
    await q.query("SELECT set_config('app.tenant_id',$1,true)",[tenant]);
    for(const [id,role]of [[user.sub,'SUPERVISOR'],[guard,'GUARDIA']]){
      await q.query("INSERT INTO users(id,username,password_hash,given_name,family_name) VALUES($1::uuid,$1::text,'unusable','Prueba','Prueba')",[id]);
      await q.query('INSERT INTO memberships(tenant_id,user_id,role_key) VALUES($1,$2,$3)',[tenant,id,role]);
    }
    await q.query("INSERT INTO sites(id,tenant_id,name,branch_name,address) VALUES($1,$2,'Sitio','Sucursal','Dirección')",[site,tenant]);
    await q.query('INSERT INTO supervisor_sites(tenant_id,supervisor_id,site_id) VALUES($1,$2,$3)',[tenant,user.sub,site]);
    await q.query("INSERT INTO routes(id,tenant_id,site_id,name,estimated_duration_min) VALUES($1,$2,$3,'Ruta',15)",[route,tenant,site]);
    for(let i=0;i<2;i++){
      await q.query("INSERT INTO checkpoints(id,tenant_id,site_id,name) VALUES($1,$2,$3,'Punto')",[points[i],tenant,site]);
      await q.query('INSERT INTO route_checkpoints(tenant_id,route_id,checkpoint_id,position) VALUES($1,$2,$3,$4)',[tenant,route,points[i],i+1]);
      await q.query('INSERT INTO tags(tenant_id,checkpoint_id,uid) VALUES($1,$2,$3)',[tenant,points[i],uids[i]]);
    }
    await q.query('SET LOCAL ROLE sentrycore_app');ctx=new TenantContextService();
    policy.mockResolvedValue({consent:{granted:true}});
    const audit = new AuditService(ctx);
    admin=new AdminService(ctx,{} as AuthService,{} as MailService,audit,{} as GuardQuotaService);
    const checklists = new ChecklistsService(ctx, {} as MailQueueService, rules, {} as EventsStreamService);
    service=new ReferenceService(ctx,new SupervisorService(ctx,rules,audit),{policy} as unknown as GpsPolicyService,rules,admin,checklists);
    walk=await ctx.run(q,tenant,async()=> (await service.start(route,user)).id);
  });
  afterEach(async()=>{await q.rollbackTransaction();await q.release()});
  const sample=():ReferencePointDto=>({clientPointId:randomUUID(),recordedAt:new Date().toISOString(),latitude:-33.4,longitude:-70.6,accuracyM:3,
    stationary:true,accelSamples:200,gyroSamples:200,satellitesUsed:12,speedMps:0,accelRmsG:0.01,gyroRmsRadS:0.01});
  it('el supervisor solo puede eliminar altas propias aún asignadas y sin historial', async () => ctx.run(q, tenant, async () => {
    const supervisor = new SupervisorService(ctx, rules, new AuditService(ctx));
    const context = { actorId: user.sub, supervisorId: user.sub };
    const own = await admin.createSite({ name: 'Provisoria', branchName: 'Sucursal', address: 'Prueba' }, user.sub);
    expect(await supervisor.listAssignedSites(user.sub)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: site, createdByMe: false }),
      expect.objectContaining({ id: own.id, createdByMe: true }),
    ]));
    await expect(admin.deleteSite(site, context)).rejects.toThrow('Recinto no encontrado');
    await q.query('DELETE FROM supervisor_sites WHERE site_id=$1', [own.id]);
    await expect(admin.deleteSite(own.id, context)).rejects.toThrow('Recinto no encontrado');
    await q.query('INSERT INTO supervisor_sites(tenant_id,supervisor_id,site_id) VALUES($1,$2,$3)', [tenant,user.sub,own.id]);
    await q.query("SELECT set_config('app.tenant_id',$1,true)", [otherTenant]);
    await expect(admin.deleteSite(own.id, context)).rejects.toThrow('Recinto no encontrado');
    await q.query("SELECT set_config('app.tenant_id',$1,true)", [tenant]);
    await expect(admin.deleteSite(own.id, context)).resolves.toEqual({ deleted: true, id: own.id });
    expect(await q.query('SELECT id FROM sites WHERE id=$1', [own.id])).toEqual([]);
    expect(await q.query("SELECT action FROM audit_log WHERE entity_id=$1 ORDER BY action", [own.id]))
      .toEqual([{ action: 'recinto.creado' }, { action: 'recinto.eliminado' }]);
  }));
  it('conserva la hora de ingreso aunque el guardia aún no haya iniciado ronda', async () => ctx.run(q, tenant, async () => {
    await q.query('INSERT INTO guard_site_presence(tenant_id,guard_id,site_id,entered_at) VALUES($1,$2,$3,now())', [tenant,guard,site]);
    await expect(admin.deleteSite(site)).rejects.toThrow('1 ingreso de guardia');
    expect(await q.query('SELECT id FROM sites WHERE id=$1', [site])).toEqual([{ id: site }]);
  }));
  it('prepara una ronda en la instalación seleccionada sin duplicarla', async () => ctx.run(q, tenant, async () => {
    const input = {
      siteId: site, setupId: randomUUID(), name: 'Datos de una instalación existente',
      branchName: 'Sucursal', address: 'Dirección',
      routeName: 'Ronda de la instalación', estimatedDurationMin: 15,
      points: [{ name: 'Acceso', uid: '04621122222222' }, { name: 'Patio', uid: '04621122222223' }],
    };
    const setup = await service.setup(input, user);
    expect(setup).toEqual({ siteId: site, routeId: input.setupId });
    expect(await service.setup(input, user)).toEqual(setup);
    expect(await q.query('SELECT id FROM sites')).toEqual([{ id: site }]);
    expect((await service.catalog(user)).sites).toEqual([{ id: site, name: 'Sitio', branch_name: 'Sucursal', address: 'Dirección' }]);
    await expect(service.setup({ ...input, siteId: randomUUID() }, user)).rejects.toThrow('otra instalación');
  }));
  it('crea recinto y ruta con permisos reales y guarda las primeras coordenadas del punto',async()=>ctx.run(q,tenant,async()=>{
    const firstUid='0445ABABABCDEF', secondUid='0445ABABABCDF0';
    const input={
      setupId:randomUUID(),name:'Recinto de prueba',branchName:'Santiago',address:'Avenida Prueba 100',
      routeName:'Ronda nueva',estimatedDurationMin:15,
      points:[{name:'Entrada',uid:firstUid,requiresPhoto:true,fix:{latitude:-33.39,longitude:-70.59,accuracyM:14}},
        {name:'Patio',uid:secondUid}],
    };
    const setup=await service.setup(input,user);
    expect(await service.setup(input,user)).toEqual(setup);
    expect(await q.query('SELECT site_id FROM supervisor_sites WHERE site_id=$1 AND supervisor_id=$2',[setup.siteId,user.sub]))
      .toEqual([{site_id:setup.siteId}]);
    const [first,second]=await q.query(`SELECT c.id,c.requires_photo,c.latitude,c.longitude FROM checkpoints c JOIN route_checkpoints rc
      ON rc.checkpoint_id=c.id WHERE rc.route_id=$1 ORDER BY rc.position`,[setup.routeId]);
    expect(first).toMatchObject({requires_photo:true,latitude:'-33.390000',longitude:'-70.590000'});
    await q.query('UPDATE checkpoints SET latitude=-33.5,longitude=-70.7 WHERE id=$1',[second.id]);
    await service.finish(walk,user,true);
    const capture=await service.start(setup.routeId,user,true);
    const point=sample();
    await service.samples(capture.id,[point,sample()],user);
    const mark=(uid:string)=>({uid,clientScanId:randomUUID(),scannedAt:point.recordedAt});
    await expect(service.scan(capture.id,mark(secondUid),user)).rejects.toBeInstanceOf(ConflictException);
    for(const checkpoint of input.points) await service.scan(capture.id,mark(checkpoint.uid),user);
    await service.finish(capture.id,user);
    expect(await q.query(`SELECT c.latitude,c.longitude FROM checkpoints c JOIN route_checkpoints rc
      ON rc.checkpoint_id=c.id WHERE rc.route_id=$1 ORDER BY rc.position`,[setup.routeId]))
      .toEqual([{latitude:'-33.400000',longitude:'-70.600000'},{latitude:'-33.500000',longitude:'-70.700000'}]);
  }));
  it('usa la ubicación del NFC cuando el GPS continuo aún no es preciso en ese punto',async()=>ctx.run(q,tenant,async()=>{
    const approximate={...sample(),accuracyM:18};
    await service.samples(walk,[approximate, {...approximate,clientPointId:randomUUID()}],user);
    for(const [index,uid] of uids.entries()) {
      await service.scan(walk,{uid,clientScanId:randomUUID(),scannedAt:approximate.recordedAt,
        fix:{latitude:-33.41-index*0.001,longitude:-70.61,accuracyM:4}},user);
    }
    const result=await service.finish(walk,user);
    expect(result.walk.status).toBe('completed');
    expect(result.checkpoints.map(point=>point.estimate?.accuracyM)).toEqual([4,4]);
    expect(result.checkpoints[0]?.estimate?.latitude).toBeCloseTo(-33.41,6);
    expect(result.checkpoints[1]?.estimate?.latitude).toBeCloseTo(-33.411,6);
    expect(result.points).toHaveLength(2);
    expect(await q.query('SELECT count(gps_fix)::int AS fixes FROM reference_scans WHERE walk_id=$1',[walk])).toEqual([{fixes:2}]);
  }));
  it('guarda las preguntas y sus fotos por punto, y permite reutilizar los NFC al eliminar la configuración', async () => ctx.run(q, tenant, async () => {
    const input: ReferenceSetupDto = {
      setupId: randomUUID(), name: 'Recinto con tareas', branchName: 'Santiago', address: 'Avenida Prueba 101',
      routeName: 'Ruta con evidencia', estimatedDurationMin: 15, points: [
        { name: 'Portón', uid: '0445ABABABCD11', tasks: [{ label: '¿Quedó cerrado?', responseType: 'si_no', requiresPhoto: true }] },
        { name: 'Patio', uid: '0445ABABABCD22', tasks: [{ label: '¿Alguna observación?', responseType: 'texto' }] },
        { name: 'Salida', uid: '0445ABABABCD33', fix: { latitude: -33.39, longitude: -70.59, accuracyM: 8 },
          tasks: [{ label: 'Fotografía la salida', responseType: 'foto' }] },
      ],
    };
    const setup = await service.setup(input, user);
    expect(await service.setup(input, user)).toEqual(setup);
    const items = await q.query(`SELECT c.name, c.latitude, i.response_type, i.requires_photo
      FROM checklist_items i JOIN checkpoints c ON c.id=i.checkpoint_id
      JOIN checklist_templates t ON t.id=i.template_id WHERE t.site_id=$1 ORDER BY i.position`, [setup.siteId]);
    expect(items).toEqual([
      { name: 'Portón', latitude: null, response_type: 'si_no', requires_photo: true },
      { name: 'Patio', latitude: null, response_type: 'texto', requires_photo: false },
      { name: 'Salida', latitude: '-33.390000', response_type: 'foto', requires_photo: true },
    ]);
    const shift = randomUUID();
    await q.query(`INSERT INTO shifts(id,tenant_id,site_id,name,starts_at,ends_at)
      VALUES($1,$2,$3,'Noche','20:00','08:00')`, [shift, tenant, setup.siteId]);
    await q.query(`INSERT INTO shift_patterns(tenant_id,shift_id,route_id,patrols_per_shift,min_gap_minutes)
      VALUES($1,$2,$3,4,10)`, [tenant, shift, setup.routeId]);
    await service.finish(walk, user, true);
    const capture = await service.start(setup.routeId, user, true);
    const observation = sample();
    await service.samples(capture.id, [observation], user);
    await service.scan(capture.id, { uid: '0445ABABABCD11', clientScanId: randomUUID(), scannedAt: observation.recordedAt }, user);
    await service.finish(capture.id, user, true);
    await expect(admin.deleteSite(setup.siteId)).resolves.toEqual({ deleted: true, id: setup.siteId });
    expect(await q.query('SELECT id FROM reference_walks WHERE id=$1', [capture.id])).toEqual([]);
    expect(await q.query('SELECT id FROM checklist_templates WHERE site_id=$1', [setup.siteId])).toEqual([]);
    expect(await q.query('SELECT id FROM tags WHERE uid=ANY($1)', [input.points.map(point => point.uid)])).toEqual([]);
    const recreated = await service.setup({ ...input, setupId: randomUUID() }, user);
    expect(recreated.siteId).not.toBe(setup.siteId);
    await expect(admin.deleteSite(site)).resolves.toEqual({ deleted: true, id: site });
  }));
  it('guarda etiquetas en orden y calcula una coordenada distinta por punto antes de finalizar',async()=>ctx.run(q,tenant,async()=>{
    const now=Date.now();
    const p={...sample(),recordedAt:new Date(now-4000).toISOString()};
    const next={...sample(),recordedAt:new Date(now+4000).toISOString(),latitude:-33.4004,longitude:-70.6003};
    const poor={...next,clientPointId:randomUUID(),accuracyM:DEFAULT_PATROL_RULES.referenceGpsTargetAccuracyM+10};
    await service.samples(walk,[p,poor],user);
    await service.samples(walk,[p,poor],user);
    for(const [i,uid] of uids.entries()){
      const scan={uid,clientScanId:randomUUID(),scannedAt:i===0?p.recordedAt:next.recordedAt};
      await service.scan(walk,scan,user);
      await service.scan(walk,scan,user);
    }
    await expect(service.finish(walk,user)).rejects.toBeInstanceOf(ConflictException);
    await service.samples(walk,[next],user);
    const finished=await service.finish(walk,user);
    expect(finished.walk.status).toBe('completed');
    expect(finished.points).toHaveLength(3);
    expect(await q.query('SELECT checkpoint_id FROM reference_scans WHERE walk_id=$1 ORDER BY scanned_at',[walk]))
      .toEqual(points.map(checkpoint_id=>({checkpoint_id})));
    for(const [i,expected] of [p,next].entries()){
      const checkpoint=finished.checkpoints[i];
      expect(checkpoint).toMatchObject({id:points[i],position:i+1,scans:1,estimate:{accuracyM:3,stationary:true}});
      expect(checkpoint?.estimate?.latitude).toBeCloseTo(expected.latitude,6);
      expect(checkpoint?.estimate?.longitude).toBeCloseTo(expected.longitude,6);
    }
    expect(await q.query('SELECT latitude,longitude FROM checkpoints WHERE id=$1',[points[0]])).toEqual([{latitude:null,longitude:null}]);
    await expect(service.samples(walk,[sample()],user)).rejects.toBeInstanceOf(ConflictException);
    await expect(service.samples(walk,[p],user)).resolves.toEqual({acknowledged:[p.clientPointId]});
  }));
  it('registra la autorización expresa de la captura para una cuenta de demo sin GPS operativo',async()=>ctx.run(q,tenant,async()=>{
    await service.finish(walk,user,true);
    policy.mockResolvedValue({consent:{granted:false}});
    await expect(service.start(route,user)).rejects.toBeInstanceOf(ForbiddenException);
    const active=await service.start(route,user,true);
    expect(active.location_notice_acknowledged_at).toBeInstanceOf(Date);
    const point=sample();
    await expect(service.samples(active.id,[point],user)).resolves.toEqual({acknowledged:[point.clientPointId]});
  }));
  it('rechaza otro supervisor, otro tenant, recinto no asignado y guardia',async()=>ctx.run(q,tenant,async()=>{
    await expect(service.detail(walk,{...user,sub:guard})).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.detail(walk,{...user,role:'GUARDIA'})).rejects.toBeInstanceOf(ForbiddenException);
    await q.query('DELETE FROM supervisor_sites WHERE supervisor_id=$1',[user.sub]);
    await expect(service.detail(walk,user)).rejects.toBeInstanceOf(ForbiddenException);
    await q.query("SELECT set_config('app.tenant_id',$1,true)",[otherTenant]);
    expect(await q.query('SELECT id FROM reference_walks WHERE id=$1',[walk])).toHaveLength(0);
    await expect(service.detail(walk,user)).rejects.toBeInstanceOf(NotFoundException);
  }));
  it('rechaza cierre incompleto, tarjeta ajena y muestras fuera de ventana',async()=>ctx.run(q,tenant,async()=>{
    await expect(service.finish(walk,user)).rejects.toBeInstanceOf(ConflictException);
    await expect(service.samples(walk,[{...sample(),recordedAt:'2000-01-01T00:00:00Z'}],user)).rejects.toBeInstanceOf(ConflictException);
    await expect(service.scan(walk,{uid:'DEADBEEF',clientScanId:randomUUID(),scannedAt:new Date().toISOString()},user)).rejects.toBeInstanceOf(ConflictException);
    expect((await service.finish(walk,user,true)).walk.status).toBe('cancelled');
  }));
  it('el rol real no puede modificar o borrar muestras originales',async()=>ctx.run(q,tenant,async()=>{
    await service.samples(walk,[sample()],user);
    for(const sql of ['DELETE FROM reference_samples','UPDATE reference_samples SET point=point','DELETE FROM reference_walks']){
      await q.query('SAVEPOINT denied');await expect(q.query(sql)).rejects.toMatchObject({code:'42501'});await q.query('ROLLBACK TO SAVEPOINT denied');
    }
  }));
  it('solo permite relevo de guardias activos de la empresa autenticada',async()=>{
    const contexts=new CompanyContext({transaction:async (fn:(manager:typeof q.manager)=>unknown)=>fn(q.manager)} as unknown as DataSource,{} as Redis);
    expect((await contexts.tenantGuards(tenant,guard,true)).map(g=>g.user_id)).toEqual([guard]);
    await expect(contexts.tenantGuards(tenant,user.sub,true)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(contexts.tenantGuards(otherTenant,guard,true)).rejects.toBeInstanceOf(ForbiddenException);
  });
});
