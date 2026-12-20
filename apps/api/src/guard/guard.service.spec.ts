import { ForbiddenException } from '@nestjs/common';
import { patrolRulesSchema } from '@sentrycore/shared';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { GpsPolicyService } from '../geo/gps-policy.service';
import type { EnvioInformeService } from '../reports/envio-informe.service';
import type { DeviceSignatureService } from './device-signature.service';
import { CreateScanDto } from './dto/create-scan.dto';
import { GuardService } from './guard.service';
import type { TenantContextService } from '../database/tenant-context/tenant-context.service';
import type { EscalationService } from '../escalation/escalation.service';
import type { EvidenceService } from '../evidence/evidence.service';
import type { MailQueueService } from '../mail/mail-queue.service';
import type { RulesService } from '../rules/rules.service';

const sinCorreo = () =>
  ({ enqueue: jest.fn().mockResolvedValue({ jobId: 'mail-job' }) }) as
    unknown as MailQueueService;

/** Motor de reglas sin overrides: responde los defaults del producto (#16). */
const sinReglas = () =>
  ({ effective: jest.fn().mockResolvedValue(patrolRulesSchema.parse({})) }) as
    unknown as RulesService;

/**
 * La puerta de GPS (#77) se prueba entera en gps-policy.service.spec.ts. Aca
 * solo tiene que dejar pasar: si estos tests dependieran de su veredicto,
 * probarian dos cosas a la vez y fallarian por el motivo equivocado.
 */
/**
 * El envio del informe se prueba entero en el carril de #86. Aca solo tiene que
 * dejarse llamar: si estos tests dependieran de que encole, probarian dos cosas
 * a la vez y fallarian por el motivo equivocado.
 */
const sinEnvioInforme = () =>
  ({ alCerrarRonda: jest.fn().mockResolvedValue({ jobId: 'job' }) }) as unknown as EnvioInformeService;

const sinPuertaGps = () =>
  ({ assertPatrolStartAllowed: jest.fn().mockResolvedValue(undefined) }) as unknown as GpsPolicyService;

const sinEscalamiento = (notificados = 0) =>
  ({ notify: jest.fn().mockResolvedValue(notificados) }) as unknown as EscalationService;

describe('GuardService', () => {
  it('consulta el GPS del guardia en el recinto de la sesión sin exponer ubicaciones', async () => {
    const manager = { query: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([{
      site_id: 'recinto', checkpoint_id: 'punto', antes: { lat: 1, lng: 2 }, despues: null,
    }]) };
    const contexto = { manager, guardSiteId: 'recinto' } as unknown as TenantContextService;
    const reglas = sinReglas();
    const service = new GuardService(contexto, sinCorreo(), reglas, sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());
    await expect(service.scanGpsContext('r', 's', 'g', 'otro')).resolves.toEqual({ scanId: 's', isolatedJump: false });
    expect(manager.query).toHaveBeenCalledWith(expect.any(String), ['r', 's', 'g', 'recinto']);
    expect(reglas.effective).not.toHaveBeenCalled();
    await expect(service.scanGpsContext('r', 's', 'g')).resolves.toEqual({
      scanId: 's', isolatedJump: false, waitingForTrack: true,
    });
    expect(reglas.effective).toHaveBeenCalledWith({ siteId: 'recinto', checkpointId: 'punto' });
  });

  it('indica claramente cuando el guardia no tiene turno', async () => {
    const manager = { query: jest.fn().mockResolvedValue([]) };
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await expect(service.getHome('guard-id')).resolves.toMatchObject({
      hasAssignment: false,
      message: 'No tienes un turno asignado en este momento.',
    });
  });

  it('devuelve la ronda asignada sin datos de otros guardias', async () => {
    const manager = {
      query: jest.fn().mockResolvedValue([
        {
          id: 'patrol-id',
          status: 'pendiente',
          // Ventana VIGENTE, relativa a ahora. Con fechas fijas del pasado esta
          // ronda venceria (patrol-expiry.ts) y el test probaria otra cosa.
          scheduled_start_at: new Date(Date.now() - 60 * 60_000),
          scheduled_end_at: new Date(Date.now() + 7 * 3_600_000),
          started_at: null,
          site_id: 'site-id',
          // Lo calcula el SQL. Este spec fijaba `completedCheckpointCount: 0`
          // cuando el servicio tenia un cero ESCRITO A MANO: el test protegia
          // al placeholder. Ahora exige que el valor de la fila pase entero.
          completed_checkpoint_count: 1,
          site_name: 'Recinto demostración',
          route_name: 'Ronda nocturna demo',
          estimated_duration_min: 30,
          checkpoints: [
            {
              id: 'checkpoint-id', name: 'Acceso', position: 1,
              isClosingPoint: true, tagUids: ['04AABBCC'],
              scannedAt: '2026-08-08T02:10:00.000Z',
            },
          ],
        },
      ]),
    };
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await expect(service.getHome('guard-id')).resolves.toMatchObject({
      hasAssignment: true,
      patrol: {
        id: 'patrol-id',
        completedCheckpointCount: 1,
        checkpoints: [{ name: 'Acceso', scannedAt: '2026-08-08T02:10:00.000Z' }],
      },
    });
    expect(manager.query).toHaveBeenCalledWith(expect.stringContaining('p.guard_id = $1'), [
      'guard-id',
      null,
    ]);
  });

  it.each([undefined, 'recinto-no-asignado'])(
    'con dos recintos y selección %s, espera la elección sin ofrecer rutas mezcladas',
    async (siteId) => {
      const manager = { query: jest.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([
        { id: 'maq', name: 'Maquinaria', branch_name: '' },
        { id: 'edi', name: 'Edificio', branch_name: '' },
      ]).mockResolvedValue([]) };
      const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());
      await expect(service.getHome('guard', siteId)).resolves.toMatchObject({
        selectedSiteId: null, voluntaryRoutes: [], voluntaryRoutesElsewhere: 0,
      });
      expect(manager.query).toHaveBeenCalledTimes(2);
    },
  );

  it('sin rutas en el recinto elegido, dice cuantas hay en los otros', async () => {
    /*
     * Reportado el mismo dia que se filtro por recinto: «eliminó el botón de
     * ronda voluntaria, quedó solo el de ronda libre». Era CIERTO y era
     * correcto —el recinto recien creado no tiene rutas cargadas— pero la
     * seccion desaparecia sin decir nada y se leyo como que el sistema se
     * habia roto. Una ausencia explicada no es la misma ausencia.
     */
    const manager = {
      query: jest
        .fn()
        // La ronda asignada: ninguna.
        .mockResolvedValueOnce([])
        // guard_sites: dos recintos.
        .mockResolvedValueOnce([
          { id: 'site-edificio', name: 'Edificio', branch_name: '' },
          { id: 'site-maquinaria', name: 'Maquinaria', branch_name: '' },
        ])
        // Rutas voluntarias del recinto elegido: ninguna.
        .mockResolvedValueOnce([])
        // Rutas voluntarias de los otros: dos.
        .mockResolvedValueOnce([
          { id: 'r1', name: 'Perimetro', site_id: 'site-maquinaria', site_name: 'Maquinaria', checkpoint_count: 4 },
          { id: 'r2', name: 'Bodegas', site_id: 'site-maquinaria', site_name: 'Maquinaria', checkpoint_count: 3 },
        ]),
    };
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await expect(service.getHome('guard-id', 'site-edificio')).resolves.toMatchObject({
      hasAssignment: false,
      voluntaryRoutes: [],
      voluntaryRoutesElsewhere: 2,
      selectedSiteName: 'Edificio',
    });
  });

  it('con un solo recinto no se pregunta por los otros: no hay otros', async () => {
    // La consulta extra cuesta una ida a la base en la pantalla que el guardia
    // abre en cada turno. Sin segundo recinto no tiene nada que contar.
    const manager = {
      query: jest
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'site-unico', name: 'Unico', branch_name: '' }])
        .mockResolvedValueOnce([]),
    };
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await expect(service.getHome('guard-id')).resolves.toMatchObject({
      selectedSiteId: 'site-unico', voluntaryRoutesElsewhere: 0,
    });
    expect(manager.query).toHaveBeenCalledTimes(3);
  });

  it('EL BUG DE TERRENO: el recinto elegido llega a la consulta y la filtra', async () => {
    /*
     * Bruno, con dos recintos asignados al guardia: «la seleccion de recinto no
     * funciona; aunque le demos con EDIFICIO, toma maquinaria».
     *
     * El parametro llegaba hasta getHome y se devolvia como selectedSiteId,
     * pero la consulta nunca lo usaba: traia la ronda que ganara el ORDER BY.
     * El selector se veia, se movia y no hacia nada.
     */
    const manager = { query: jest.fn().mockResolvedValue([]) };
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await service.getHome('guard-id', 'site-edificio');

    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('p.site_id = $2::uuid'),
      ['guard-id', 'site-edificio'],
    );
  });

  it('vence al mirarla la ronda que quedo abierta de un turno pasado', async () => {
    // El caso real de staging: iniciada hace 48 horas, "tu turno" dos dias
    // despues. Al cargar home, la ronda se vence y el guardia ya no la ve.
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([{
        id: 'patrol-id',
        status: 'en_curso',
        scheduled_start_at: new Date(Date.now() - 49 * 3_600_000),
        scheduled_end_at: new Date(Date.now() - 41 * 3_600_000),
        started_at: new Date(Date.now() - 48 * 3_600_000),
        site_id: 'site-id',
        site_name: 'Recinto demostración',
        route_name: 'Ronda nocturna demo',
        estimated_duration_min: 30,
        checkpoints: [],
      }])
      .mockResolvedValueOnce([]); // UPDATE a vencida
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await expect(service.getHome('guard-id')).resolves.toMatchObject({
      hasAssignment: false,
      message: expect.stringContaining('venció'),
    });
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'vencida'"),
      ['patrol-id'],
    );
  });

  // Un mock devuelve lo que le pidas y no sabe SQL: el GROUP BY se puede romper
  // entero con los 101 tests en verde. Paso `s.timezone` a la respuesta y agrupe
  // por `p.site_id` en vez de `s.id`; site_id es columna de patrols, no la clave
  // de sites, asi que Postgres respondia 42803 y GET /guard/home devolvia 500
  // para TODOS los guardias. Aca se comprueba la unica regla que importa: si se
  // selecciona una columna de una tabla, esa tabla aparece en el GROUP BY POR SU
  // CLAVE PRIMARIA, que es lo que habilita la dependencia funcional.
  it('agrupa por las claves primarias de cada tabla de la que selecciona columnas', async () => {
    const manager = { query: jest.fn().mockResolvedValue([]) };
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await service.getHome('guard-id');
    // Se quitan los comentarios `--` antes de mirar: si no, el propio comentario
    // que explica el bug contendria los nombres y el test pasaria solo.
    const sql = (manager.query.mock.calls[0]?.[0] as string).replace(/--.*$/gm, '');
    const seleccion = sql.slice(0, sql.search(/GROUP BY/i));
    const agrupadas = (/GROUP BY([\s\S]*?)(?:ORDER BY|LIMIT|$)/i.exec(sql)?.[1] ?? '')
      .split(',')
      .map((columna) => columna.trim())
      .filter(Boolean);

    for (const [alias, clave] of [['p', 'p.id'], ['s', 's.id'], ['r', 'r.id']] as const) {
      if (new RegExp(`\\b${alias}\\.[a-z_]+`).test(seleccion)) {
        expect(agrupadas).toContain(clave);
      }
    }
  });

  it('inicia únicamente una ronda pendiente asignada al guardia autenticado', async () => {
    const manager = {
      query: jest.fn().mockResolvedValue([
        { id: 'patrol-id', status: 'en_curso', started_at: new Date() },
      ]),
    };
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await expect(service.startPatrol('patrol-id', 'guard-id')).resolves.toMatchObject({
      status: 'en_curso',
    });
    expect(manager.query).toHaveBeenCalledWith(expect.stringContaining("status = 'pendiente'"), [
      'patrol-id',
      'guard-id',
    ]);
  });
});

describe('CreateScanDto — precisión del GPS', () => {
  const lectura = (accuracyM: unknown) => plainToInstance(CreateScanDto, {
    uid: 'ABCD1234', method: 'nfc', clientScanId: '3a0c8f7e-1111-4222-8333-444455556666',
    accuracyM,
  });

  it.each([undefined, null, 0, 1.234567, 99_999.99])(
    'admite precisión %s sin modificar la lectura firmada',
    (accuracyM) => {
      const dto = lectura(accuracyM);
      expect(validateSync(dto)).toEqual([]);
      expect(dto.accuracyM).toBe(accuracyM);
    },
  );

  it.each([-1, NaN, Infinity, '12', 99_999.995, 100_000])(
    'rechaza precisión %s antes de intentar guardarla en numeric(7,2)',
    (accuracyM) => {
      expect(validateSync(lectura(accuracyM)).map(error => error.property)).toEqual(['accuracyM']);
    },
  );
});

describe('GuardService.registerScan', () => {
  it('la tolerancia de reloj sale de la regla, no de un numero fijo', async () => {
    // Estaba quemada en 5 minutos, mientras SyncService ya usaba
    // `clockSkewToleranceMin` para ESTA misma comprobacion: el mismo escaneo
    // salia marcado o limpio segun por donde entrara. Con la regla en 30, un
    // desfase de 10 minutos NO es anomalia; con la regla en 1, si.
    async function anomaliasCon(toleranciaMin: number, desfaseMin: number) {
      const manager = { query: jest.fn() };
      manager.query
        .mockResolvedValueOnce([PATROL])
        .mockResolvedValueOnce([{
          tag_id: 'tag-id', checkpoint_id: 'cp-1', checkpoint_name: 'Acceso',
          kind: 'normal', latitude: null, longitude: null, is_closing_point: false,
        }])
      // (#60) los escaneos previos de la ronda: sin ninguno, sin marcas
      .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'scan-id' }])
        .mockResolvedValueOnce([{ checkpoint_id: 'cp-1', anomalies: [] }]);
      const reglas = {
        effective: jest.fn().mockResolvedValue(
          patrolRulesSchema.parse({ clockSkewToleranceMin: toleranciaMin }),
        ),
      } as unknown as RulesService;
      const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), reglas, sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());
      await service.registerScan('patrol-id', 'guard-id', dto({
        scannedAt: new Date(Date.now() - desfaseMin * 60_000).toISOString(),
      }));
      const insercion = manager.query.mock.calls[3]?.[1] as unknown[];
      return JSON.stringify(insercion);
    }

    expect(await anomaliasCon(30, 10)).not.toContain('reloj_desfasado');
    expect(await anomaliasCon(1, 10)).toContain('reloj_desfasado');
  });

  it('resuelve la exigencia de foto ANTES de escribir, no despues', async () => {
    /*
     * No es una preferencia de estilo. `exigeFoto()` hace un SELECT y se traga su
     * error para no tumbar el escaneo — pero tragarse la excepcion de JavaScript
     * NO desaborta una transaccion que PostgreSQL ya marco, y todo el request
     * corre dentro de UNA.
     *
     * Con el SELECT despues del INSERT, la secuencia era: se inserta el escaneo,
     * se cierra la ronda, se encola el informe, falla el SELECT, el catch lo
     * silencia, y el COMMIT revienta con 25P02. El guardia recibia 500 y el
     * correo con el informe ya habia salido.
     *
     * Aca se comprueba el orden real: la consulta de evidencia tiene que ocurrir
     * antes de que se escriba una sola fila.
     */
    const orden: string[] = [];
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([PATROL])
      .mockResolvedValueOnce([{
        tag_id: 'tag-id', checkpoint_id: 'cp-1', checkpoint_name: 'Acceso',
        kind: 'acceso_critico', latitude: null, longitude: null, is_closing_point: false,
      }])
      // (#60) los escaneos previos de la ronda: sin ninguno, sin marcas
      .mockResolvedValueOnce([])
      .mockImplementation((sql: string) => {
        if (String(sql).includes('INSERT INTO scans')) orden.push('escribe');
        return Promise.resolve([{ id: 'scan-id' }]);
      });
    const evidencia = {
      requiresPhoto: jest.fn().mockImplementation(() => {
        orden.push('consulta-evidencia');
        return Promise.resolve({ required: true });
      }),
      isWithinBusinessHours: jest.fn().mockResolvedValue(true),
    };
    const service = new GuardService(
      { manager } as unknown as TenantContextService, sinCorreo(), sinReglas(),
      sinEscalamiento(), sinPuertaGps(), sinEnvioInforme(), undefined,
      evidencia as never,
    );

    await service.registerScan('patrol-id', 'guard-id', dto()).catch(() => undefined);

    expect(orden[0]).toBe('consulta-evidencia');
  });

  it('el arranque automatico pasa por la MISMA puerta de consentimiento que el boton', async () => {
    // El agujero que existia: `startPatrol()` exigia el consentimiento de
    // ubicacion, pero escanear con la ronda en 'pendiente' la arrancaba sola sin
    // preguntar. Bastaba no apretar el boton. Comprobado contra staging: con el
    // consentimiento en `nunca_aceptado`, `start` daba 403 y el escaneo 200.
    const puerta = {
      assertPatrolStartAllowed: jest.fn().mockRejectedValue(
        new ForbiddenException('Para iniciar la ronda tienes que aceptar el aviso de compartir ubicación.'),
      ),
    } as unknown as GpsPolicyService;
    const manager = { query: jest.fn().mockResolvedValueOnce([{ ...PATROL, status: 'pendiente' }]) };
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), puerta, sinEnvioInforme());

    await expect(service.registerScan('patrol-id', 'guard-id', dto())).rejects.toThrow(
      /aceptar el aviso/,
    );
    // Y no alcanzo a marcar la ronda como iniciada.
    expect(manager.query).toHaveBeenCalledTimes(1);
  });

  const PATROL = {
    id: 'patrol-id',
    status: 'en_curso',
    route_id: 'route-id',
    expected_checkpoint_ids: ['cp-1', 'cp-2'],
    site_id: 'site-id',
    // Recien iniciada y DENTRO de su ventana: lejos de vencer y sin anomalia de
    // turno. Los tests que necesitan otra cosa la envejecen o mueven la ventana.
    started_at: new Date(Date.now() - 30 * 60_000),
    scheduled_start_at: new Date(Date.now() - 60 * 60_000),
    scheduled_end_at: new Date(Date.now() + 6 * 3_600_000),
    closed_at: null,
  };
  const dto = (extra = {}) => ({
    uid: 'ABCD1234',
    method: 'nfc' as const,
    clientScanId: '3a0c8f7e-1111-4222-8333-444455556666',
    latitude: -33.45,
    longitude: -70.66,
    ...extra,
  });

  it.each(['qr', 'nfc'])('sin permiso de plataforma no registra QR ni declarado como %s', async method => {
    const manager = { query: jest.fn().mockResolvedValueOnce([PATROL])
      .mockResolvedValueOnce([{ tag_tech: 'qr', checkpoint_id: 'cp-1' }]) };
    const reglas = { effective: async () => patrolRulesSchema.parse({ allowQrFallback: false }) } as unknown as RulesService;
    const service = new GuardService({ manager } as unknown as TenantContextService,
      sinCorreo(), reglas, sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());
    await expect(service.registerScan('patrol-id', 'guard-id', dto({method}))).rejects.toThrow(ForbiddenException);
    expect(manager.query.mock.calls.some(([sql]) => /INSERT INTO scans/.test(sql))).toBe(false);
  });

  it('admite una etiqueta QR con permiso explícito', async () => {
    const manager = { query: jest.fn().mockResolvedValueOnce([PATROL])
      .mockResolvedValueOnce([{ tag_id: 'tag', tag_tech: 'qr', checkpoint_id: 'cp-1', checkpoint_name: 'Acceso',
        kind: 'normal', latitude: null, longitude: null, is_closing_point: false }])
      .mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'scan-id' }])
      .mockResolvedValueOnce([{ checkpoint_id: 'cp-1', anomalies: [] }]) };
    const reglas = { effective: async () => patrolRulesSchema.parse({ allowQrFallback: true }) } as unknown as RulesService;
    const service = new GuardService({ manager } as unknown as TenantContextService,
      sinCorreo(), reglas, sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());
    await expect(service.registerScan('patrol-id', 'guard-id', dto({method:'qr'})))
      .resolves.toMatchObject({scanId:'scan-id',progress:{scanned:1}});
  });

  it.each(['en_curso', 'completada'])('recupera la marca original por la ruta directa con la ronda %s', async status => {
    const manager = { query: jest.fn()
      .mockResolvedValueOnce([{
        ...PATROL, status, escaneo_previo: status === 'en_curso',
        compliance_pct: status === 'completada' ? '100' : null,
      }])
      .mockResolvedValueOnce([
        { id: 'scan-1', checkpoint_id: 'cp-1', client_scan_id: dto().clientScanId,
          anomalies: ['sin_fix_gps', 'reloj_desfasado'], name: 'Acceso', kind: 'normal' },
        { id: 'scan-2', checkpoint_id: 'cp-2', client_scan_id: 'otro', anomalies: [] },
      ])
      .mockResolvedValue([]) };
    const rules = sinReglas();
    const service = new GuardService({ manager } as unknown as TenantContextService,
      sinCorreo(), rules, sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());
    await expect(service.registerScan('patrol-id', 'guard-id', dto())).resolves.toMatchObject({
      replay: true, scanId: 'scan-1', checkpoint: { id: 'cp-1' },
      anomalies: ['sin_fix_gps', 'reloj_desfasado'],
      progress: { scanned: 2, expected: 2 }, patrol: { status, compliancePct: status === 'completada' ? 100 : null },
    });
    expect(rules.effective).toHaveBeenCalledTimes(1);
    expect(manager.query.mock.calls.some(([sql]) => /INSERT INTO (scans|late_scans)/.test(sql))).toBe(false);
  });

  it.each([
    { lectura: dto(), flags: [] },
    { lectura: dto({ latitude: undefined, longitude: undefined }), flags: ['sin_fix_gps'] },
    { lectura: dto({ latitude: -33.4494, accuracyM: 20 }), flags: ['gps_impreciso'] },
  ])('cierra la ronda sola al escanear el punto de cierre con marcas $flags', async ({ lectura, flags }) => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([PATROL]) // la ronda del guardia
      .mockResolvedValueOnce([{
        tag_id: 'tag-id', checkpoint_id: 'cp-2', checkpoint_name: 'Porteria',
        kind: 'acceso_critico', latitude: '-33.45', longitude: '-70.66',
        is_closing_point: true,
      }])
      // (#60) los escaneos previos de la ronda: sin ninguno, sin marcas
      .mockResolvedValueOnce([]) // resolucion de la etiqueta
      .mockResolvedValueOnce([{ id: 'scan-id' }]) // insert
      .mockResolvedValueOnce([
        { checkpoint_id: 'cp-1', anomalies: [] },
        { checkpoint_id: 'cp-2', anomalies: flags },
      ]) // todos los escaneos de la ronda
      .mockResolvedValueOnce([]); // cierre
    const reglas = { effective: jest.fn().mockResolvedValue(
      patrolRulesSchema.parse({ gpsSharingMandatory: true, gpsValidationRadiusM: 50 }),
    ) } as unknown as RulesService;
    const service = new GuardService({ manager } as unknown as TenantContextService,
      sinCorreo(), reglas, sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await expect(service.registerScan('patrol-id', 'guard-id', lectura)).resolves.toMatchObject({
      replay: false,
      anomalies: flags,
      patrol: { status: 'completada', compliancePct: 100 },
      progress: { scanned: 2, expected: 2, pct: 100 },
    });
    // El estado sale de un CASE sobre el porcentaje: 'completada' solo al 100%.
    // Antes era un literal incondicional y una ronda al 40% quedaba "completada".
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining("CASE WHEN $2 >= 100 THEN 'completada' ELSE 'incompleta' END"),
      ['patrol-id', 100],
    );
  });

  it('la marca de cierre permite completar los puntos pendientes', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([PATROL])
      .mockResolvedValueOnce([{
        tag_id: 'tag-id', checkpoint_id: 'cp-2', checkpoint_name: 'Porteria',
        kind: 'normal', latitude: null, longitude: null,
        is_closing_point: true,
      }])
      // (#60) los escaneos previos de la ronda: sin ninguno, sin marcas
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'scan-id' }])
      // Solo el punto de cierre esta escaneado: cp-1 falta, 50%.
      .mockResolvedValueOnce([{ checkpoint_id: 'cp-2', anomalies: [] }]);
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await expect(service.registerScan('patrol-id', 'guard-id', dto())).resolves.toMatchObject({
      patrol: { status: 'en_curso', compliancePct: null },
      progress: { scanned: 1, expected: 2, pct: 50 },
    });
  });

  it('un escaneo fuera de la ventana del turno queda MARCADO, no rechazado', async () => {
    /*
     * El caso real: un turno de 22:00-06:00 escaneado a mediodia pasaba limpio,
     * porque ninguna anomalia del catalogo miraba el reloj del TURNO. Aca la
     * ronda esta viva (iniciada hace 30 min, no vence por duracion) pero su
     * ventana termino hace 12 horas: el guardia que la arranco tardisimo.
     */
    async function anomaliasConVentana(finHaceHoras: number) {
      const manager = { query: jest.fn() };
      manager.query
        .mockResolvedValueOnce([{
          ...PATROL,
          scheduled_start_at: new Date(Date.now() - (finHaceHoras + 8) * 3_600_000),
          scheduled_end_at: new Date(Date.now() - finHaceHoras * 3_600_000),
        }])
        .mockResolvedValueOnce([{
          tag_id: 'tag-id', checkpoint_id: 'cp-1', checkpoint_name: 'Acceso',
          kind: 'normal', latitude: null, longitude: null, is_closing_point: false,
        }])
      // (#60) los escaneos previos de la ronda: sin ninguno, sin marcas
      .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'scan-id' }])
        .mockResolvedValueOnce([{ checkpoint_id: 'cp-1', anomalies: [] }]);
      const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());
      const respuesta = await service.registerScan('patrol-id', 'guard-id', dto());
      return { anomalias: respuesta.anomalies, estado: respuesta.patrol.status };
    }

    // Ventana terminada hace 12 h: marcado — y el escaneo ENTRO igual.
    const fuera = await anomaliasConVentana(12);
    expect(fuera.anomalias).toContain('fuera_de_turno');
    expect(fuera.estado).toBe('en_curso');
    // Termino hace 1 h: dentro de la gracia de lateScanGraceMin (120 min), limpio.
    const enGracia = await anomaliasConVentana(1);
    expect(enGracia.anomalias).not.toContain('fuera_de_turno');
  });

  it('una ronda mas vieja que maxPatrolDurationMin vence al escanearla y el escaneo se preserva', async () => {
    /*
     * El caso real de staging que motivo esto: una ronda de 22:00-06:00 siguio
     * `en_curso` 48 horas y acepto escaneos a mediodia del dia subsiguiente,
     * cerrando "completada" al 100%. Nadie escribia 'vencida', nunca.
     *
     * Y el detalle que importa tanto como el vencimiento: el escaneo NO se
     * pierde. Antes el camino directo respondia un 409 pelado y lo tiraba; el
     * mismo escaneo por la cola offline quedaba en late_scans. El guardia CON
     * señal era el que perdia su registro.
     */
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([{
        ...PATROL,
        started_at: new Date(Date.now() - 9 * 3_600_000), // 9 h > 480 min
      }])
      .mockResolvedValueOnce([]) // UPDATE a vencida
      .mockResolvedValueOnce([]) // no hay un escaneo previo confirmado
      .mockResolvedValueOnce([]); // INSERT en late_scans
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await expect(service.registerScan('patrol-id', 'guard-id', dto()))
      .rejects.toThrow(/marca atrasada/);

    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'vencida'"),
      ['patrol-id'],
    );
    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO late_scans'),
      expect.arrayContaining(['patrol-id', 'guard-id']),
    );
  });

  it('el reenvio offline es idempotente: mismo clientScanId no duplica ni re-cierra', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([PATROL])
      .mockResolvedValueOnce([{
        tag_id: 'tag-id', checkpoint_id: 'cp-1', checkpoint_name: 'Acceso',
        kind: 'normal', latitude: null, longitude: null,
        is_closing_point: false,
      }])
      // (#60) los escaneos previos de la ronda: sin ninguno, sin marcas
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]) // ON CONFLICT DO NOTHING: ya existia
      .mockResolvedValueOnce([{
        id: 'original', checkpoint_id: 'cp-1', client_scan_id: dto().clientScanId,
        anomalies: ['gps_impreciso', 'dispositivo_duplicado'],
      }]);
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await expect(service.registerScan('patrol-id', 'guard-id', dto())).resolves.toMatchObject({
      replay: true,
      scanId: 'original',
      anomalies: ['gps_impreciso', 'dispositivo_duplicado'],
      patrol: { status: 'en_curso' },
      progress: { scanned: 1, expected: 2, pct: 50 },
    });
    // 5 queries (la 3.a es la de escaneos previos de #60): nunca intenta
    // cerrar ni insertar de nuevo
    expect(manager.query).toHaveBeenCalledTimes(5);
  });

  it('re-escanear un punto ya marcado lo DICE, con la hora del primero', async () => {
    /*
     * No es el replay (mismo escaneo reenviado): es el guardia pasando otra vez
     * la etiqueta de un punto que ya marco. La fila nueva se conserva —marca,
     * no rechaza— pero antes el telefono no recibia ninguna señal y el guardia
     * repetia sin saber si el primero habia contado.
     */
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([PATROL])
      .mockResolvedValueOnce([{
        tag_id: 'tag-id', checkpoint_id: 'cp-1', checkpoint_name: 'Acceso',
        kind: 'normal', latitude: null, longitude: null, is_closing_point: false,
      }])
      // (#60) los escaneos previos de la ronda: sin ninguno, sin marcas
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'scan-2' }]) // el nuevo SI se inserta
      .mockResolvedValueOnce([
        {
          id: 'scan-1', checkpoint_id: 'cp-1',
          client_scan_id: 'otro-clientScanId-anterior',
          anomalies: [], scanned_at_server: new Date('2026-08-08T15:49:31.000Z'),
        },
        {
          id: 'scan-2', checkpoint_id: 'cp-1',
          client_scan_id: '3a0c8f7e-1111-4222-8333-444455556666',
          anomalies: [], scanned_at_server: new Date('2026-08-08T16:10:00.000Z'),
        },
      ]);
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await expect(service.registerScan('patrol-id', 'guard-id', dto())).resolves.toMatchObject({
      replay: false,
      alreadyScanned: true,
      firstScannedAt: new Date('2026-08-08T15:49:31.000Z'),
    });
  });

  it('rechaza la etiqueta de un punto que no pertenece a la ronda', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([PATROL])
      .mockResolvedValueOnce([{
        tag_id: 'tag-x', checkpoint_id: 'cp-de-otro-recinto', checkpoint_name: 'Bodega ajena',
        kind: 'normal', latitude: null, longitude: null, is_closing_point: null,
      }])
      // (#60) los escaneos previos de la ronda: sin ninguno, sin marcas
      .mockResolvedValueOnce([]);
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await expect(service.registerScan('patrol-id', 'guard-id', dto())).rejects.toThrow(
      'El punto escaneado no pertenece a esta ronda',
    );
  });

  it('resuelve el punto de control pasando el UID normalizado en la query ($3)', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([PATROL])
      .mockResolvedValueOnce([{
        tag_id: 'tag-id', checkpoint_id: 'cp-1', checkpoint_name: 'Acceso',
        kind: 'normal', latitude: null, longitude: null, is_closing_point: false,
      }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'scan-id' }])
      .mockResolvedValueOnce([{ checkpoint_id: 'cp-1', anomalies: [] }]);
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await service.registerScan('patrol-id', 'guard-id', dto({ uid: '04:a1:b2:c3:d4:e5:f6', method: 'nfc' }));

    const queryCall = manager.query.mock.calls[1];
    expect(queryCall[0]).toContain('UPPER(REGEXP_REPLACE(tag.uid');
    expect(queryCall[1]).toEqual(['04:a1:b2:c3:d4:e5:f6', 'route-id', '04A1B2C3D4E5F6']);
  });

  it('cierra al recuperar el último punto pendiente si la marca de cierre ya está registrada', async () => {
    const query = jest.fn()
      .mockResolvedValueOnce([PATROL])
      .mockResolvedValueOnce([{
        tag_id: 'tag-id', checkpoint_id: 'cp-1', checkpoint_name: 'Norte B',
        kind: 'normal', latitude: null, longitude: null, is_closing_point: false,
      }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'scan-id' }])
      .mockResolvedValueOnce([
        { checkpoint_id: 'cp-2', is_closing_point: true, anomalies: [] },
        { checkpoint_id: 'cp-1', anomalies: [] },
      ])
      .mockResolvedValueOnce([]);
    const envio = sinEnvioInforme();
    const service = new GuardService({ manager: { query } } as unknown as TenantContextService,
      sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), envio);

    await expect(service.registerScan('patrol-id', 'guard-id', dto())).resolves.toMatchObject({
      patrol: { status: 'completada', compliancePct: 100 },
    });
    expect(envio.alCerrarRonda).toHaveBeenCalledWith('patrol-id', { closingCheckpointId: 'cp-2' });
  });

  it('si el correo falla, el escaneo y el cierre NO se rompen', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([PATROL])
      .mockResolvedValueOnce([{
        tag_id: 'tag-id', checkpoint_id: 'cp-2', checkpoint_name: 'Porteria',
        kind: 'normal', latitude: null, longitude: null, is_closing_point: true,
      }])
      // (#60) los escaneos previos de la ronda: sin ninguno, sin marcas
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'scan-id' }])
      .mockResolvedValueOnce([{ checkpoint_id: 'cp-2', anomalies: [] }, { checkpoint_id: 'cp-1', anomalies: [] }])
      .mockResolvedValueOnce([]) // cierre
      .mockResolvedValueOnce([{
        tenant_id: 'tenant-1', site_name: 'Planta', route_name: 'Ruta', guard_name: 'Ana',
      }])
      .mockResolvedValueOnce([{ id: 'admin-1', email: 'admin@empresa.test' }]);
    const correo = { enqueue: jest.fn().mockRejectedValue(new Error('redis caido')) } as
      unknown as MailQueueService;
    const envio = sinEnvioInforme();
    jest.mocked(envio.alCerrarRonda).mockRejectedValue(new Error('redis caido'));
    const service = new GuardService({ manager } as unknown as TenantContextService, correo, sinReglas(), sinEscalamiento(), sinPuertaGps(), envio);

    await expect(
      service.registerScan('patrol-id', 'guard-id', dto({ latitude: undefined, longitude: undefined })),
    ).resolves.toMatchObject({ patrol: { status: 'completada' } });
  });

  it('el boton de panico registra sin texto y delega el escalamiento (#123, #126)', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([{ id: 'patrol-id', site_id: 'site-id' }]) // ultima ronda
      .mockResolvedValueOnce([{ id: 'evento-id', reported_at_server: new Date() }]); // insert
    // Resolver destinatarios y armar el correo ya NO es tarea del guardia:
    // vive en EscalationService, que decide la cadena segun la regla del tenant.
    const escalamiento = sinEscalamiento(1);
    const correo = sinCorreo();
    const service = new GuardService(
      { manager } as unknown as TenantContextService,
      correo,
      sinReglas(),
      escalamiento,
      sinPuertaGps(), sinEnvioInforme(),
    );

    await expect(
      service.reportEvent('guard-id', {
        criticality: 'panico',
        clientEventId: '9a0c8f7e-1111-4222-8333-444455556666',
        latitude: -33.45, longitude: -70.66,
      }),
    ).resolves.toMatchObject({ replay: false, notified: true, criticality: 'panico' });
    expect(escalamiento.notify).toHaveBeenCalledWith(
      'evento-id',
      'panico',
      expect.objectContaining({ siteId: 'site-id', guardId: 'guard-id' }),
    );
    // El correo lo encola la cadena, no el flujo del guardia.
    expect(correo.enqueue).not.toHaveBeenCalled();
  });

  it('reenviar el mismo evento no duplica la fila NI re-avisa (#123)', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([{ id: 'patrol-id', site_id: 'site-id' }])
      .mockResolvedValueOnce([]) // ON CONFLICT: ya existia
      .mockResolvedValueOnce([{ id: 'evento-id' }]); // busqueda del original
    const correo = sinCorreo();
    const service = new GuardService({ manager } as unknown as TenantContextService, correo, sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await expect(
      service.reportEvent('guard-id', {
        criticality: 'panico',
        clientEventId: '9a0c8f7e-1111-4222-8333-444455556666',
      }),
    ).resolves.toMatchObject({ replay: true, notified: false, id: 'evento-id' });
    expect(correo.enqueue).not.toHaveBeenCalled();
  });

  it('una novedad informativa no molesta a nadie por correo', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([{ id: 'patrol-id', site_id: 'site-id' }])
      .mockResolvedValueOnce([{ id: 'evento-id', reported_at_server: new Date() }]);
    const correo = sinCorreo();
    const service = new GuardService({ manager } as unknown as TenantContextService, correo, sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await expect(
      service.reportEvent('guard-id', {
        criticality: 'info',
        text: 'Porton norte quedo con la luz quemada',
        clientEventId: '9a0c8f7e-1111-4222-8333-444455556666',
      }),
    ).resolves.toMatchObject({ replay: false, notified: false });
    expect(correo.enqueue).not.toHaveBeenCalled();
  });

  it('el boton de panico se puede accionar en jornada activa aunque no existan rondas registradas', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([]) // sin rondas previas
      .mockResolvedValueOnce([{ site_id: 'site-jornada-1' }]) // jornada activa en curso
      .mockResolvedValueOnce([{ id: 'evento-panico-jornada', reported_at_server: new Date() }]); // insert
    const escalamiento = sinEscalamiento(1);
    const service = new GuardService(
      { manager } as unknown as TenantContextService,
      sinCorreo(),
      sinReglas(),
      escalamiento,
      sinPuertaGps(),
      sinEnvioInforme(),
    );

    const res = await service.reportEvent('guard-id', {
      criticality: 'panico',
      clientEventId: 'panico-shift-uuid-1',
      latitude: -33.45,
      longitude: -70.66,
    });

    expect(res).toMatchObject({
      replay: false,
      notified: true,
      criticality: 'panico',
      siteId: 'site-jornada-1',
      patrolId: null,
    });
    expect(escalamiento.notify).toHaveBeenCalledWith(
      'evento-panico-jornada',
      'panico',
      expect.objectContaining({ siteId: 'site-jornada-1', guardId: 'guard-id' }),
    );
  });

  it('el boton de panico se puede accionar por recinto asignado cuando no hay rondas ni jornada', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([]) // sin rondas
      .mockResolvedValueOnce([]) // sin jornada
      .mockResolvedValueOnce([{ site_id: 'site-usuario-1' }]) // user_sites asignado
      .mockResolvedValueOnce([{ id: 'evento-panico-user-site', reported_at_server: new Date() }]); // insert
    const escalamiento = sinEscalamiento(1);
    const service = new GuardService(
      { manager } as unknown as TenantContextService,
      sinCorreo(),
      sinReglas(),
      escalamiento,
      sinPuertaGps(),
      sinEnvioInforme(),
    );

    const res = await service.reportEvent('guard-id', {
      criticality: 'panico',
      clientEventId: 'panico-user-site-uuid-1',
    });

    expect(res).toMatchObject({
      siteId: 'site-usuario-1',
      patrolId: null,
      notified: true,
    });
  });

  it('marca sin_fix_gps cuando no vienen coordenadas, pero registra igual', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([PATROL])
      .mockResolvedValueOnce([{
        tag_id: 'tag-id', checkpoint_id: 'cp-1', checkpoint_name: 'Acceso',
        kind: 'normal', latitude: '-33.45', longitude: '-70.66',
        is_closing_point: false,
      }])
      // (#60) los escaneos previos de la ronda: sin ninguno, sin marcas
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'scan-id' }])
      .mockResolvedValueOnce([{ checkpoint_id: 'cp-1', anomalies: ['sin_fix_gps'] }]);
    const service = new GuardService({ manager } as unknown as TenantContextService, sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme());

    await expect(
      service.registerScan('patrol-id', 'guard-id', dto({ latitude: undefined, longitude: undefined })),
    ).resolves.toMatchObject({
      replay: false,
      anomalies: ['sin_fix_gps'],
      patrol: { status: 'en_curso' },
    });
  });

  async function registrarConGps(
    lectura: CreateScanDto,
    opciones: {
      radio?: number;
      obligatorio?: boolean;
      punto?: { latitude: string | null; longitude: string | null };
      firma?: 'legacy' | 'verificada';
    } = {},
  ) {
    const { radio = 30, obligatorio = true, punto = { latitude: '-33.45', longitude: '-70.66' } } = opciones;
    // La lectura posterior al INSERT devuelve las anomalías que se escribieron.
    let parametros: unknown[] = [];
    const manager = { query: jest.fn()
      .mockResolvedValueOnce([PATROL])
      .mockResolvedValueOnce([{
        tag_id: 'tag-id', tag_tech: lectura.method, checkpoint_id: 'cp-1', checkpoint_name: 'Acceso',
        kind: 'normal', ...punto, is_closing_point: false,
      }])
      .mockResolvedValueOnce([])
      .mockImplementationOnce(async (sql: string, valores: unknown[]) => {
        expect(sql).toContain('INSERT INTO scans');
        parametros = valores;
        return [{ id: 'scan-id' }];
      })
      .mockImplementationOnce(async () => [{
        id: 'scan-id', checkpoint_id: 'cp-1', client_scan_id: lectura.clientScanId,
        anomalies: JSON.parse(parametros[10] as string),
      }]) };
    const effective = jest.fn(async ({ checkpointId }: { checkpointId?: string } = {}) =>
      patrolRulesSchema.parse({
        allowQrFallback: true, gpsSharingMandatory: obligatorio,
        gpsValidationRadiusM: checkpointId === 'cp-1' ? radio : (radio === 60 ? 30 : 60),
      }));
    const verify = jest.fn().mockResolvedValue(opciones.firma ?? 'verificada');
    const service = new GuardService(
      { manager } as unknown as TenantContextService, sinCorreo(), { effective } as unknown as RulesService,
      sinEscalamiento(), sinPuertaGps(), sinEnvioInforme(), { verify } as unknown as DeviceSignatureService,
    );
    const original = { ...lectura };
    const result = await service.registerScan('patrol-id', 'guard-id', lectura);
    expect(lectura).toEqual(original);
    expect(verify).toHaveBeenCalledWith('guard-id', original);
    expect(effective).toHaveBeenNthCalledWith(1, { siteId: 'site-id' });
    expect(result.progress).toMatchObject({ scanned: 1, expected: 2, pct: 50 });
    expect(result.patrol.status).toBe('en_curso');
    expect(parametros.slice(4)).toEqual([
      lectura.method, lectura.clientScanId, lectura.scannedAt ?? null,
      lectura.latitude ?? null, lectura.longitude ?? null, lectura.accuracyM ?? null,
      JSON.stringify(result.anomalies), lectura.deviceId ?? null, lectura.signature ?? null,
    ]);
    return { result, effective };
  }

  it.each([
    [60, 4, []],
    [30, 10, ['gps_impreciso']],
    [30, 200, ['gps_impreciso']],
    [30, 99_999.99, ['gps_impreciso']],
    [30, 3, ['fuera_de_radio_gps']],
    [30, undefined, ['fuera_de_radio_gps']],
    [30, null, ['fuera_de_radio_gps']],
    [30, 0, ['fuera_de_radio_gps']],
  ] as const)('aplica el radio propio de %s m y precisión %s a una marca a 36 m', async (radio, accuracyM, flags) => {
    const { result, effective } = await registrarConGps(dto({ latitude: -33.449675, accuracyM }), { radio });
    expect(effective).toHaveBeenCalledWith({ siteId: 'site-id', checkpointId: 'cp-1' });
    expect(result.anomalies).toEqual(flags);
  });

  it.each([
    [30, 0, []],
    [30, 100, []],
    [36, 6, ['gps_impreciso']],
    [36, 5.99, ['fuera_de_radio_gps']],
    [36, 6.01, ['gps_impreciso']],
  ] as const)('radio 30 m, distancia %s m y precisión %s m, incluida la tangencia', async (metros, accuracyM, flags) => {
    // En el ecuador el arco de meridiano permite probar la igualdad sin redondear la lectura.
    const latitude = metros * 180 / (Math.PI * 6_371_000);
    const { result } = await registrarConGps(dto({ latitude, longitude: 0, accuracyM }), {
      punto: { latitude: '0', longitude: '0' },
    });
    expect(result.anomalies).toEqual(flags);
  });

  it.each([
    [undefined, -70.66, true, ['sin_fix_gps']],
    [-33.45, null, true, ['sin_fix_gps']],
    [null, null, true, ['sin_fix_gps']],
    [null, -70.66, false, []],
    [undefined, undefined, false, []],
  ] as const)('con posición (%s, %s) y GPS obligatorio %s conserva la lectura parcial', async (latitude, longitude, obligatorio, flags) => {
    const { result, effective } = await registrarConGps(dto({ latitude, longitude }), { obligatorio });
    expect(result.anomalies).toEqual(flags);
    expect(effective).toHaveBeenCalledTimes(1);
  });

  it.each([
    { latitude: null, longitude: '0' },
    { latitude: '0', longitude: null },
  ])('omite la distancia si al punto le falta una coordenada ($latitude, $longitude)', async punto => {
    const { result, effective } = await registrarConGps(dto({ accuracyM: 10 }), { punto });
    expect(result.anomalies).toEqual([]);
    expect(effective).toHaveBeenCalledTimes(1);
  });

  it('el QR firmado también conserva la precisión y las demás observaciones', async () => {
    const lectura = dto({
      method: 'qr', uid: 'VXQ-ABCD1234', latitude: -33.449675, accuracyM: 10.12345,
      deviceId: '11111111-1111-4111-8111-111111111111', signature: 'a'.repeat(64),
      scannedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    });
    const { result } = await registrarConGps(lectura);
    expect(result.anomalies).toEqual(['gps_impreciso', 'reloj_desfasado']);
  });

  it('una lectura sin ubicación de un dispositivo antiguo conserva ambas marcas', async () => {
    const { result } = await registrarConGps(dto({ latitude: null, longitude: null }), { firma: 'legacy' });
    expect(result.anomalies).toEqual(['firma_dispositivo_ausente', 'sin_fix_gps']);
  });

  it('marca como sospechoso un GPS a unos 500 m y un reloj manipulado', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([PATROL])
      .mockResolvedValueOnce([{
        tag_id: 'tag-id', checkpoint_id: 'cp-1', checkpoint_name: 'Acceso',
        kind: 'normal', latitude: '-33.45', longitude: '-70.66',
        is_closing_point: false,
      }])
      // (#60) los escaneos previos de la ronda: sin ninguno, sin marcas
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'scan-id' }])
      .mockResolvedValueOnce([{
        checkpoint_id: 'cp-1',
        anomalies: ['fuera_de_radio_gps', 'reloj_desfasado'],
      }]);
    const service = new GuardService(
      { manager } as unknown as TenantContextService,
      sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme(),
    );

    await expect(service.registerScan('patrol-id', 'guard-id', dto({
      latitude: -33.4455,
      scannedAt: '2020-01-01T00:00:00.000Z',
    }))).resolves.toMatchObject({
      // Un reloj corrido SEIS AÑOS deja tres marcas, y las tres son verdad: el
      // GPS esta lejos, el reloj esta desfasado, y la hora que el escaneo
      // AFIRMA cae fuera de la ventana del turno. Mas señal para el supervisor,
      // no ruido: cada una se explica sola.
      anomalies: ['fuera_de_radio_gps', 'reloj_desfasado', 'fuera_de_turno'],
    });
    const insert = manager.query.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO scans'));
    expect(insert?.[1][10]).toContain('fuera_de_radio_gps');
    expect(insert?.[1][10]).toContain('reloj_desfasado');
    expect(insert?.[1][10]).toContain('fuera_de_turno');
  });
});

/* ------------------------------------------------------------------ *
 * La foto obligatoria del punto critico
 *
 * CLAUDE.md: "En los accesos criticos ademas debe fotografiar el estado de la
 * puerta". El JSON de puntos no mandaba `kind` ni `requiresPhoto`, asi que la
 * pantalla de terreno no tenia con que saberlo y nunca se la pedia al guardia.
 * ------------------------------------------------------------------ */

/** EvidenceService de mentira: resuelve horario y foto sin base ni disco. */
const sinEvidencia = (opciones: { enHorario?: boolean; exigeFoto?: boolean } = {}) =>
  ({
    isWithinBusinessHours: jest.fn().mockResolvedValue(opciones.enHorario ?? true),
    requiresPhoto: jest.fn().mockResolvedValue({
      required: opciones.exigeFoto ?? false,
      withinBusinessHours: opciones.enHorario ?? true,
      checkpoint: { id: 'cp-1', kind: 'normal', requiresPhoto: null },
    }),
  }) as unknown as EvidenceService;

const conEvidencia = (
  manager: { query: jest.Mock },
  evidencia: EvidenceService = sinEvidencia(),
) =>
  new GuardService(
    { manager } as unknown as TenantContextService,
    sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme(),
    undefined, evidencia,
  );

/** Fila de ronda completa, para los casos que llegan hasta la respuesta. */
const RONDA = {
  id: 'patrol-id',
  status: 'en_curso' as const,
  site_id: 'site-id',
  scheduled_start_at: new Date('2026-08-04T22:00:00-04:00'),
  scheduled_end_at: new Date('2026-08-05T06:00:00-04:00'),
  started_at: null,
  site_name: 'Recinto',
  site_timezone: 'America/Santiago',
  route_name: 'Ronda nocturna',
  estimated_duration_min: 30,
  checkpoints: [],
};

describe('GuardService.getHome — foto obligatoria del punto', () => {
  /**
   * Un mock devuelve lo que le pidas y no sabe SQL. Los nombres de columna se
   * comprueban contra la MIGRACION, que es la unica fuente de verdad: asi es
   * como llego a produccion un SELECT de una columna que no existe, con la CI
   * en verde y el mock devolviendo la columna inventada.
   */
  it('las columnas de checkpoints que pide existen en la migracion', async () => {
    const manager = { query: jest.fn().mockResolvedValue([]) };
    await conEvidencia(manager).getHome('guard-id');

    const sql = (manager.query.mock.calls[0]?.[0] as string).replace(/--.*$/gm, '');
    const migracion = readFileSync(
      join(__dirname, '../database/migrations/1722524400000-CreateDemoDomain.ts'),
      'utf8',
    );
    const cuerpo = /CREATE TABLE checkpoints \(([\s\S]*?)\n {6}\)/.exec(migracion)?.[1] ?? '';
    const columnas = new Set(
      cuerpo
        .split('\n')
        .map((linea) => /^ {8}([a-z_]+) /.exec(linea)?.[1])
        .filter((nombre): nombre is string => Boolean(nombre)),
    );

    // La migracion se leyo de verdad: si el regex fallara, el resto de este
    // test pasaria sin comprobar nada.
    expect(columnas.has('kind')).toBe(true);
    expect(columnas.has('requires_photo')).toBe(true);

    const pedidas = new Set(
      Array.from(sql.matchAll(/\bc\.([a-z_]+)/g), (coincidencia) => coincidencia[1] as string),
    );
    expect(pedidas.has('kind')).toBe(true);
    expect(pedidas.has('requires_photo')).toBe(true);
    for (const columna of pedidas) expect(Array.from(columnas)).toContain(columna);
  });

  it('cada punto viaja con su criticidad y su override de foto', async () => {
    const manager = { query: jest.fn().mockResolvedValue([]) };
    await conEvidencia(manager).getHome('guard-id');

    const sql = (manager.query.mock.calls[0]?.[0] as string).replace(/--.*$/gm, '');
    // Las CLAVES del jsonb son el contrato con el telefono: si se renombran, el
    // punto llega sin criticidad y la foto deja de pedirse en silencio.
    expect(sql).toContain("'kind', c.kind");
    expect(sql).toContain("'requiresPhoto', c.requires_photo");
  });

  it('manda el horario del recinto y las reglas con que el telefono decide', async () => {
    const manager = { query: jest.fn().mockResolvedValue([RONDA]) };
    const evidencia = sinEvidencia({ enHorario: false });

    const home = await conEvidencia(manager, evidencia).getHome('guard-id');

    expect(home).toMatchObject({
      photoPolicy: {
        withinBusinessHours: false,
        // El default de fuera-de-horario es false desde el 8-ago: la foto la
        // exige una tarea (critico u override), no el reloj.
        rules: { photoRequiredOutsideHours: false, photoRequiredOnCritical: true },
      },
    });
    // El horario es el DEL RECINTO de esta ronda, no uno cualquiera.
    expect(evidencia.isWithinBusinessHours).toHaveBeenCalledWith('site-id');
  });

  it('si el horario no se puede resolver, la pantalla del turno igual carga', async () => {
    const manager = { query: jest.fn().mockResolvedValue([RONDA]) };
    const evidencia = {
      isWithinBusinessHours: jest.fn().mockRejectedValue(new Error('el recinto no existe')),
      requiresPhoto: jest.fn(),
    } as unknown as EvidenceService;

    const home = await conEvidencia(manager, evidencia).getHome('guard-id');

    expect(home).toMatchObject({ hasAssignment: true });
    // Se omite en vez de inventar un horario: el telefono cae en su respaldo.
    expect(home).not.toHaveProperty('photoPolicy');
  });
});

describe('GuardService.registerScan — id del escaneo y foto del punto', () => {
  const RONDA_ESCANEO = {
    id: 'patrol-id',
    status: 'en_curso',
    route_id: 'route-id',
    expected_checkpoint_ids: ['cp-1'],
    site_id: 'site-id',
    started_at: new Date(Date.now() - 30 * 60_000),
    scheduled_start_at: new Date(Date.now() - 60 * 60_000),
    scheduled_end_at: new Date(Date.now() + 6 * 3_600_000),
    closed_at: null,
  };
  const CLIENT_SCAN_ID = '3a0c8f7e-1111-4222-8333-444455556666';
  const entrada = () => ({
    uid: 'ABCD1234',
    method: 'nfc' as const,
    clientScanId: CLIENT_SCAN_ID,
    latitude: -33.45,
    longitude: -70.66,
  });
  const PUNTO_CRITICO = {
    tag_id: 'tag-id', checkpoint_id: 'cp-1', checkpoint_name: 'Porteria',
    kind: 'acceso_critico', latitude: '-33.45', longitude: '-70.66',
    is_closing_point: false,
  };
  const escaneoDeLaRonda = (id: string) => ({
    id, checkpoint_id: 'cp-1', client_scan_id: CLIENT_SCAN_ID, anomalies: [],
  });

  it('devuelve el id del escaneo: sin el, la foto no tiene donde colgarse', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([RONDA_ESCANEO])
      .mockResolvedValueOnce([PUNTO_CRITICO])
      // (#60) los escaneos previos de la ronda: sin ninguno, sin marcas
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'scan-nuevo' }])
      .mockResolvedValueOnce([escaneoDeLaRonda('scan-nuevo')]);

    await expect(
      conEvidencia(manager, sinEvidencia({ exigeFoto: true })).registerScan(
        'patrol-id', 'guard-id', entrada(),
      ),
    ).resolves.toMatchObject({
      scanId: 'scan-nuevo',
      checkpoint: { kind: 'acceso_critico', photoRequired: true },
    });
  });

  it('en el reenvio el id sale de la consulta que ya se hacia, sin viaje extra', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([RONDA_ESCANEO])
      .mockResolvedValueOnce([PUNTO_CRITICO])
      // (#60) los escaneos previos de la ronda: sin ninguno, sin marcas
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]) // ON CONFLICT DO NOTHING: ya existia
      .mockResolvedValueOnce([escaneoDeLaRonda('scan-original')]);

    await expect(
      conEvidencia(manager).registerScan('patrol-id', 'guard-id', entrada()),
    ).resolves.toMatchObject({ replay: true, scanId: 'scan-original' });
    // Las mismas consultas del camino normal (5 con la de escaneos previos
    // de #60): el id no cuesta un viaje mas a la base.
    expect(manager.query).toHaveBeenCalledTimes(5);
  });

  it('un fallo resolviendo la foto no tumba el escaneo, solo lo deja sin veredicto', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([RONDA_ESCANEO])
      .mockResolvedValueOnce([PUNTO_CRITICO])
      // (#60) los escaneos previos de la ronda: sin ninguno, sin marcas
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'scan-nuevo' }])
      .mockResolvedValueOnce([escaneoDeLaRonda('scan-nuevo')]);
    const evidencia = {
      isWithinBusinessHours: jest.fn(),
      requiresPhoto: jest.fn().mockRejectedValue(new Error('sin horario')),
    } as unknown as EvidenceService;

    await expect(
      conEvidencia(manager, evidencia).registerScan('patrol-id', 'guard-id', entrada()),
    ).resolves.toMatchObject({
      replay: false,
      // null y no false: "no lo se" no es "no hace falta". El telefono decide
      // entonces con la politica que le llego en /guard/home.
      checkpoint: { photoRequired: null },
    });
  });

  it('sin EvidenceService inyectado responde null y no revienta', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([RONDA_ESCANEO])
      .mockResolvedValueOnce([PUNTO_CRITICO])
      // (#60) los escaneos previos de la ronda: sin ninguno, sin marcas
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'scan-nuevo' }])
      .mockResolvedValueOnce([escaneoDeLaRonda('scan-nuevo')]);
    const service = new GuardService(
      { manager } as unknown as TenantContextService,
      sinCorreo(), sinReglas(), sinEscalamiento(), sinPuertaGps(), sinEnvioInforme(),
    );

    await expect(service.registerScan('patrol-id', 'guard-id', entrada())).resolves.toMatchObject({
      checkpoint: { photoRequired: null },
    });
  });
});
