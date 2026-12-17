import { CommittedConflictException } from '../database/tenant-context/committed-conflict.exception';
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { PatrolRules, ScanAnomaly } from '@sentrycore/shared';
import { plainToInstance, type ClassConstructor } from 'class-transformer';
import { validate, type ValidationError } from 'class-validator';

import { VisitsService } from '../visits/visits.service';
import { RegisterVisitDto, ExitVisitDto } from '../visits/visits.dto';
import { TenantContextService } from '../database/tenant-context/tenant-context.service';
import { CreateScanDto } from '../guard/dto/create-scan.dto';
import { ReportEventDto } from '../guard/dto/report-event.dto';
import { GuardService } from '../guard/guard.service';
import { RulesService } from '../rules/rules.service';
import { instanteConfiable, type MedicionDeReloj } from './device-clock';
import { esRondaCerrada, evaluarEscaneoAtrasado } from './late-scan.policy';
import {
  EscaneoAtrasadoError,
  SyncConflictsService,
  type DatosDeAtraso,
} from './sync-conflicts.service';
import type { PushBatchDto, SyncOperationDto, SyncOperationKind } from './dto/push-batch.dto';

export type SyncOperationStatus = 'aplicado' | 'duplicado' | 'rechazado';

export interface SyncOperationResult {
  anomalies?: ScanAnomaly[];
  clientId: string;
  status: SyncOperationStatus;
  reason?: string;
  serverId?: string;
  checkpointId?: string;
  /** Marca atrasada que quedo guardada, cuando la ronda ya estaba cerrada (#73). */
  lateScanId?: string;
  patrolClosed?: boolean;
}

interface Veredicto {
  anomalies?: ScanAnomaly[];
  status: SyncOperationStatus;
  reason?: string;
  serverId?: string;
  checkpointId?: string;
  lateScanId?: string;
  patrolClosed?: boolean;
}

interface EntradaBitacora {
  veredicto: Veredicto;
  reintentarComo?: SyncOperationKind;
}

/** Lo que vale para TODO el lote: el reloj del equipo y las reglas del tenant. */
interface ContextoDeLote {
  readonly medicion: MedicionDeReloj | null;
  readonly reglas: PatrolRules;
}

/** Nombre fijo, nunca interpolado con datos del request. */
const SAVEPOINT = 'sync_op';

const MAX_REASON = 500;

// Motivos emitidos por VisitsService que también pueden existir en una bitácora
// anterior a la separación de sesiones en el teléfono compartido.
const OTRA_SESION = 'Este registro pendiente pertenece a otra sesión';
const RECHAZOS_DE_SESION = [
  OTRA_SESION,
  'No tienes acceso a este recinto',
];

function rechazoDeSesion(tipo: SyncOperationKind, motivo: string | null | undefined): boolean {
  return (tipo === 'visit' || tipo === 'visit-exit') && !!motivo && RECHAZOS_DE_SESION.includes(motivo);
}

@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);

  constructor(
    private readonly tenantContext: TenantContextService,
    private readonly guard: GuardService,
    private readonly rules: RulesService,
    private readonly conflicts: SyncConflictsService,
    private readonly visits?: VisitsService,
  ) {}

  /**
   * Sincronizacion en lote de lo que el dispositivo acumulo sin señal (#14).
   *
   * El requisito central: UNA operacion invalida no puede tumbar el lote. El
   * guardia no pierde 40 escaneos porque uno venia mal, asi que cada operacion
   * se procesa aislada y devuelve su propio veredicto.
   *
   * No reimplementa el escaneo ni el evento: delega en GuardService, que es
   * donde viven las anomalias, el cierre de ronda y las alertas.
   *
   * Reloj y conflictos (#73): el desfase del reloj se mide UNA vez por lote —es
   * del equipo, no de cada operacion— y el escaneo que llega sobre una ronda ya
   * cerrada se guarda como marca atrasada en vez de perderse.
   */
  async pushBatch(guardId: string, input: PushBatchDto) {
    // El limite es una regla de la empresa, no un numero de este archivo.
    const rules = await this.rules.effective();
    if (input.operations.length > rules.syncMaxBatchSize) {
      throw new PayloadTooLargeException(
        `El lote trae ${input.operations.length} operaciones y el maximo configurado ` +
          `para tu empresa es ${rules.syncMaxBatchSize}. Divide la cola en lotes mas ` +
          'chicos y reenviala: no se perdio ninguna operacion.',
      );
    }

    const contexto: ContextoDeLote = {
      reglas: rules,
      medicion: await this.medirReloj(guardId, input, rules),
    };

    // Una sola lectura para todo el lote. Solo los rechazos de sesión antiguos
    // de visitas del mismo tipo vuelven a pasar por la autorización normal.
    const vistas = await this.leerBitacora(
      guardId,
      input.operations.map((operacion) => operacion.clientId),
    );

    const resultados: SyncOperationResult[] = [];
    const reenviadas: string[] = [];

    // Secuencial a proposito. Todo el request comparte UNA transaccion y UNA
    // conexion (TenantContextInterceptor), donde los SAVEPOINT solo tienen
    // sentido en serie; y ademas el orden importa: el escaneo del punto de
    // cierre cierra la ronda con lo que ya quedo escrito.
    for (const original of input.operations) {
      const { expectedActorId, expectedTenantId, ...payload } = original.payload;
      const conAutor = expectedActorId !== undefined || expectedTenantId !== undefined;
      // Confirmar el autor incluso antes de reconocer un clientId repetido.
      // Un evento antiguo sin ronda caería en la última ronda del relevo.
      // La hora del teléfono no prueba qué guardia lo registró.
      if ((conAutor && (expectedActorId !== guardId || !expectedTenantId
          || expectedTenantId !== this.tenantContext.tenantId))
          || (!conAutor && original.type === 'event' && !original.patrolId && !payload.patrolId)) {
        resultados.push({ clientId: original.clientId, status: 'rechazado', reason: OTRA_SESION });
        continue;
      }
      // Los DTO de guardia siguen siendo los de envío directo. Las visitas
      // validan también ambos identificadores en VisitsService.
      const operacion = original.type === 'scan' || original.type === 'event'
        ? { ...original, payload } : original;
      const previa = vistas.get(operacion.clientId);
      if (previa && previa.reintentarComo !== operacion.type) {
        reenviadas.push(operacion.clientId);
        resultados.push({ clientId: operacion.clientId, ...this.respuestaDeReenvio(previa.veredicto) });
        continue;
      }

      const veredicto = await this.procesar(guardId, operacion, contexto);
      // Un client_id repetido DENTRO del mismo lote se responde igual que un
      // reenvio: la cola del dispositivo puede traer duplicados propios.
      vistas.set(operacion.clientId, { veredicto });
      resultados.push({ clientId: operacion.clientId, ...veredicto });
    }

    if (reenviadas.length) {
      // Tambien aislado: un contador de observabilidad no puede tumbar la
      // transaccion cuando el trabajo del guardia ya esta escrito.
      const conteo = await this.enSavepoint(() => this.contarReenvios(guardId, reenviadas));
      if (!conteo.ok) {
        this.logger.warn(JSON.stringify({ event: 'sync_conteo_reenvios_fallo' }));
      }
    }

    return {
      received: input.operations.length,
      summary: {
        aplicado: resultados.filter((r) => r.status === 'aplicado').length,
        duplicado: resultados.filter((r) => r.status === 'duplicado').length,
        rechazado: resultados.filter((r) => r.status === 'rechazado').length,
      },
      results: resultados,
      // Que la app sepa que su reloj esta corrido, y lo diga: la correccion la
      // hace el sistema igual, pero un telefono con la hora mala hay que
      // arreglarlo, no compensarlo para siempre.
      clock: contexto.medicion
        ? {
            offsetMs: contexto.medicion.offsetMs,
            toleranceMs: contexto.medicion.toleranciaMs,
            skewed: contexto.medicion.desfasado,
          }
        : null,
    };
  }

  /**
   * Observabilidad de la sincronizacion (#14). El dato que el supervisor no
   * tiene hoy es el TIEMPO SIN SEÑAL: sale de la diferencia entre la hora en que
   * el dispositivo encolo y la hora en que el servidor recibio.
   */
  async syncStatus(guardId: string) {
    const filas = await this.tenantContext.manager.query<
      Array<{
        aplicadas: number;
        duplicadas: number;
        rechazadas: number;
        reenvios: number;
        gap_max_s: number | null;
        gap_prom_s: number | null;
        ultima_sync: Date | null;
      }>
    >(
      `SELECT
         count(*) FILTER (WHERE status = 'aplicado')::int AS aplicadas,
         count(*) FILTER (WHERE status = 'duplicado')::int AS duplicadas,
         count(*) FILTER (WHERE status = 'rechazado')::int AS rechazadas,
         coalesce(sum(attempts - 1), 0)::int AS reenvios,
         -- Un telefono con el reloj adelantado daria una brecha negativa, que
         -- como "tiempo sin señal" no significa nada; el desfase ya se marca
         -- como anomalia en el escaneo.
         max(GREATEST(0, EXTRACT(EPOCH FROM (synced_at_server - queued_at_device))))::int
           AS gap_max_s,
         avg(GREATEST(0, EXTRACT(EPOCH FROM (synced_at_server - queued_at_device))))::int
           AS gap_prom_s,
         -- Fuera de la ventana: si el guardia lleva tres dias sin sincronizar,
         -- el dato que importa es justamente ese, y en 24h no aparece.
         (SELECT max(synced_at_server) FROM sync_operations WHERE guard_id = $1)
           AS ultima_sync
       FROM sync_operations
       WHERE guard_id = $1
         AND synced_at_server >= now() - interval '24 hours'`,
      [guardId],
    );

    // Agregacion sin GROUP BY: siempre devuelve exactamente una fila.
    const fila = filas[0]!;

    /*
     * Lo que el guardia de verdad tiene en el servidor, venga por donde venga.
     *
     * El contador de arriba mide OPERACIONES DE LA COLA offline — y un escaneo
     * directo, con señal, no pasa por la cola. El panel del telefono convertia
     * ese numero en la frase "El servidor todavia no tiene registros tuyos", y
     * la frase era mentira: se mostro con dos escaneos aceptados en la base,
     * confundio al guardia en terreno y desvio un diagnostico entero. Un
     * contador que dice "registros" tiene que contar registros.
     */
    const registros = await this.tenantContext.manager.query<Array<{
      escaneos: number;
      eventos: number;
      ultimo: Date | null;
    }>>(
      `SELECT
         (SELECT count(*)::int FROM scans
           WHERE guard_id = $1
             AND scanned_at_server >= now() - interval '24 hours') AS escaneos,
         (SELECT count(*)::int FROM field_events
           WHERE guard_id = $1
             AND reported_at_server >= now() - interval '24 hours') AS eventos,
         GREATEST(
           (SELECT max(scanned_at_server) FROM scans WHERE guard_id = $1),
           (SELECT max(reported_at_server) FROM field_events WHERE guard_id = $1)
         ) AS ultimo`,
      [guardId],
    );
    const reales = registros[0]!;

    return {
      guardId,
      windowHours: 24,
      operations: {
        applied: fila.aplicadas,
        duplicated: fila.duplicadas,
        rejected: fila.rechazadas,
        retransmissions: fila.reenvios,
      },
      /** Escaneos y novedades REALES del guardia, por cola o directos. */
      records: {
        scans: reales.escaneos,
        events: reales.eventos,
        total: reales.escaneos + reales.eventos,
        lastReceivedAt: reales.ultimo,
      },
      lastSyncedAt: fila.ultima_sync,
      offlineGapSeconds: { max: fila.gap_max_s, avg: fila.gap_prom_s },
    };
  }

  /**
   * Estado del reloj del guardia, para que la app avise ANTES de la ronda (#73).
   */
  async clockStatus(guardId: string) {
    const rules = await this.rules.effective();
    return this.conflicts.estadoDelReloj(guardId, rules.clockSkewToleranceMin);
  }

  /**
   * Mide el reloj del equipo una vez por lote. Aislado: perder la medicion
   * degrada la observabilidad, no el trabajo del guardia.
   */
  private async medirReloj(
    guardId: string,
    input: PushBatchDto,
    reglas: PatrolRules,
  ): Promise<MedicionDeReloj | null> {
    if (!input.deviceTime) return null;
    const medicion = await this.enSavepoint(() =>
      this.conflicts.medirReloj(
        guardId,
        input.deviceTime,
        reglas.clockSkewToleranceMin,
        input.operations.length,
      ),
    );
    if (!medicion.ok) {
      this.logger.warn(JSON.stringify({ event: 'sync_medicion_reloj_fallo' }));
      return null;
    }
    return medicion.value;
  }

  private async procesar(
    guardId: string,
    operacion: SyncOperationDto,
    contexto: ContextoDeLote,
  ): Promise<Veredicto> {
    const ejecucion = await this.enSavepoint(() =>
      this.ejecutar(guardId, operacion, contexto).catch((error: unknown): Veredicto => {
        if (error instanceof CommittedConflictException) return { status: 'rechazado', reason: error.message };
        throw error;
      }),
    );
    const fallo = ejecucion.ok ? null : ejecucion.error;
    if (fallo instanceof HttpException && fallo.getStatus() >= 500) throw fallo;
    const codigo = (fallo as { code?: string } | null)?.code;
    if (codigo === '40P01' || codigo === '40001' || codigo === '55P03') {
      throw new ServiceUnavailableException('La sincronización se reintentará en unos instantes.');
    }
    let veredicto: Veredicto = ejecucion.ok
      ? ejecucion.value
      : { status: 'rechazado', reason: motivo(fallo) };

    // Si las cookies cambiaron durante el envío se mantiene el rechazo, pero
    // este turno no puede agotar la clave de idempotencia del titular.
    if (fallo instanceof ForbiddenException && rechazoDeSesion(operacion.type, veredicto.reason)) {
      return veredicto;
    }

    // La marca que llego con la ronda ya cerrada NO se pierde (#73). Va DESPUES
    // de soltar el savepoint por lo mismo que la bitacora: adentro, el rollback
    // de la operacion rechazada se llevaria tambien esta fila.
    if (fallo instanceof EscaneoAtrasadoError) {
      const lateScanId = await this.guardarAtrasado(fallo.datos, operacion.type);
      if (lateScanId) veredicto = { ...veredicto, lateScanId };
    }

    // El registro va DESPUES de soltar el savepoint: adentro, el rollback de la
    // operacion invalida se llevaria tambien la fila que explica su rechazo.
    const registro = await this.enSavepoint(() => this.registrar(guardId, operacion, veredicto));
    if (!registro.ok) {
      // La operacion ya se aplico; perder su fila de bitacora degrada la
      // observabilidad, no el trabajo del guardia. Sin datos de personas.
      this.logger.warn(JSON.stringify({ event: 'sync_bitacora_fallo', kind: operacion.type }));
    }
    return veredicto;
  }

  /**
   * Guarda la marca atrasada en su propio savepoint. Perder el anexo degrada la
   * revision del supervisor, no el resto del lote, asi que no puede tumbarlo.
   */
  private async guardarAtrasado(
    datos: DatosDeAtraso,
    kind: SyncOperationDto['type'],
  ): Promise<string | null> {
    const anexo = await this.enSavepoint(() => this.conflicts.registrarAtrasado(datos));
    if (!anexo.ok) {
      // Sin datos de personas: solo el tipo de operacion.
      this.logger.warn(JSON.stringify({ event: 'sync_atrasado_no_guardado', kind }));
      return null;
    }
    return anexo.value;
  }

  /**
   * Aisla una operacion del resto del lote.
   *
   * Sin el savepoint esto no funciona: un error de PostgreSQL aborta LA
   * transaccion completa del request y toda consulta posterior falla con 25P02.
   * Un try/catch de JavaScript no revive una transaccion abortada — atraparia el
   * error y perderia igual las otras 39 operaciones.
   */
  private async enSavepoint<T>(
    operacion: () => Promise<T>,
  ): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
    await this.tenantContext.manager.query(`SAVEPOINT ${SAVEPOINT}`);
    try {
      const value = await operacion();
      await this.tenantContext.manager.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
      return { ok: true, value };
    } catch (error) {
      await this.tenantContext.manager.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
      // Se libera para no apilar un savepoint por operacion en un lote de 200.
      await this.tenantContext.manager.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
      return { ok: false, error };
    }
  }

  private ejecutar(
    guardId: string,
    operacion: SyncOperationDto,
    contexto: ContextoDeLote,
  ): Promise<Veredicto> {
    if (operacion.type === 'visit' || operacion.type === 'visit-exit') return this.ejecutarVisita(guardId, operacion);
    return operacion.type === 'scan'
      ? this.ejecutarEscaneo(guardId, operacion, contexto)
      : this.ejecutarEvento(guardId, operacion);
  }

  private async ejecutarEscaneo(
    guardId: string,
    operacion: SyncOperationDto,
    contexto: ContextoDeLote,
  ): Promise<Veredicto> {
    if (!operacion.patrolId) {
      throw new BadRequestException('Una operacion de tipo scan necesita patrolId');
    }
    const payload = await this.validarPayload(CreateScanDto, {
      ...operacion.payload,
      clientScanId: this.claveDeIdempotencia(operacion, 'clientScanId'),
    });

    const replay = await this.verificarRondaCerrada(guardId, operacion.patrolId, payload, contexto);
    if (replay) return replay;

    const resultado = await this.guard.registerScan(operacion.patrolId, guardId, payload);

    // Reloj fuera de tolerancia: se MARCA en el escaneo, no se descarta. La
    // hora cruda del telefono se conserva; lo que se guarda es con cuanto hay
    // que corregirla al leer.
    const flags = new Set<ScanAnomaly>(resultado.anomalies ?? []);
    // La entrega del acuse puede fallar después del COMMIT. La hora del
    // reintento no debe alterar una lectura que ya se aceptó.
    if (!resultado.replay && contexto.medicion?.desfasado) {
      await this.conflicts.marcarRelojDesfasado(
        operacion.patrolId,
        payload.clientScanId,
        contexto.medicion.offsetMs,
      );
      flags.add('reloj_desfasado');
    }

    return {
      status: resultado.replay ? 'duplicado' : 'aplicado',
      ...(flags.size ? { anomalies: [...flags] } : {}),
      serverId: resultado.scanId ?? (await this.escaneoRegistrado(operacion.patrolId, payload.clientScanId))?.id,
      ...(resultado.checkpoint?.id ? { checkpointId: resultado.checkpoint.id } : {}),
      ...(resultado.patrol ? { patrolClosed: esRondaCerrada(resultado.patrol.status) } : {}),
    };
  }

  /**
   * Ronda ya cerrada: quien gana lo decide late-scan.policy.ts (#73).
   *
   * Un reenvío de una marca confirmada conserva su identificador aunque la
   * ronda ya esté cerrada. Si se cierra entre esta lectura y la escritura,
   * registerScan vuelve a comprobar el acuse bajo el bloqueo de la ronda.
   *
   * Si la ronda no existe o no es de este guardia, esto no decide nada: deja
   * que registerScan conteste su 404 y no duplica la semantica del error.
   */
  private async verificarRondaCerrada(
    guardId: string,
    patrolId: string,
    payload: CreateScanDto,
    contexto: ContextoDeLote,
  ): Promise<Veredicto | undefined> {
    const ronda = await this.conflicts.rondaDeLaOperacion(patrolId, guardId);
    if (!ronda || !esRondaCerrada(ronda.status)) return;
    const original = await this.escaneoRegistrado(patrolId, payload.clientScanId);
    if (original) {
      return { status: 'duplicado', serverId: original.id, checkpointId: original.checkpoint_id, patrolClosed: true,
        ...(original.anomalies?.length ? { anomalies: original.anomalies } : {}) };
    }
    const estado = ronda.status;

    // El instante que se compara es el CORREGIDO por el desfase del reloj: con
    // la hora cruda bastaria con atrasar el telefono para que todo escaneo
    // pareciera hecho a tiempo.
    const instante = instanteConfiable({
      deviceAt: payload.scannedAt,
      serverAt: ronda.serverNow,
      medicion: contexto.medicion,
    });

    const veredicto = evaluarEscaneoAtrasado(
      {
        status: estado,
        closedAt: ronda.closedAt,
        scheduledEndAt: ronda.scheduledEndAt,
      },
      instante.at,
      contexto.reglas.lateScanGraceMin,
    );

    throw new EscaneoAtrasadoError(veredicto, {
      patrolId,
      guardId,
      clientScanId: payload.clientScanId,
      tagUid: payload.uid.trim(),
      method: payload.method,
      patrolStatus: estado,
      clasificacion: veredicto.clasificacion,
      minutosDeAtraso: veredicto.minutosDeAtraso,
      graciaMin: contexto.reglas.lateScanGraceMin,
      scannedAtDevice: payload.scannedAt ?? null,
      scannedAtEffective: instante.at,
      fuenteDelInstante: instante.fuente,
      clockOffsetMs: contexto.medicion ? contexto.medicion.offsetMs : null,
      latitude: payload.latitude ?? null,
      longitude: payload.longitude ?? null,
      accuracyM: payload.accuracyM ?? null,
    });
  }

  private async ejecutarVisita(guardId: string, operation: SyncOperationDto): Promise<Veredicto> {
    if (!this.visits) throw new BadRequestException('Registro de visitas no disponible');
    const result = operation.type === 'visit'
      ? await this.visits.register(guardId, await this.validarPayload(RegisterVisitDto, { ...operation.payload, clientVisitId: this.claveDeIdempotencia(operation, 'clientVisitId') }))
      : await this.visits.exit(guardId, await this.validarPayload(ExitVisitDto, operation.payload));
    return { status: result.replay ? 'duplicado' : 'aplicado', serverId: result.id };
  }

  private async ejecutarEvento(guardId: string, operacion: SyncOperationDto): Promise<Veredicto> {
    const payload = await this.validarPayload(ReportEventDto, {
      ...operacion.payload,
      clientEventId: this.claveDeIdempotencia(operacion, 'clientEventId'),
      ...(operacion.patrolId ? { patrolId: operacion.patrolId } : {}),
    });

    const resultado = await this.guard.reportEvent(guardId, payload);
    return {
      status: resultado.replay ? 'duplicado' : 'aplicado',
      serverId: resultado.id,
    };
  }

  /**
   * El clientId del sobre y la clave del payload tienen que ser la MISMA. Si
   * divergieran, la bitacora daria la operacion por guardada y la tabla de
   * destino la insertaria de nuevo en cada reenvio.
   */
  private claveDeIdempotencia(
    operacion: SyncOperationDto,
    campo: 'clientScanId' | 'clientEventId' | 'clientVisitId',
  ): string {
    const enPayload = operacion.payload[campo];
    if (enPayload !== undefined && enPayload !== operacion.clientId) {
      throw new BadRequestException(
        `El ${campo} del payload no coincide con el clientId de la operacion`,
      );
    }
    return operacion.clientId;
  }

  /** Misma politica que el pipe global, pero por operacion y sin tumbar el lote. */
  private async validarPayload<T extends object>(
    tipo: ClassConstructor<T>,
    payload: object,
  ): Promise<T> {
    const instancia = plainToInstance(tipo, payload);
    const errores = await validate(instancia, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    if (errores.length) {
      throw new BadRequestException(`Payload invalido: ${resumirErrores(errores)}`);
    }
    return instancia;
  }

  private async escaneoRegistrado(patrolId: string, clientScanId: string) {
    const filas = await this.tenantContext.manager.query<Array<{ id: string; checkpoint_id: string; anomalies: ScanAnomaly[] }>>(
      `SELECT id, checkpoint_id, anomalies FROM scans WHERE patrol_id = $1 AND client_scan_id = $2`,
      [patrolId, clientScanId],
    );
    return filas[0];
  }

  private async leerBitacora(guardId: string, clientIds: readonly string[]) {
    const filas = await this.tenantContext.manager.query<
      Array<{
        client_id: string;
        kind: SyncOperationKind;
        status: SyncOperationStatus;
        reason: string | null;
        server_id: string | null;
        checkpoint_id: string | null;
        anomalies: ScanAnomaly[] | null;
        patrol_status: string | null;
      }>
    >(
      `SELECT o.client_id, o.kind, o.status, o.reason, o.server_id, s.checkpoint_id, s.anomalies, p.status AS patrol_status
       FROM sync_operations o
       LEFT JOIN scans s ON o.kind = 'scan' AND s.tenant_id = o.tenant_id AND s.id = o.server_id
       LEFT JOIN patrols p ON p.tenant_id = s.tenant_id AND p.id = s.patrol_id AND p.guard_id = o.guard_id
       WHERE o.guard_id = $1 AND o.client_id = ANY($2::uuid[])`,
      [guardId, [...clientIds]],
    );

    return new Map<string, EntradaBitacora>(
      filas.map((fila): [string, EntradaBitacora] => [
        fila.client_id,
        {
          reintentarComo: fila.status === 'rechazado' && fila.server_id === null && rechazoDeSesion(fila.kind, fila.reason)
            ? fila.kind : undefined,
          veredicto: {
            status: fila.status,
            ...(fila.reason ? { reason: fila.reason } : {}),
            ...(fila.server_id ? { serverId: fila.server_id } : {}),
            ...(fila.patrol_status && fila.checkpoint_id ? {
              checkpointId: fila.checkpoint_id, patrolClosed: esRondaCerrada(fila.patrol_status),
              ...(fila.anomalies?.length ? { anomalies: fila.anomalies } : {}),
            } : {}),
          },
        },
      ]),
    );
  }

  /**
   * Un reenvio suma intento y NO mueve synced_at_server: esa marca es la hora en
   * que la operacion llego por primera vez, y es la que sostiene la metrica de
   * tiempo sin señal.
   */
  private async contarReenvios(guardId: string, clientIds: readonly string[]) {
    await this.tenantContext.manager.query(
      `UPDATE sync_operations
       SET attempts = attempts + 1
       WHERE guard_id = $1 AND client_id = ANY($2::uuid[])`,
      [guardId, [...clientIds]],
    );
  }

  private async registrar(
    guardId: string,
    operacion: SyncOperationDto,
    veredicto: Veredicto,
  ) {
    // Solo una confirmación real puede sustituir el rechazo de sesión antiguo.
    // Comprobarlo de nuevo bajo el bloqueo del conflicto evita sobrescribir el
    // éxito de otro envío concurrente y conserva las dos horas originales.
    await this.tenantContext.manager.query(
      `INSERT INTO sync_operations (
         tenant_id, guard_id, client_id, kind, status, reason, server_id, queued_at_device
       ) VALUES (app_tenant_id(), $1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tenant_id, guard_id, client_id) DO UPDATE
         SET status = EXCLUDED.status, server_id = EXCLUDED.server_id, reason = NULL,
             attempts = sync_operations.attempts + 1
       WHERE sync_operations.kind = EXCLUDED.kind AND sync_operations.kind IN ('visit', 'visit-exit')
         AND sync_operations.status = 'rechazado' AND sync_operations.server_id IS NULL
         AND sync_operations.reason = ANY($8::text[])
         AND EXCLUDED.status IN ('aplicado', 'duplicado') AND EXCLUDED.server_id IS NOT NULL`,
      [
        guardId,
        operacion.clientId,
        operacion.type,
        veredicto.status,
        veredicto.reason ?? null,
        veredicto.serverId ?? null,
        operacion.queuedAt,
        RECHAZOS_DE_SESION,
      ],
    );
  }

  /**
   * Lo ya registrado no se reprocesa. Un rechazo se sigue respondiendo
   * 'rechazado': si contestaramos 'duplicado', el dispositivo borraria de su
   * cola algo que nunca se guardo y el escaneo se perderia en silencio.
   */
  private respuestaDeReenvio(previa: Veredicto): Veredicto {
    return previa.status === 'rechazado' ? previa : { ...previa, status: 'duplicado' };
  }
}

/**
 * El motivo viaja al dispositivo y queda en la bitacora. Los errores nuestros
 * (NotFound, Conflict, validacion) son texto pensado para el guardia; cualquier
 * otro se generaliza, porque un error crudo de PostgreSQL puede arrastrar datos
 * de la fila.
 */
function motivo(error: unknown): string {
  if (error instanceof HttpException) {
    const respuesta = error.getResponse();
    const mensaje =
      typeof respuesta === 'string'
        ? respuesta
        : (respuesta as { message?: string | string[] }).message;
    const texto = Array.isArray(mensaje) ? mensaje.join('; ') : (mensaje ?? error.message);
    return texto.slice(0, MAX_REASON);
  }
  return 'La operacion no se pudo aplicar en el servidor';
}

function resumirErrores(errores: readonly ValidationError[]): string {
  return errores
    .map((error) => Object.values(error.constraints ?? {}).join('; ') || error.property)
    .join(' | ')
    .slice(0, 300);
}
