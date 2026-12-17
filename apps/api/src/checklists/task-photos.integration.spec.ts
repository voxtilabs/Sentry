import { DataSource, type QueryRunner } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { DEFAULT_PATROL_RULES } from '@sentrycore/shared';
import { ChecklistsService } from './checklists.service';
import { TenantContextService } from '../database/tenant-context/tenant-context.service';
import type { RulesService } from '../rules/rules.service';
import type { MailQueueService } from '../mail/mail-queue.service';
import type { EventsStreamService } from '../events-stream/events-stream.service';
import { PatrolReportService, SQL_TAREAS_DEL_TURNO } from '../reports/patrol-report.service';
import { ConfigService } from '@nestjs/config';
import { BrandingService } from '../branding/branding.service';
import { OperationsService } from '../operations/operations.service';
import type { FeatureFlagsService } from '../rules/feature-flags.service';
import type { MapaRecorridoService } from '../reports/mapa-recorrido.service';

const url = process.env.DATABASE_APP_TEST_URL;
const conBase = url ? describe : describe.skip;
const tenant = 'a0000000-0000-4000-8000-000000000001';
const otroTenant = 'b0000000-0000-4000-8000-000000000001';
const patrol = 'a0000000-0000-4000-8000-000000000007';
const guard = 'a0000000-0000-4000-8000-000000000002';
const punto = 'a0000000-0000-4000-8000-000000000004';
const puntoAjeno = 'a0000000-0000-4000-8000-000000000005';
const site = 'a0000000-0000-4000-8000-000000000003';

conBase('fotos múltiples y versiones contra PostgreSQL con RLS', () => {
  let db: DataSource;
  beforeAll(async () => { db = await new DataSource({ type: 'postgres', url, entities: [] }).initialize(); });
  afterAll(async () => { await db?.destroy(); });
  async function transaccion(fn: (service: ChecklistsService, runner: QueryRunner, ctx: TenantContextService) => Promise<void>) {
    const runner = db.createQueryRunner();
    await runner.connect(); await runner.startTransaction();
    try {
      await runner.query(`SELECT set_config('app.tenant_id',$1,true), set_config('app.user_id',$2,true)`, [tenant, guard]);
      const ctx = new TenantContextService();
      const service = new ChecklistsService(ctx, {} as MailQueueService,
        { effective: async () => ({ ...DEFAULT_PATROL_RULES, checklistFailureNotify: false }) } as RulesService,
        { publish: () => undefined } as unknown as EventsStreamService);
      await ctx.run(runner, () => fn(service, runner, ctx));
    } finally { await runner.rollbackTransaction(); await runner.release(); }
  }
  async function foto(runner: QueryRunner, checkpointId = punto) {
    const scanId = randomUUID(), id = randomUUID();
    await runner.query(`INSERT INTO scans(id,tenant_id,patrol_id,checkpoint_id,method,client_scan_id)
      VALUES($1,app_tenant_id(),$2,$3,'nfc',$4)`, [scanId, patrol, checkpointId, randomUUID()]);
    await runner.query(`INSERT INTO scan_photos(id,tenant_id,scan_id,patrol_id,checkpoint_id,storage_path,mime_type,size_bytes,sha256)
      VALUES($1,app_tenant_id(),$2,$3,$4,'prueba/no-archivo.jpg','image/jpeg',200,$5)`,
    [id, scanId, patrol, checkpointId, (id + scanId).replaceAll('-', '')]);
    return id;
  }
  async function plantilla(service: ChecklistsService, runner: QueryRunner, responseType: 'si_no' | 'ok_falla' = 'si_no') {
    await runner.query(`UPDATE checklist_templates SET is_active=false`);
    const creada = await service.createTemplate({ name: 'Prueba de fotos', siteId: site, items: [{
      label: '¿Puerta cerrada?', responseType, checkpointId: punto,
      requiresPhoto: true, photoMinCount: 2, photoMaxCount: 3,
    }] });
    const vista = await service.templateForPatrol(patrol, guard);
    if (!vista.hasChecklist) throw new Error('Falta plantilla');
    return { id: creada.id, itemId: vista.template.items[0]!.id };
  }
  it('guarda tres fotos, las muestra en el informe y bloquea lectura cruzada y UPDATE', async () => transaccion(async (service, runner) => {
    const t = await plantilla(service, runner);
    const ids = [await foto(runner), await foto(runner), await foto(runner)];
    const resultado = await service.saveResponses(patrol, guard, { responses: [{ itemId: t.itemId, value: 'si', photoIds: ids }] });
    expect(resultado.results[0]?.status).toBe('aplicado');
    const rows = await runner.query(SQL_TAREAS_DEL_TURNO, [patrol]);
    expect(rows[0].photo_ids).toEqual(ids);
    await runner.query(`SELECT set_config('app.tenant_id',$1,true)`, [otroTenant]);
    expect(await runner.query(`SELECT * FROM checklist_response_photos`)).toEqual([]);
    await runner.query(`SELECT set_config('app.tenant_id',$1,true)`, [tenant]);
    expect((await runner.query(`SELECT * FROM checklist_response_photos`)).length).toBe(3);
    await runner.query('SAVEPOINT privilegios');
    await expect(runner.query(`UPDATE checklist_response_photos SET position=1`)).rejects.toMatchObject({ code: '42501' });
    await runner.query('ROLLBACK TO SAVEPOINT privilegios');
  }));
  it.each([
    ['si_no', 'no', 'cumplida'],
    ['ok_falla', 'falla', 'falla'],
  ] as const)('espera el último envío tras el cierre NFC y cuenta las respuestas %s', async (tipo, valor, estado) => transaccion(async (service, runner, ctx) => {
    const t = await plantilla(service, runner, tipo);
    const rules = { effective: async () => ({ ...DEFAULT_PATROL_RULES, reportEvidenceGraceSeconds: 180 }) } as RulesService;
    const operations = new OperationsService(ctx, rules);
    const pdf = new PatrolReportService(ctx, rules, new BrandingService(ctx),
      {} as FeatureFlagsService, {} as MapaRecorridoService, new ConfigService({ EVIDENCE_PATH: '/tmp' }));
    const reciente = async () => {
      const lista = await operations.recent({ siteId: site, limit: 50, offset: 0 }, {
        role: 'ADMIN', sub: 'a0000000-0000-4000-8000-000000000009',
      });
      return lista.patrols.find(r => r.id === patrol);
    };
    const informe = () => pdf.buildModel(patrol, { incluirAnexo: false });
    const ids = [await foto(runner), await foto(runner)];
    await runner.query(`UPDATE patrols SET status='completada', closed_at=now(), guard_flow_completed=false WHERE id=$1`, [patrol]);
    expect(await reciente()).toMatchObject({ reportPending: true });
    expect(await informe()).toMatchObject({ evidenciaEnCurso: true, filename: expect.stringMatching(/-preliminar\.pdf$/) });
    await runner.query('UPDATE patrols SET guard_flow_completed=true WHERE id=$1', [patrol]);
    expect(await reciente()).toMatchObject({ reportPending: true });
    expect((await informe()).evidenciaEnCurso).toBe(true);
    // El plazo acota la espera cuando se dejan tareas sin completar.
    await runner.query("UPDATE patrols SET closed_at=now()-interval '185 seconds' WHERE id=$1", [patrol]);
    expect(await reciente()).toMatchObject({ reportPending: false });
    expect((await informe()).evidenciaEnCurso).toBeFalsy();
    await runner.query('UPDATE patrols SET closed_at=now() WHERE id=$1', [patrol]);
    const resultado = await service.saveResponses(patrol, guard, { responses: [{ itemId: t.itemId, value: valor, photoIds: ids }] });
    expect(resultado.results[0]?.status).toBe('aplicado');
    expect(await reciente()).toMatchObject({ reportPending: false });
    const final = await informe();
    expect(final.evidenciaEnCurso).toBeFalsy();
    expect(final.filename).not.toContain('preliminar');
    expect(final.tareas).toMatchObject([{ estado }]);
  }));
  it('la foto de otro punto no satisface el mínimo aunque pertenezca a la misma ronda', async () => transaccion(async (service, runner) => {
    const t = await plantilla(service, runner);
    const ids = [await foto(runner), await foto(runner, puntoAjeno)];
    const r = await service.saveResponses(patrol, guard, { responses: [{ itemId: t.itemId, value: 'si', photoIds: ids }] });
    expect(r.results[0]?.status).toBe('rechazado');
    expect(await runner.query(`SELECT * FROM checklist_responses WHERE item_id=$1`, [t.itemId])).toEqual([]);
  }));
  it('conserva la hora de respuesta del lote y rechaza horas del teléfono incompatibles con la ronda', async () => transaccion(async (service, runner) => {
    await runner.query(`UPDATE checklist_templates SET is_active=false`);
    await runner.query(`UPDATE patrols SET started_at=now()-interval '20 minutes' WHERE id=$1`, [patrol]);
    await service.createTemplate({ name: 'Hora de respuesta', siteId: site, items: [
      { label: 'Primera respuesta', responseType: 'si_no' },
      { label: 'Segunda respuesta', responseType: 'si_no' },
      { label: 'Versión anterior', responseType: 'si_no' },
    ] });
    const vista = await service.templateForPatrol(patrol, guard);
    if (!vista.hasChecklist) throw new Error('Falta plantilla');
    const [a,b,c] = vista.template.items;
    const [reloj]: Array<{ registrada: Date; futura: Date }> = await runner.query(
      `SELECT now()-interval '5 minutes' AS registrada,now()+interval '3 hours' AS futura`);
    if (!reloj) throw new Error('Falta el reloj del servidor');
    const { registrada, futura } = reloj;
    const guardadas = await service.saveResponses(patrol, guard, { responses: [
      { itemId: a!.id, value: 'si', respondedAtDevice: registrada.toISOString() },
      { itemId: b!.id, value: 'si', respondedAtDevice: futura.toISOString() },
      { itemId: c!.id, value: 'si' },
    ] });
    expect(guardadas.results.map(r => r.status)).toEqual(['aplicado','aplicado','aplicado']);
    const rows = await runner.query(SQL_TAREAS_DEL_TURNO, [patrol]);
    expect(rows.map((r: { responded_at_device: Date | null }) => r.responded_at_device)).toEqual([registrada,null,null]);
    expect(rows[0].responded_at.getTime()-registrada.getTime()).toBe(5*60_000);
  }));
  it('dos tareas del mismo punto necesitan tres fotos cada una, seis en total, y conservan el reenvío offline', async () => transaccion(async (service, runner) => {
    await runner.query('UPDATE checklist_templates SET is_active=false');
    await service.createTemplate({ name: 'Tres fotos por tarea', siteId: site, items: [
      { label: 'Fotografía del portón', responseType: 'foto', checkpointId: punto, requiresPhoto: true, photoMinCount: 3, photoMaxCount: 3 },
      { label: '¿Ventanas cerradas?', responseType: 'si_no', checkpointId: punto, requiresPhoto: true, photoMinCount: 3, photoMaxCount: 3 },
    ] });
    const template = await service.templateForPatrol(patrol, guard);
    if (!template.hasChecklist) throw new Error('Falta plantilla');
    const [first, second] = template.template.items;
    const photosA = [await foto(runner), await foto(runner), await foto(runner)];
    const photosB = [await foto(runner), await foto(runner), await foto(runner)];
    const applied = await service.saveResponses(patrol, guard, { responses: [{ itemId: first!.id, value: 'foto', photoIds: photosA }] });
    expect(applied.results[0]?.status).toBe('aplicado');
    const incomplete = await service.saveResponses(patrol, guard, { responses: [{ itemId: second!.id, value: 'si', photoIds: photosB.slice(0,2) }] });
    expect(incomplete.results[0]?.status).toBe('rechazado');
    const completed = await service.saveResponses(patrol, guard, { responses: [{ itemId: second!.id, value: 'si', photoIds: photosB }] });
    expect(completed.results[0]?.status).toBe('aplicado');
    const report = await runner.query(SQL_TAREAS_DEL_TURNO, [patrol]);
    expect(report.map((r: { photo_ids: string[] }) => r.photo_ids.length)).toEqual([3,3]);
    expect(new Set(report.flatMap((r: { photo_ids: string[] }) => r.photo_ids)).size).toBe(6);
    const replay = await service.saveResponses(patrol, guard, { responses: [
      { itemId: first!.id, value: 'foto', photoIds: photosA }, { itemId: second!.id, value: 'si', photoIds: photosB },
    ] });
    expect(replay.results.map(r => r.status)).toEqual(['duplicado','duplicado']);
  }));
  it('recupera escaneos para la cola de su guardia y no permite obtenerlos con otra sesión', async () => transaccion(async (service, runner) => {
    await plantilla(service, runner);
    await foto(runner);
    const expected = await runner.query(`SELECT client_scan_id AS "clientScanId", id AS "scanId", checkpoint_id AS "checkpointId" FROM scans WHERE patrol_id=$1 ORDER BY scanned_at_server`, [patrol]);
    const recuperada = await service.templateForPatrol(patrol, guard, true);
    expect(recuperada.hasChecklist && recuperada.syncScans).toEqual(expected);
    await expect(service.templateForPatrol(patrol, 'b0000000-0000-4000-8000-000000000002', true))
      .rejects.toMatchObject({ status: 404 });
  }));
  it('publicar cambios conserva la plantilla congelada y acepta la cola de la ronda anterior', async () => transaccion(async (service, runner) => {
    const t = await plantilla(service, runner);
    const nueva = await service.updateTemplate(t.id, { replaceAnswered: true, name: 'Configuración nueva', items: [{
      label: 'Solo evidencia', responseType: 'foto', checkpointId: punto, photoMinCount: 1, photoMaxCount: 3,
    }] });
    expect(nueva.id).not.toBe(t.id);
    const original = await service.templateForPatrol(patrol, guard);
    expect(original.hasChecklist && original.template.id).toBe(t.id);
    const r = await service.saveResponses(patrol, guard, { responses: [{ itemId: t.itemId, value: 'no',
      photoIds: [await foto(runner), await foto(runner)] }] });
    expect(r.results[0]?.status).toBe('aplicado');
    expect((await runner.query(SQL_TAREAS_DEL_TURNO, [patrol]))[0].label).toBe('¿Puerta cerrada?');
  }));
});
