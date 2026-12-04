import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomInt, randomUUID } from 'node:crypto';
import { QueryFailedError } from 'typeorm';

import { AuditService } from '../audit/audit.service';
import { TenantContextService } from '../database/tenant-context/tenant-context.service';
import { RulesService } from '../rules/rules.service';
import { SupervisorService } from '../supervisor/supervisor.service';
import type { RouteOrderMode } from '../supervisor/dto/create-route.dto';
import type { CrearRecurrenciaDto } from './dto/recurrencia.dto';
import type { CalendarPatrolsDto } from './dto/calendar-patrols.dto';
import type { ReplaceShiftPatternsDto } from './dto/shift-pattern.dto';
import { SQL_EXPANDIR_RECURRENCIAS } from './recurrencias.sql';

/**
 * Quien dispara la generacion. No es un adorno: el SUPERVISOR esta limitado a
 * SUS recintos y la generacion sin recinto explicito recorreria todo el tenant.
 * El tipo obliga a decidirlo en el llamador en vez de dejar un `supervisorId`
 * opcional que, olvidado, abre el alcance en silencio.
 */
export type Ejecutor =
  | { readonly kind: 'supervisor'; readonly supervisorId: string }
  | { readonly kind: 'sistema' };

interface SlotRow {
  assignment_id: string;
  guard_id: string;
  guard_name: string;
  shift_id: string;
  shift_name: string;
  site_id: string;
  site_name: string;
  timezone: string;
  route_id: string | null;
  route_name: string | null;
  order_mode: RouteOrderMode | null;
  requested_count: number | null;
  planned_count: number | null;
  seq: number | null;
  window_start: Date | null;
  window_end: Date | null;
  window_elapsed: boolean;
  already_exists: boolean;
  skip_reason: string | null;
}

interface PuntoSnapshot {
  checkpoint_id: string;
  is_closing_point: boolean;
  is_anchor: boolean;
}

const YA_GENERADA = 'la ronda ya estaba generada';
const VENTANA_VENCIDA = 'la ventana de la ronda ya vencio';

/** Cuantas rondas pedia el patron, cuando la separacion minima obligo a bajar. */
function recorteDelPatron(fila: SlotRow): number | null {
  const { requested_count: pedidas, planned_count: programadas } = fila;
  if (pedidas === null || programadas === null || programadas >= pedidas) return null;
  return pedidas;
}

/**
 * Plan del dia: que rondas corresponden y en que ventana, sin escribir nada.
 *
 * El calculo de horarios ocurre entero en SQL, y eso es deliberado.
 *
 * El turno se guarda como hora local ('22:00'..'06:00') y el instante real
 * depende de la zona horaria DEL RECINTO (sites.timezone), que puede diferir del
 * servidor, del navegador del supervisor y del telefono del guardia. Hacerlo en
 * JavaScript exigiria convertir esa hora local a UTC, y la unica forma de
 * hacerlo sin la base de datos de husos horarios es aplicar un offset fijo
 * (-04:00). Ese offset esta MAL la mitad del año: con horario de verano el turno
 * de las 22:00 quedaria agendado a las 21:00 o a las 23:00 reales. En Chile
 * ademas las fechas del cambio de hora se mueven por decreto, asi que ni
 * siquiera son estables entre años; una tabla de offsets en el codigo envejece
 * sola. `timestamp AT TIME ZONE 'America/Santiago'` resuelve el offset que regia
 * ESE dia usando la tzdata del motor, que se actualiza con el sistema.
 *
 * Del mismo orden es el cruce de medianoche: el `+ INTERVAL '1 day'` se aplica
 * al timestamp SIN zona, antes de convertir, para que signifique "las 06:00 del
 * dia calendario siguiente" y no "24 horas despues". En la noche del cambio de
 * hora eso son 23 o 25 horas reales, que es exactamente lo que trabaja el
 * guardia: el turno se ancla a las horas del reloj de la pared, no a una
 * duracion fija.
 *
 * Consecuencia buscada: la ronda de las 02:00 del turno del viernes pertenece al
 * service_date del VIERNES aunque ocurra el sabado. El turno es el contenedor.
 */
const SQL_PLAN = `
  WITH turno AS (
    SELECT
      a.tenant_id,
      a.id                                   AS assignment_id,
      a.guard_id,
      (u.given_name || ' ' || u.family_name) AS guard_name,
      a.status                               AS assignment_status,
      a.has_manual_patrols,
      u.is_active                            AS guard_active,
      s.id                                   AS shift_id,
      s.name                                 AS shift_name,
      s.is_active                            AS shift_active,
      s.site_id,
      si.name                                AS site_name,
      si.timezone,
      (EXTRACT(DOW FROM $1::date)::smallint = ANY (s.weekdays)) AS weekday_ok,
      (($1::date + s.starts_at) AT TIME ZONE si.timezone) AS shift_start,
      ((($1::date + s.ends_at)
        + CASE WHEN s.ends_at <= s.starts_at THEN INTERVAL '1 day' ELSE INTERVAL '0 day' END
       ) AT TIME ZONE si.timezone) AS shift_end
    FROM shift_assignments a
    JOIN shifts s ON s.tenant_id = a.tenant_id AND s.id = a.shift_id
    JOIN sites si ON si.tenant_id = s.tenant_id AND si.id = s.site_id
    JOIN users u  ON u.id = a.guard_id
    WHERE a.service_date = $1::date
      AND ($2::uuid IS NULL OR s.site_id = $2::uuid)
      AND ($3::uuid IS NULL OR EXISTS (
            SELECT 1 FROM supervisor_sites ss
            WHERE ss.site_id = s.site_id AND ss.supervisor_id = $3::uuid))
  ),
  patron AS (
    SELECT
      t.*,
      p.route_id,
      r.name       AS route_name,
      r.order_mode,
      p.patrols_per_shift::int AS requested_count,
      -- Si el turno no da para las rondas pedidas respetando la separacion
      -- minima, MANDA la separacion y se generan las que caben. Programar 12
      -- rondas de 40 minutos en un turno que necesita 45 no las hace posibles:
      -- las inventa, y el guardia arranca la noche con incumplimiento asegurado.
      CASE
        WHEN p.min_gap_minutes IS NULL OR p.min_gap_minutes <= 0 THEN p.patrols_per_shift::int
        ELSE LEAST(
          p.patrols_per_shift::int,
          GREATEST(1, FLOOR(
            EXTRACT(EPOCH FROM (t.shift_end - t.shift_start)) / 60.0 / p.min_gap_minutes
          )::int)
        )
      END AS planned_count,
      CASE
        WHEN t.has_manual_patrols            THEN 'el turno ya tiene rondas programadas manualmente'
        WHEN NOT t.guard_active              THEN 'el guardia está inactivo'
        WHEN NOT t.shift_active              THEN 'el turno esta inactivo'
        WHEN t.assignment_status = 'ausente' THEN 'el guardia esta marcado ausente'
        WHEN NOT t.weekday_ok                THEN 'la fecha no esta en la recurrencia del turno'
        WHEN p.shift_id IS NULL              THEN 'el turno no tiene patron de rondas activo'
        WHEN r.id IS NULL                    THEN 'la ruta del patron esta inactiva'
        WHEN (
          SELECT count(*) FROM route_checkpoints rc
          WHERE rc.tenant_id = t.tenant_id AND rc.route_id = p.route_id
        ) < 2                                THEN 'la ruta no tiene una secuencia valida de puntos'
      END AS skip_reason
    FROM turno t
    LEFT JOIN shift_patterns p
      ON p.tenant_id = t.tenant_id AND p.shift_id = t.shift_id AND p.is_active
    LEFT JOIN routes r
      ON r.tenant_id = p.tenant_id AND r.id = p.route_id AND r.is_active
  ),
  slot AS (
    SELECT
      pt.*,
      g.seq::int AS seq,
      (pt.shift_start + (pt.shift_end - pt.shift_start) * (g.seq - 1) / pt.planned_count)
        AS window_start,
      (pt.shift_start + (pt.shift_end - pt.shift_start) * g.seq / pt.planned_count)
        AS window_end
    FROM patron pt
    -- LEFT: el turno descartado igual devuelve su fila, con el motivo. Un
    -- "no se genero nada" sin explicacion es lo que hace que nadie confie en
    -- la programacion automatica.
    LEFT JOIN LATERAL generate_series(1, pt.planned_count) AS g(seq)
      ON pt.skip_reason IS NULL
  )
  SELECT
    sl.assignment_id, sl.guard_id, sl.guard_name,
    sl.shift_id, sl.shift_name,
    sl.site_id, sl.site_name, sl.timezone,
    sl.route_id, sl.route_name, sl.order_mode,
    sl.requested_count, sl.planned_count,
    sl.seq, sl.window_start, sl.window_end, sl.skip_reason,
    (sl.window_end IS NOT NULL AND sl.window_end <= now()) AS window_elapsed,
    EXISTS (
      SELECT 1 FROM patrols ex
      WHERE ex.shift_assignment_id = sl.assignment_id
        AND ex.route_id = sl.route_id
        AND ex.schedule_seq = sl.seq
    ) AS already_exists
  FROM slot sl
  ORDER BY sl.site_name, sl.shift_name, sl.guard_name, sl.route_name, sl.seq
`;

@Injectable()
export class SchedulingService {
  private readonly logger = new Logger(SchedulingService.name);

  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly supervisor: SupervisorService,
    private readonly rules: RulesService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Lo que la interfaz muestra antes de confirmar. No escribe nada y consulta
   * exactamente el mismo plan que usa generateForDate: si difirieran, el
   * supervisor confirmaria una cosa y ocurriria otra.
   */
  async previewDay(siteId: string, serviceDate: string, supervisorId: string) {
    await this.supervisor.ensureAssignedSite(siteId, supervisorId);
    const filas = await this.planificar(serviceDate, siteId, supervisorId);

    const planned = filas
      .filter((f) => f.skip_reason === null)
      .map((f) => ({
        assignmentId: f.assignment_id,
        guardId: f.guard_id,
        guardName: f.guard_name,
        shiftId: f.shift_id,
        shiftName: f.shift_name,
        routeId: f.route_id,
        routeName: f.route_name,
        sequence: f.seq,
        ofTotal: f.planned_count,
        windowStart: f.window_start,
        windowEnd: f.window_end,
        alreadyExists: f.already_exists,
        windowElapsed: f.window_elapsed,
        // Cuando la separacion minima recorto las rondas del patron, se dice.
        adjustedFromRequested: recorteDelPatron(f),
      }));

    const skipped = filas
      .filter((f) => f.skip_reason !== null)
      .map((f) => ({
        assignmentId: f.assignment_id,
        shiftId: f.shift_id,
        shiftName: f.shift_name,
        guardName: f.guard_name,
        reason: f.skip_reason,
      }));

    return {
      siteId,
      serviceDate,
      timezone: filas[0]?.timezone ?? null,
      planned,
      skipped,
      totals: {
        toGenerate: planned.filter((p) => !p.alreadyExists && !p.windowElapsed).length,
        alreadyExisting: planned.filter((p) => p.alreadyExists).length,
        elapsed: planned.filter((p) => !p.alreadyExists && p.windowElapsed).length,
        skipped: skipped.length,
      },
    };
  }

  /**
   * Crea las rondas pendientes del dia segun los patrones de cada turno.
   *
   * Es IDEMPOTENTE: correrlo dos veces no duplica. El chequeo previo
   * (already_exists) evita el trabajo, pero quien garantiza la propiedad es el
   * indice unico patrols_generated_slot_idx mas el ON CONFLICT DO NOTHING —
   * entre la consulta y el INSERT cabe otra corrida simultanea, y ahi el
   * chequeo previo solo no alcanza.
   */
  async schedulePatrols(shiftId: string, supervisorId: string, input: CalendarPatrolsDto) {
    const manager = this.tenantContext.manager;
    const [shift] = await manager.query<Array<{ site_id: string; shift_start: Date; shift_end: Date; fixed_start: Date | null }>>(
      `SELECT s.site_id, ($2::date + s.starts_at) AT TIME ZONE si.timezone AS shift_start,
        ($2::date + s.ends_at + CASE WHEN s.ends_at<=s.starts_at THEN interval '1 day' ELSE interval '0' END)
          AT TIME ZONE si.timezone AS shift_end,
        ($2::date + $3::time + CASE WHEN s.ends_at<=s.starts_at AND $3::time<s.starts_at
          THEN interval '1 day' ELSE interval '0' END) AT TIME ZONE si.timezone AS fixed_start
       FROM shifts s JOIN sites si ON si.id=s.site_id
       WHERE s.id=$1 AND s.is_active AND si.is_active AND EXTRACT(dow FROM $2::date)::int=ANY(s.weekdays)`,
      [shiftId, input.serviceDate, input.startsAt ?? null],
    );
    if (!shift) throw new NotFoundException('El turno no está disponible para esa fecha.');
    await this.supervisor.ensureAssignedSite(shift.site_id, supervisorId);
    const [route] = await manager.query<Array<{ order_mode: RouteOrderMode }>>(
      'SELECT order_mode FROM routes WHERE id=$1 AND site_id=$2 AND is_active AND NOT is_free_roam',
      [input.routeId, shift.site_id],
    );
    if (!route) throw new NotFoundException('La ruta no está activa en este recinto.');
    const [guard] = await manager.query<Array<{ id: string }>>(
      `SELECT u.id FROM users u JOIN memberships m ON m.user_id=u.id
       JOIN guard_sites gs ON gs.tenant_id=m.tenant_id AND gs.guard_id=u.id
       WHERE u.id=$1 AND u.is_active AND m.role_key='GUARDIA' AND gs.site_id=$2`, [input.guardId, shift.site_id]);
    if (!guard) throw new NotFoundException('El guardia no está activo en este recinto.');

    const windows = calendarWindows(shift.shift_start, shift.shift_end, shift.fixed_start, input);
    await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [input.guardId]);
    let [assignment] = await manager.query<Array<{ id: string; status: string }>>(
      `SELECT id,status FROM shift_assignments WHERE shift_id=$1 AND guard_id=$2 AND service_date=$3 FOR UPDATE`,
      [shiftId, input.guardId, input.serviceDate],
    );
    if (!assignment) {
      const created = await this.supervisor.assignShift(shiftId, supervisorId, input);
      assignment = { id: created.id, status: 'asignado' };
    }
    if (!['asignado', 'en_curso'].includes(assignment.status)) throw new ConflictException('El turno ya fue cerrado.');
    const [previous] = await manager.query<Array<{ occupied: boolean }>>(
      'SELECT EXISTS(SELECT 1 FROM patrols WHERE shift_assignment_id=$1) AS occupied', [assignment.id]);
    if (previous?.occupied) throw new ConflictException('Ese turno ya tiene rondas programadas.');

    const points = (await this.secuenciasDeRuta([input.routeId])).get(input.routeId) ?? [];
    if (points.length < 2) throw new BadRequestException('La ruta necesita al menos dos puntos activos.');
    const rules = await this.rules.effective({ siteId: shift.site_id });
    const order = route.order_mode === 'fijo' && rules.randomizeRouteOrder ? 'aleatorio' : route.order_mode;
    await manager.query('UPDATE shift_assignments SET has_manual_patrols=true WHERE id=$1', [assignment.id]);
    for (const [index, window] of windows.entries()) {
      await manager.query(`INSERT INTO patrols(id,tenant_id,site_id,route_id,guard_id,scheduled_start_at,scheduled_end_at,
          expected_checkpoint_ids,shift_assignment_id,schedule_seq)
        VALUES($1,app_tenant_id(),$2,$3,$4,$5,$6,$7::jsonb,$8,$9)`,
      [randomUUID(), shift.site_id, input.routeId, input.guardId, window.start, window.end,
        JSON.stringify(this.supervisor.sortearOrden(points, order)), assignment.id, index+1]);
    }
    await this.audit.record({ actorId: supervisorId, actorLabel: 'SUPERVISOR',
      action: 'rondas.agendadas', entityType: 'shift_assignment', entityId: assignment.id,
      summary: `${windows.length} rondas agendadas en el calendario del turno.` });
    return { count: windows.length, windows };
  }

  async generateForDate(input: { serviceDate: string; siteId?: string }, ejecutor: Ejecutor) {
    const supervisorId = ejecutor.kind === 'supervisor' ? ejecutor.supervisorId : null;
    if (supervisorId && input.siteId) {
      // Con recinto explicito conviene el 403 antes que un plan vacio: "no
      // tienes este recinto" y "hoy no hay nada que generar" son distintos.
      await this.supervisor.ensureAssignedSite(input.siteId, supervisorId);
    }

    // Las reglas recurrentes se expanden ANTES de planificar: `planificar`
    // parte de `shift_assignments`, asi que una regla que todavia no se
    // materializo no existe para el generador. Es idempotente, asi que correr
    // la generacion dos veces el mismo dia no duplica turnos.
    const desdeRecurrencias = await this.expandirRecurrencias(
      input.serviceDate,
      input.siteId ?? null,
      supervisorId,
    );

    const filas = await this.planificar(input.serviceDate, input.siteId ?? null, supervisorId);
    const rutas = await this.secuenciasDeRuta(
      [...new Set(filas.filter((f) => f.route_id !== null).map((f) => f.route_id as string))],
    );
    const reglas = await this.rules.effective();

    let generated = 0;
    const motivos = new Map<string, number>();
    const omitir = (motivo: string) => motivos.set(motivo, (motivos.get(motivo) ?? 0) + 1);

    for (const fila of filas) {
      if (fila.skip_reason !== null) {
        omitir(fila.skip_reason);
        continue;
      }
      if (fila.already_exists) {
        omitir(YA_GENERADA);
        continue;
      }
      // Una ronda cuya ventana ya cerro nace incumplida y ensucia la estadistica
      // del recinto sin que nadie haya podido hacer nada.
      if (fila.window_elapsed) {
        omitir(VENTANA_VENCIDA);
        continue;
      }

      const routeId = fila.route_id;
      const puntos = routeId === null ? [] : (rutas.get(routeId) ?? []);
      if (routeId === null || puntos.length < 2 || !fila.window_start || !fila.window_end) {
        omitir('la ruta no tiene una secuencia valida de puntos');
        continue;
      }

      // Mismo criterio que supervisor.createPatrol: la regla del tenant fuerza
      // el sorteo sobre rutas 'fijo' y el modo de la ruta refina. El sorteo se
      // hace POR RONDA: cuatro rondas de la misma noche con el mismo orden
      // serian tan predecibles como una sola.
      let modo: RouteOrderMode = fila.order_mode ?? 'fijo';
      if (modo === 'fijo' && reglas.randomizeRouteOrder) modo = 'aleatorio';
      const orden = this.supervisor.sortearOrden(puntos, modo);

      const insertada = await this.tenantContext.manager.query<Array<{ id: string }>>(
        `INSERT INTO patrols (
           id, tenant_id, site_id, route_id, guard_id,
           scheduled_start_at, scheduled_end_at, expected_checkpoint_ids,
           shift_assignment_id, schedule_seq
         ) SELECT $1, app_tenant_id(), $2, $3, $4, $5, $6, $7::jsonb, id, $9
           FROM shift_assignments WHERE id=$8 AND NOT has_manual_patrols FOR UPDATE
         ON CONFLICT (tenant_id, shift_assignment_id, route_id, schedule_seq)
           WHERE schedule_seq IS NOT NULL
         DO NOTHING
         RETURNING id`,
        [
          randomUUID(),
          fila.site_id,
          routeId,
          fila.guard_id,
          fila.window_start,
          fila.window_end,
          JSON.stringify(orden),
          fila.assignment_id,
          fila.seq,
        ],
      );

      if (insertada.length) generated += 1;
      else omitir(YA_GENERADA);
    }

    const skipped = [...motivos.values()].reduce((total, n) => total + n, 0);
    const corridas = await this.tenantContext.manager.query<Array<{ id: string; ran_at: Date }>>(
      `INSERT INTO schedule_runs (tenant_id, site_id, service_date, generated, skipped, ran_by)
       VALUES (app_tenant_id(), $1, $2::date, $3, $4, $5)
       RETURNING id, ran_at`,
      [input.siteId ?? null, input.serviceDate, generated, skipped, supervisorId],
    );

    if (supervisorId) await this.registrarAuditoria(supervisorId, input, generated, skipped);

    // Sin nombres ni identificadores de personas en el log (ver CLAUDE.md).
    this.logger.log(
      JSON.stringify({
        event: 'rondas_generadas',
        service_date: input.serviceDate,
        generated,
        skipped,
      }),
    );

    return {
      runId: corridas[0]?.id ?? null,
      ranAt: corridas[0]?.ran_at ?? null,
      serviceDate: input.serviceDate,
      siteId: input.siteId ?? null,
      generated,
      skipped,
      skippedByReason: Object.fromEntries(motivos),
      // Cuantos turnos salieron de una regla recurrente y no de una carga
      // manual. Va en la respuesta para que el panel pueda decir "3 de estos 8
      // los puso la regla de los martes" en vez de un total mudo.
      assignmentsFromRecurrences: desdeRecurrencias,
    };
  }

  // ------------------------------------------------------- patrones (#132)

  async listPatterns(shiftId: string, supervisorId: string) {
    await this.ensureShiftAssigned(shiftId, supervisorId);
    const rows = await this.tenantContext.manager.query<Array<{
      route_id: string;
      route_name: string;
      patrols_per_shift: number;
      min_gap_minutes: number;
      is_active: boolean;
    }>>(
      `SELECT p.route_id, r.name AS route_name, p.patrols_per_shift,
              p.min_gap_minutes, p.is_active
       FROM shift_patterns p
       JOIN routes r ON r.tenant_id = p.tenant_id AND r.id = p.route_id
       WHERE p.shift_id = $1
       ORDER BY r.name`,
      [shiftId],
    );
    return rows.map((p) => ({
      routeId: p.route_id,
      routeName: p.route_name,
      patrolsPerShift: p.patrols_per_shift,
      minGapMinutes: p.min_gap_minutes,
      isActive: p.is_active,
    }));
  }

  /** Reemplaza el set completo de patrones del turno. */
  async replacePatterns(shiftId: string, supervisorId: string, input: ReplaceShiftPatternsDto) {
    const siteId = await this.ensureShiftAssigned(shiftId, supervisorId);

    const rutas = input.patterns.map((p) => p.routeId);
    if (new Set(rutas).size !== rutas.length) {
      throw new BadRequestException('Una ruta no puede repetirse en el patron del turno');
    }

    await this.tenantContext.manager.query(`DELETE FROM shift_patterns WHERE shift_id = $1`, [
      shiftId,
    ]);
    for (const patron of input.patterns) {
      const insertado = await this.tenantContext.manager.query<Array<{ route_id: string }>>(
        `INSERT INTO shift_patterns (
           tenant_id, shift_id, route_id, patrols_per_shift, min_gap_minutes, is_active
         )
         SELECT app_tenant_id(), $1, r.id, $3, $4, $5
         FROM routes r
         -- Un recorrido libre es por definicion lo NO planificado: programarlo
         -- seria una ronda asignada sin puntos que marcar.
         WHERE r.id = $2 AND r.site_id = $6 AND NOT r.is_free_roam
         RETURNING route_id`,
        [
          shiftId,
          patron.routeId,
          patron.patrolsPerShift,
          patron.minGapMinutes,
          patron.isActive ?? true,
          siteId,
        ],
      );
      if (!insertado.length) {
        // Una ruta de OTRO recinto programada en este turno mandaria al guardia
        // a puntos que no existen donde esta. La transaccion del request se
        // revierte completa.
        throw new BadRequestException(
          `La ruta ${patron.routeId} no pertenece al recinto de este turno`,
        );
      }
    }
    return this.listPatterns(shiftId, supervisorId);
  }

  // ------------------------------------------------------------- internos

  private planificar(serviceDate: string, siteId: string | null, supervisorId: string | null) {
    return this.tenantContext.manager.query<SlotRow[]>(SQL_PLAN, [
      serviceDate,
      siteId,
      supervisorId,
    ]);
  }

  /**
   * Materializa las reglas recurrentes que aplican a esa fecha.
   *
   * Devuelve cuantas asignaciones NUEVAS creo. Las que ya existian —porque el
   * supervisor las cargo a mano o porque ya se expandio antes— no se tocan: la
   * decision manual gana sobre la automatica.
   */
  private async expandirRecurrencias(
    serviceDate: string,
    siteId: string | null,
    supervisorId: string | null,
  ): Promise<number> {
    const creadas = await this.tenantContext.manager.query<Array<{ id: string }>>(
      SQL_EXPANDIR_RECURRENCIAS,
      [serviceDate, siteId, supervisorId],
    );
    if (creadas.length > 0) {
      this.logger.log(
        JSON.stringify({
          event: 'recurrencias_expandidas',
          service_date: serviceDate,
          asignaciones_creadas: creadas.length,
        }),
      );
    }
    return creadas.length;
  }


  // ------------------------------------------------- reglas recurrentes (#—)

  /**
   * Crea la regla "este guardia, este turno, estos dias".
   *
   * NO materializa nada aca: las asignaciones se crean al generar las rondas
   * del dia. Expandir un año de turnos al crear la regla llenaria la tabla de
   * filas que nadie pidio, y cambiar la regla obligaria a limpiarlas.
   */
  async crearRecurrencia(shiftId: string, supervisorId: string, input: CrearRecurrenciaDto) {
    await this.ensureShiftAssigned(shiftId, supervisorId);

    const filas = await this.tenantContext.manager.query<Array<{ id: string }>>(
      `INSERT INTO shift_recurrences
         (tenant_id, shift_id, guard_id, weekdays, starts_on, ends_on)
       VALUES (app_tenant_id(), $1, $2, $3::smallint[], $4::date, $5::date)
       RETURNING id`,
      [shiftId, input.guardId, input.weekdays, input.startsOn, input.endsOn ?? null],
    ).catch((error: unknown) => {
      // El indice parcial `shift_recurrences_una_activa` es el que impide dos
      // reglas vivas para el mismo guardia y turno. Se traduce a un mensaje
      // util en vez de un 500 con jerga de PostgreSQL.
      if (
        error instanceof QueryFailedError &&
        (error.driverError as { code?: string } | undefined)?.code === '23505'
      ) {
        throw new ConflictException(
          'Ese guardia ya tiene una asignación recurrente activa en este turno. ' +
            'Dala de baja antes de crear otra.',
        );
      }
      throw error;
    });

    await this.registrarAuditoriaRecurrencia(
      supervisorId, filas[0]?.id ?? null, 'recurrencia.creada',
      `Asignación recurrente creada: días ${input.weekdays.join(', ')} desde ${input.startsOn}`,
    );
    return { id: filas[0]?.id ?? null };
  }

  /** Las reglas de un turno, activas primero. */
  async listarRecurrencias(shiftId: string, supervisorId: string) {
    await this.ensureShiftAssigned(shiftId, supervisorId);
    const filas = await this.tenantContext.manager.query<Array<{
      id: string; guard_id: string; guard_name: string; weekdays: number[];
      starts_on: string; ends_on: string | null; is_active: boolean; asignaciones: string;
    }>>(
      `SELECT r.id, r.guard_id,
              (u.given_name || ' ' || u.family_name) AS guard_name,
              r.weekdays, r.starts_on, r.ends_on, r.is_active,
              (SELECT count(*) FROM shift_assignments a WHERE a.recurrence_id = r.id) AS asignaciones
       FROM shift_recurrences r
       JOIN users u ON u.id = r.guard_id
       WHERE r.shift_id = $1
       ORDER BY r.is_active DESC, r.starts_on DESC`,
      [shiftId],
    );
    return filas.map((f) => ({
      id: f.id,
      guardId: f.guard_id,
      guardName: f.guard_name,
      weekdays: f.weekdays,
      startsOn: f.starts_on,
      endsOn: f.ends_on,
      isActive: f.is_active,
      /** Turnos ya materializados por esta regla. */
      assignmentsCreated: Number(f.asignaciones),
    }));
  }

  /**
   * Da de baja o reactiva una regla.
   *
   * Dar de baja NO borra los turnos ya materializados: los que estan en el
   * calendario se trabajaron o se van a trabajar, y hacerlos desaparecer
   * dejaria rondas colgando de un turno inexistente. Deja de crear nuevos.
   */
  async cambiarActivaRecurrencia(recurrenceId: string, supervisorId: string, activa: boolean) {
    const filas = await this.tenantContext.manager.query<Array<{ id: string; shift_id: string }>>(
      `UPDATE shift_recurrences r
       SET is_active = $2, updated_at = now()
       WHERE r.id = $1
         AND EXISTS (
           SELECT 1 FROM shifts s
           JOIN supervisor_sites ss ON ss.site_id = s.site_id
           WHERE s.id = r.shift_id AND ss.supervisor_id = $3
         )
       RETURNING r.id, r.shift_id`,
      [recurrenceId, activa, supervisorId],
    );
    if (!filas[0]) {
      throw new NotFoundException('No encontramos esa asignación recurrente en tus recintos');
    }
    await this.registrarAuditoriaRecurrencia(
      supervisorId, recurrenceId,
      activa ? 'recurrencia.reactivada' : 'recurrencia.dada_de_baja',
      activa ? 'Asignación recurrente reactivada' : 'Asignación recurrente dada de baja',
    );
    return { id: filas[0].id, isActive: activa };
  }

  private async registrarAuditoriaRecurrencia(
    supervisorId: string, recurrenceId: string | null, accion: string, resumen: string,
  ) {
    const actores = await this.tenantContext.manager.query<Array<{ label: string }>>(
      `SELECT (given_name || ' ' || family_name) AS label FROM users WHERE id = $1`,
      [supervisorId],
    );
    await this.audit.record({
      actorId: supervisorId,
      actorLabel: actores[0]?.label ?? 'Supervisor',
      action: accion,
      entityType: 'shift_recurrence',
      entityId: recurrenceId ?? undefined,
      summary: resumen,
    });
  }

  /** Snapshot de puntos por ruta, en el orden de la secuencia definida. */
  private async secuenciasDeRuta(routeIds: string[]): Promise<Map<string, PuntoSnapshot[]>> {
    const porRuta = new Map<string, PuntoSnapshot[]>();
    if (!routeIds.length) return porRuta;

    const rows = await this.tenantContext.manager.query<
      Array<PuntoSnapshot & { route_id: string }>
    >(
      `SELECT route_id, checkpoint_id, is_closing_point, is_anchor
       FROM route_checkpoints
       WHERE route_id = ANY($1::uuid[])
       ORDER BY route_id, position`,
      [routeIds],
    );
    for (const row of rows) {
      const lista = porRuta.get(row.route_id) ?? [];
      lista.push({
        checkpoint_id: row.checkpoint_id,
        is_closing_point: row.is_closing_point,
        is_anchor: row.is_anchor,
      });
      porRuta.set(row.route_id, lista);
    }
    return porRuta;
  }

  /** El turno pertenece a un recinto y el supervisor solo maneja los suyos. */
  private async ensureShiftAssigned(shiftId: string, supervisorId: string): Promise<string> {
    const turnos = await this.tenantContext.manager.query<Array<{ site_id: string }>>(
      `SELECT site_id FROM shifts WHERE id = $1`,
      [shiftId],
    );
    const turno = turnos[0];
    if (!turno) throw new NotFoundException('El turno no existe');
    await this.supervisor.ensureAssignedSite(turno.site_id, supervisorId);
    return turno.site_id;
  }

  private async registrarAuditoria(
    supervisorId: string,
    input: { serviceDate: string; siteId?: string },
    generated: number,
    skipped: number,
  ) {
    const actores = await this.tenantContext.manager.query<Array<{ label: string }>>(
      `SELECT (given_name || ' ' || family_name) AS label FROM users WHERE id = $1`,
      [supervisorId],
    );
    await this.audit.record({
      actorId: supervisorId,
      actorLabel: actores[0]?.label ?? 'SUPERVISOR',
      action: 'rondas.generadas',
      entityType: 'schedule_run',
      entityId: input.siteId,
      summary: `${input.serviceDate}: ${generated} generadas, ${skipped} omitidas`,
    });
  }
}


export function calendarWindows(shiftStart: Date, shiftEnd: Date, fixedStart: Date | null,
  input: Pick<CalendarPatrolsDto, 'mode' | 'durationMinutes'>, now = Date.now()) {
  const minute = 60_000;
  const first = Math.max(shiftStart.getTime(), Math.ceil(now / minute) * minute);
  const end = shiftEnd.getTime();
  const duration = input.durationMinutes * minute;
  if (input.mode === 'fixed') {
    const start = fixedStart?.getTime() ?? NaN;
    if (!Number.isFinite(start) || start < first || start + duration > end) {
      throw new BadRequestException('El horario debe estar en el futuro y dentro del turno elegido.');
    }
    return [{ start: new Date(start), end: new Date(start + duration) }];
  }
  const quarters = Math.floor((end - first) / 4 / minute);
  const slack = quarters - input.durationMinutes;
  if (slack <= 0) throw new BadRequestException('El tiempo restante del turno no permite sortear cuatro rondas de esa duración.');
  return Array.from({ length: 4 }, (_, index) => {
    const start = first + (index * quarters + randomInt(slack + 1)) * minute;
    return { start: new Date(start), end: new Date(start + duration) };
  });
}
