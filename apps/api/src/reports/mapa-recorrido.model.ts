import { nearSignedScanTimes, type TrackRowTime } from '../geo/track-scan-support';
import { DEFAULT_PATROL_RULES, type ScanAnomaly } from '@sentrycore/shared';
import { splitTrack, measuredDistance } from '../geo/track-segments';

import { haversineM } from '../geo/haversine';
import type { FilaPunto } from './patrol-report.model';

/**
 * Mapa del recorrido de la ronda (#79): filas crudas de la base -> modelo listo
 * para dibujar.
 *
 * Esta capa es PURA a proposito, igual que patrol-report.model.ts: no importa
 * pdfkit, ni Nest, ni toca la base. Aca vive la aritmetica que se equivoca en
 * silencio —una proyeccion mal escalada, un encuadre de lado cero, un numeric
 * que llego como string— y por eso esta afuera del dibujo, donde se puede
 * probar sin generar un PDF.
 *
 * ---------------------------------------------------------------------------
 * POR QUE EL MAPA NO LLEVA CARTOGRAFIA DE FONDO
 * ---------------------------------------------------------------------------
 * 1. Los tiles publicos de OpenStreetMap prohiben el trafico de aplicaciones
 *    reales y bloquean a quien los usa (ver CLAUDE.md). No son una opcion.
 * 2. El informe tambien se genera en un worker de BullMQ al cerrar la ronda
 *    (#86). Meter una descarga HTTP en ese camino convierte "se cayo internet"
 *    en "no hay informe", y el informe es la entrega del producto.
 * 3. Dentro de un recinto privado —galpones, patios, estacionamientos
 *    subterraneos— ni OSM ni Google tienen nada dibujado. Lo que el jefe de
 *    operaciones necesita leer es la posicion RELATIVA entre los puntos y por
 *    donde paso el guardia, y eso es justo lo que entrega un plano a escala con
 *    barra de escala y norte.
 *
 * Si algun dia hay un proveedor de tiles contratado, el fondo entra como una
 * imagen debajo de esta capa vectorial y nada de este archivo cambia.
 * ---------------------------------------------------------------------------
 */

const RADIO_TIERRA_M = 6_371_000;

/**
 * Lado minimo del encuadre, en metros.
 *
 * No es una regla de negocio sino un piso de dibujo: sin el, una ronda con
 * todos los puntos en el mismo pasillo se dibujaria con un zoom tal que el
 * error normal del GPS (5-15 m) ocuparia media hoja y el informe mostraria un
 * recorrido erratico que nunca ocurrio.
 */
export const SPAN_MINIMO_M = 60;

/** Aire alrededor del contenido para que ninguna marca quede pegada al borde. */
const MARGEN_ENCUADRE = 0.08;

/**
 * Cuanto puede estirar el plano un escaneo con GPS malo, en veces el tamano del
 * recinto dibujado.
 *
 * Un escaneo marcado `fuera_de_radio_gps` es, por definicion, el dato mas
 * probable de estar equivocado: cuando el telefono entrega un fix delirante, la
 * posicion cae a kilometros. Si esa marca entrara al encuadre, el recinto
 * completo quedaria reducido a un punto y el informe perderia el mapa entero
 * por una sola lectura mala. Los que pasan de este alcance no se dibujan: se
 * cuentan y se explican en una nota, que es informacion util y no una mancha.
 *
 * Es un factor sin unidad —relativo al propio recinto— y no una distancia en
 * metros: por eso no es un parametro de negocio de rules.ts.
 *
 * Deliberadamente generoso (cinco veces el recinto): el objetivo es descartar
 * el fix delirante de kilometros, no la desviacion de cien metros, que es
 * justamente la que hay que mirar.
 */
const ALCANCE_ESCANEO_DESVIADO = 5;

/**
 * Cuantas veces la dispersion tipica del recinto puede alejarse un punto antes
 * de quedar fuera del plano.
 *
 * Existe porque un solo punto lejano arruina el mapa entero y NADIE se entera.
 * Paso en Janssen: una ronda con catorce puntos dentro de 157 metros y dos en
 * otra instalacion a 6,9 km obligo al plano a encuadrar 4.170 metros, y el
 * recorrido real quedo ocupando el 2,6 % del ancho — dos circulitos sueltos en
 * una hoja en blanco, con la barra de escala marcando 2 km.
 *
 * El encuadre se calcula sobre el NUCLEO del recinto y lo que quede lejos se
 * cuenta al pie, igual que ya se hacia con los escaneos desviados. Diez veces
 * la dispersion mediana deja pasar cualquier recinto real —incluso uno alargado
 * como una carretera— y solo aparta lo que esta en otra ubicacion.
 */
const ALCANCE_PUNTO_LEJANO = 10;

/**
 * Las marcas que hablan de la POSICION del escaneo. Las otras
 * (reloj_desfasado, dispositivo_duplicado, velocidad_imposible) son senales
 * validas pero no se dibujan en el mapa: no dicen donde estaba el telefono.
 */
export const ANOMALIAS_GPS: readonly ScanAnomaly[] = ['fuera_de_radio_gps', 'gps_impreciso', 'sin_fix_gps'];

// --------------------------------------------------------------- filas crudas

/** checkpoints.latitude / longitude son numeric(9,6) NULLABLE: llegan string o null. */
export interface CoordenadaPuntoRow {
  id: string;
  latitude: string | null;
  longitude: string | null;
}

/** patrol_tracks. latitude/longitude son NOT NULL; accuracy_m puede faltar. */
export interface TrazaRow extends TrackRowTime {
  guard_id?: string;
  recorded_at_device: Date;
  latitude: string;
  longitude: string;
  accuracy_m: string | null;
}

/** scans. Un escaneo sin fix GPS guarda las coordenadas en NULL. */
export interface EscaneoGpsRow {
  checkpoint_id: string;
  scanned_at_device?: Date | null;
  guard_id?: string;
  device_id?: string | null;
  signed?: boolean;
  scanned_at_server: Date;
  latitude: string | null;
  longitude: string | null;
  accuracy_m: string | null;
  anomalies: ScanAnomaly[] | null;
}

/** sites.latitude / longitude: solo se usan como origen de respaldo. */
export interface RecintoCoordRow {
  latitude: string | null;
  longitude: string | null;
}

// ------------------------------------------------------------------- modelo

export interface Coordenada {
  readonly lat: number;
  readonly lng: number;
}

/** Metros locales respecto del origen. Norte positivo hacia arriba. */
export interface PosicionMapa {
  readonly este: number;
  readonly norte: number;
}

export interface MarcaPuntoMapa extends PosicionMapa {
  /** El mismo numero que lleva el punto en la tabla del informe. */
  readonly numero: number;
  readonly nombre: string;
  /** Sale de FilaPunto, que a su vez sale de computeCompliance. No se recalcula. */
  readonly omitido: boolean;
  readonly esCritico: boolean;
}

export interface MarcaEscaneoMapa extends PosicionMapa {
  /** Numero del punto en la ronda, o null si el escaneo no es de un punto esperado. */
  readonly numeroPunto: number | null;
  readonly anomalias: readonly ScanAnomaly[];
  /** Metros entre donde se marco y donde esta el punto; null si el punto no tiene coordenada. */
  readonly desviacionM: number | null;
}

export interface PuntoTrazaMapa extends PosicionMapa {
  readonly instante: Date;
  readonly segment?: number;
  /** Posición sin un tramo medido a ninguno de sus lados. */
  readonly aislada?: boolean;
}

/** Caja del encuadre en metros locales. Los lados nunca son cero. */
export interface EncuadreMapa {
  readonly esteMin: number;
  readonly esteMax: number;
  readonly norteMin: number;
  readonly norteMax: number;
}

export interface PuntoSinCoordenada {
  readonly numero: number;
  readonly nombre: string;
}

export interface PuntoLejano {
  readonly numero: number;
  readonly nombre: string;
  /** Distancia al centro del recinto dibujado, en metros. */
  readonly distanciaM: number;
}

export interface MapaRecorrido {
  /** false = no hay una sola coordenada con que dibujar. El informe lo dice, no lo esconde. */
  readonly hayDatos: boolean;
  /** El tenant no exige compartir ubicacion: explica una traza vacia sin culpar al guardia. */
  readonly trazaDesactivada: boolean;
  readonly origen: Coordenada | null;
  readonly encuadre: EncuadreMapa;
  readonly puntos: readonly MarcaPuntoMapa[];
  /** Puntos esperados que no tienen coordenada cargada: no se pueden dibujar. */
  readonly puntosSinCoordenada: readonly PuntoSinCoordenada[];
  /**
   * Puntos con coordenada valida pero tan lejos del resto que dibujarlos
   * dejaria el recinto reducido a una mancha. No se pierden: se nombran al pie
   * con su distancia, para que se vea que la ronda los incluye.
   */
  readonly puntosFueraDelPlano: readonly PuntoLejano[];
  readonly traza: readonly PuntoTrazaMapa[];
  readonly escaneosDesviados: readonly MarcaEscaneoMapa[];
  /**
   * Escaneos con anomalia de GPS cuya posicion esta tan lejos que dibujarla
   * dejaria el recinto reducido a un punto. No se pierden: se cuentan y se
   * explican al pie del plano.
   */
  readonly escaneosFueraDelPlano: readonly MarcaEscaneoMapa[];
  /** Escaneos con anomalia de GPS que ni siquiera dejaron posicion (sin_fix_gps). */
  readonly escaneosGpsSinPosicion: number;
  /** No se proyectan como desviaciones ni alteran los límites del plano. */
  readonly escaneosGpsImprecisos?: number;
  /** Lectura posterior del recorrido. No reemplaza al GPS del escaneo. */
  readonly contextoGpsInicial?: {
    numero: number; segundos: number; distanciaM: number; precisionM: number;
  };
  /** Posiciones descartadas del dibujo por error GPS sobre el maximo del tenant. */
  readonly trazaDescartadaPorError: number;
  /** Saltos aislados o velocidades incompatibles. Se conserva la serie original. */
  readonly trazaDescartadaPorSalto?: number;
  /** Mediciones válidas que no caben en el plano del recinto. */
  readonly trazaFueraDelPlano?: number;
  readonly aisladasFueraDelPlano?: number;
  readonly inicioGps?: Date;
  readonly finGps?: Date;
  /** Calculados antes de recortar el plano y reducir el dibujo. */
  readonly tramosMedidos?: number;
  readonly cortesMedicionSeg?: readonly number[];
  /** Solo cuando se reduce el número de posiciones por el tope configurado. */
  readonly trazaSubmuestreada: boolean;
  /** Posiciones guardadas para esta ronda, antes de filtrar y submuestrear. */
  readonly trazaTotalRegistrada: number;
  /**
   * Distancia total del recorrido, en metros.
   *
   * Suma únicamente segmentos consecutivos de calidad suficiente. Los huecos
   * no acreditan camino y no aportan distancia; se conserva toda la evidencia.
   */
  readonly distanciaTrazaM: number;
}

export interface EntradaMapa {
  /** Puntos de la ronda YA resueltos por el informe: el orden y el omitido vienen de ahi. */
  readonly puntos: readonly FilaPunto[];
  readonly coordenadas: readonly CoordenadaPuntoRow[];
  readonly traza: readonly TrazaRow[];
  readonly escaneos: readonly EscaneoGpsRow[];
  readonly recinto?: RecintoCoordRow | null;
  /** Error GPS maximo aceptado para dibujar una posicion (regla del tenant). */
  readonly maxErrorTrazaM: number;
  /** Tope de posiciones dibujadas (regla del tenant). */
  readonly maxPuntosTraza: number;
  /**
   * `gpsTrackingEnabled` del tenant: apagado no se guardo ni un punto, asi que
   * no hay traza que dibujar.
   *
   * NO es `gpsSharingMandatory`: esa regla decide obligatorio vs OPCIONAL, y en
   * modo opcional se registra igual el recorrido de quien acepto. Este
   * comentario decia lo contrario y quien lo leyera creeria que un PDF sin
   * trayecto se explica por tener el GPS en opcional. Lo que alimenta el campo
   * es `reglas.gpsTrackingEnabled` (mapa-recorrido.service.ts).
   */
  readonly trazaActivada: boolean;
  readonly maxGapSeconds?: number;
  readonly maxSpeedKmh?: number;
  readonly spanMinimoM?: number;
}

/**
 * Arma el modelo del mapa.
 *
 * Regla de consistencia: el estado de cada punto NO se recalcula aca. Se toma
 * de FilaPunto, que ya salio de computeCompliance() en patrol-report.model. Si
 * el mapa contara sus propios omitidos, tarde o temprano el circulo y la tabla
 * de la pagina anterior dirian cosas distintas de la misma ronda.
 */
export function construirMapaRecorrido(entrada: EntradaMapa): MapaRecorrido {
  const {
    puntos,
    coordenadas,
    traza,
    escaneos,
    recinto = null,
    maxErrorTrazaM,
    maxPuntosTraza,
    trazaActivada,
    spanMinimoM = SPAN_MINIMO_M,
  } = entrada;

  const coordPorPunto = new Map<string, Coordenada>();
  for (const fila of coordenadas) {
    const punto = aCoordenada(fila.latitude, fila.longitude);
    if (punto) coordPorPunto.set(fila.id, punto);
  }

  const puntosConCoord: Array<{ fila: FilaPunto; coord: Coordenada }> = [];
  const puntosSinCoordenada: PuntoSinCoordenada[] = [];
  for (const fila of puntos) {
    const coord = coordPorPunto.get(fila.checkpointId);
    if (coord) puntosConCoord.push({ fila, coord });
    else puntosSinCoordenada.push({ numero: fila.numero, nombre: fila.nombre });
  }

  // Traza: primero se separan las posiciones utiles de las que el telefono
  // entrego con un error mayor al que el tenant acepta. Una posicion con 2 km
  // de error no es un dato malo, es ruido: dibujarla estira el encuadre y
  // aplasta el recorrido real hasta volverlo ilegible.
  const rawSamples = traza.map(fila => ({ recordedAt: fila.recorded_at_device, guardId: fila.guard_id,
    latitude: Number(fila.latitude), longitude: Number(fila.longitude), accuracyM: aNumero(fila.accuracy_m) }));
  const maxGapSeconds = entrada.maxGapSeconds ?? DEFAULT_PATROL_RULES.gpsTrackGapMinSeconds;
  const marcasCercanas = nearSignedScanTimes(traza);
  const segments = splitTrack(rawSamples, { maxAccuracyM: maxErrorTrazaM, maxGapSeconds,
    nearSignedScanTimes: marcasCercanas,
    maxSpeedKmh: entrada.maxSpeedKmh ?? DEFAULT_PATROL_RULES.impossibleSpeedKmh });
  const cortesMedicionSeg = segments.slice(1).map((group, i) =>
    (group[0]!.recordedAt.getTime() - segments[i]!.at(-1)!.recordedAt.getTime()) / 1000);
  const trazaSinSaltos = segments.flatMap((group, segment) => group.map(point => ({
    coord: { lat: point.latitude, lng: point.longitude }, instante: point.recordedAt, segment,
  })));
  const trazaDescartadaPorError = rawSamples.filter(p => p.accuracyM !== null && p.accuracyM > maxErrorTrazaM).length;
  const trazaDescartadaPorSalto = Math.max(0, traza.length - trazaDescartadaPorError - trazaSinSaltos.length);

  // Escaneos con anomalia de posicion. Los que no dejaron coordenada se cuentan
  // aparte: "no se sabe donde estaba" es informacion, y borrarla del informe
  // seria justo lo contrario de lo que pide el issue.
  const desviados: Array<{
    coord: Coordenada;
    numeroPunto: number | null;
    anomalias: readonly ScanAnomaly[];
    desviacionM: number | null;
  }> = [];
  let escaneosGpsSinPosicion = 0;
  let escaneosGpsImprecisos = 0;
  const numeroPorPunto = new Map(puntos.map((fila) => [fila.checkpointId, fila.numero]));
  // Solo la primera lectura utilizable del recorrido. No buscar la más
  // cercana al punto ni asociar una muestra tomada después de otro NFC.
  const primero = escaneos[0];
  const inicio = segments[0]?.[0];
  let contextoGpsInicial: MapaRecorrido['contextoGpsInicial'];
  if (trazaActivada && primero?.signed && primero.device_id && primero.scanned_at_device &&
    primero.anomalies?.length === 1 && primero.anomalies[0] === 'sin_fix_gps' &&
    primero.latitude === null && primero.longitude === null && inicio?.guardId &&
    inicio.guardId === primero.guard_id && inicio.accuracyM != null && inicio.accuracyM > 0) {
    const tiempo = inicio.recordedAt.getTime();
    const ms = tiempo - primero.scanned_at_device.getTime();
    const numero = numeroPorPunto.get(primero.checkpoint_id);
    const punto = coordPorPunto.get(primero.checkpoint_id);
    // 15 s es la antigüedad máxima de una posición en el muestreador nativo.
    if (numero && punto && ms > 0 && ms <= 15_000 && escaneos.slice(1).every(otro =>
      otro.guard_id === primero.guard_id && otro.device_id === primero.device_id &&
      otro.scanned_at_device && otro.scanned_at_device.getTime() > tiempo)) {
      contextoGpsInicial = {
        numero, segundos: Math.round(ms / 100) / 10,
        distanciaM: Math.round(haversineM(punto.lat, punto.lng, inicio.latitude, inicio.longitude)),
        precisionM: Math.ceil(inicio.accuracyM),
      };
    }
  }
  for (const escaneo of escaneos) {
    const anomalias = (escaneo.anomalies ?? []).filter((marca) => ANOMALIAS_GPS.includes(marca));
    if (anomalias.length === 0) continue;
    const coord = aCoordenada(escaneo.latitude, escaneo.longitude);
    if (!coord) {
      escaneosGpsSinPosicion += 1;
      continue;
    }
    if (anomalias.includes('gps_impreciso') && !anomalias.includes('fuera_de_radio_gps')) {
      escaneosGpsImprecisos += 1;
      continue;
    }
    const puntoCoord = coordPorPunto.get(escaneo.checkpoint_id);
    desviados.push({
      coord,
      numeroPunto: numeroPorPunto.get(escaneo.checkpoint_id) ?? null,
      anomalias,
      desviacionM: puntoCoord
        ? redondear(haversineM(coord.lat, coord.lng, puntoCoord.lat, puntoCoord.lng))
        : null,
    });
  }

  // El recinto lo definen los puntos y el recorrido, NO los escaneos con GPS
  // malo: son ellos los que tienen que caber en el plano, y no al reves.
  const baseGeografica: Coordenada[] = [
    ...puntosConCoord.map((p) => p.coord),
    ...trazaSinSaltos.map((p) => p.coord),
  ];
  const geograficas =
    baseGeografica.length > 0 ? baseGeografica : desviados.map((d) => d.coord);

  const distanciaTrazaM = redondear(measuredDistance(segments));

  if (geograficas.length === 0) {
    // Ni un punto, ni una posicion, ni un escaneo ubicado. Se devuelve el
    // modelo igual —con hayDatos en false— para que el informe explique por que
    // no hay mapa en vez de saltarse la seccion en silencio.
    return {
      hayDatos: false,
      trazaDesactivada: !trazaActivada,
      origen: aCoordenada(recinto?.latitude ?? null, recinto?.longitude ?? null),
      encuadre: encuadreDe([], spanMinimoM),
      puntos: [],
      puntosSinCoordenada,
      puntosFueraDelPlano: [],
      traza: [],
      escaneosDesviados: [],
      escaneosFueraDelPlano: [],
      escaneosGpsSinPosicion,
      escaneosGpsImprecisos,
      trazaDescartadaPorError,
      trazaDescartadaPorSalto,
      trazaFueraDelPlano: 0,
      trazaSubmuestreada: false,
      trazaTotalRegistrada: traza.length,
      distanciaTrazaM,
    };
  }

  const origen = centroGeografico(geograficas);
  const marcasPunto: MarcaPuntoMapa[] = puntosConCoord.map(({ fila, coord }) => ({
    ...proyectar(coord.lat, coord.lng, origen),
    numero: fila.numero,
    nombre: fila.nombre,
    omitido: fila.omitido,
    esCritico: fila.esCritico,
  }));
  const marcasTraza: PuntoTrazaMapa[] = trazaSinSaltos.map(({ coord, instante, segment }) => ({
    ...proyectar(coord.lat, coord.lng, origen),
    instante,
    segment,
    aislada: segments[segment]!.length === 1,
  }));
  const marcasEscaneo: MarcaEscaneoMapa[] = desviados.map((d) => ({
    ...proyectar(d.coord.lat, d.coord.lng, origen),
    numeroPunto: d.numeroPunto,
    anomalias: d.anomalias,
    desviacionM: d.desviacionM,
  }));

  // Primero se decide QUE forma el recinto. Un punto en otra instalacion
  // —coordenada correcta, pero a kilometros— no puede definir el encuadre:
  // arrastraria la escala hasta dejar el recorrido en una mancha.
  const { nucleo: puntosDelNucleo, lejanas: puntosLejanos, centro } = separarNucleo(
    marcasPunto,
    spanMinimoM,
  );
  const puntosFueraDelPlano: PuntoLejano[] = puntosLejanos.map((marca) => ({
    numero: marca.numero,
    nombre: marca.nombre,
    distanciaM: redondear(Math.hypot(marca.este - centro.este, marca.norte - centro.norte)),
  }));
  // La traza se acota contra el mismo nucleo: un salto de GPS con buena
  // precision declarada pasa el filtro de error y estiraria el plano igual.
  const limites = puntosDelNucleo.length ? encuadreDe(puntosDelNucleo, spanMinimoM) : null;
  // Una muestra solitaria entre cortes no debe alejar todo el plano. Solo
  // ajustamos el dibujo cuando hay controles y al menos un tramo de referencia.
  // Los extremos y las observaciones junto a un escaneo mantienen el criterio
  // normal. Nunca se alteran el registro, los tiempos ni los metros.
  const acotarAisladas = limites && puntosDelNucleo.length >= 2 &&
    segments.some(grupo => grupo.length > 1);
  let aisladasFueraDelPlano = 0;
  const visibles: PuntoTrazaMapa[] = [];
  let anterior: PuntoTrazaMapa | undefined;
  let segmento = -1;
  for (const marca of marcasTraza) {
    const aisladaLejana = acotarAisladas && marca.aislada &&
      marca !== marcasTraza[0] && marca !== marcasTraza.at(-1) &&
      !marcasCercanas.has(marca.instante.getTime()) &&
      (marca.este < limites.esteMin || marca.este > limites.esteMax ||
        marca.norte < limites.norteMin || marca.norte > limites.norteMax);
    if (aisladaLejana || (limites && !cabeEnElPlano(marca, limites))) {
      if (marca.aislada) aisladasFueraDelPlano++;
      anterior = undefined;
      continue;
    }
    if (!anterior || anterior.segment !== marca.segment) segmento++;
    visibles.push({ ...marca, segment: segmento });
    anterior = marca;
  }
  const trazaFueraDelPlano = marcasTraza.length - visibles.length;
  const trazaDelNucleo = submuestrear(visibles, maxPuntosTraza);

  // Se separa lo que cabe de lo que no contra el encuadre del recinto. Cuando
  // NO hay recinto que dibujar —ni puntos ni recorrido—, los escaneos son lo
  // unico que hay y todos entran: ahi no hay nada que puedan aplastar.
  const base: PosicionMapa[] = [...puntosDelNucleo, ...trazaDelNucleo];
  const encuadreDelRecinto = encuadreDe(base, spanMinimoM);
  const dentro =
    base.length > 0
      ? marcasEscaneo.filter((marca) => cabeEnElPlano(marca, encuadreDelRecinto))
      : marcasEscaneo;
  const fuera = marcasEscaneo.filter((marca) => !dentro.includes(marca));

  return {
    hayDatos: true,
    trazaDesactivada: !trazaActivada,
    origen,
    encuadre: encuadreDe([...base, ...dentro], spanMinimoM),
    puntos: puntosDelNucleo,
    puntosSinCoordenada,
    puntosFueraDelPlano,
    traza: trazaDelNucleo,
    escaneosDesviados: dentro,
    escaneosFueraDelPlano: fuera,
    escaneosGpsSinPosicion,
    escaneosGpsImprecisos,
    ...(contextoGpsInicial ? { contextoGpsInicial } : {}),
    trazaDescartadaPorError,
    trazaDescartadaPorSalto,
    trazaFueraDelPlano,
    aisladasFueraDelPlano,
    ...(marcasTraza.length ? {
      inicioGps: marcasTraza[0]!.instante,
      finGps: marcasTraza[marcasTraza.length - 1]!.instante,
    } : {}),
    tramosMedidos: segments.filter(group => group.length > 1).length,
    cortesMedicionSeg,
    trazaSubmuestreada: trazaDelNucleo.length < visibles.length,
    trazaTotalRegistrada: traza.length,
    distanciaTrazaM,
  };
}

/**
 * Separa el nucleo del recinto de lo que esta demasiado lejos.
 *
 * Se usa la MEDIANA y no el promedio a proposito: el promedio se lo lleva el
 * outlier: con catorce puntos juntos y dos a 6,9 km, el centro promedio cae en
 * el medio del campo y entonces "todo" parece lejano. La mediana ni se entera
 * de los dos.
 *
 * El umbral sale de la propia dispersion del recinto, no de un numero fijo en
 * metros: una bodega de 50 m y una planta de 800 m son los dos recintos
 * legitimos, y un limite absoluto tendria que elegir a cual romperle el mapa.
 */
function separarNucleo<T extends PosicionMapa>(
  posiciones: readonly T[],
  spanMinimo: number,
): { nucleo: T[]; lejanas: T[]; centro: { este: number; norte: number } } {
  const centro = {
    este: mediana(posiciones.map((p) => p.este)),
    norte: mediana(posiciones.map((p) => p.norte)),
  };
  if (posiciones.length < 3) {
    return { nucleo: [...posiciones], lejanas: [], centro };
  }
  const distancias = posiciones.map((p) => Math.hypot(p.este - centro.este, p.norte - centro.norte));
  // Piso en `spanMinimo`: sin el, un recinto donde todos los puntos caen casi
  // encima (dispersion ~0) daria umbral cero y apartaria hasta al vecino.
  const umbral = Math.max(mediana(distancias) * ALCANCE_PUNTO_LEJANO, spanMinimo);
  const nucleo: T[] = [];
  const lejanas: T[] = [];
  posiciones.forEach((p, i) => (distancias[i]! <= umbral ? nucleo : lejanas).push(p));
  // Si el criterio dejaria el plano vacio, no se aparta nada: mejor un mapa
  // feo que ninguno.
  return nucleo.length === 0 ? { nucleo: [...posiciones], lejanas: [], centro } : { nucleo, lejanas, centro };
}

function mediana(valores: readonly number[]): number {
  if (valores.length === 0) return 0;
  const orden = [...valores].sort((a, b) => a - b);
  const medio = Math.floor(orden.length / 2);
  return orden.length % 2 === 0 ? (orden[medio - 1]! + orden[medio]!) / 2 : orden[medio]!;
}

/** ¿Esta marca cabe en un plano de este recinto sin volverlo ilegible? */
function cabeEnElPlano(posicion: PosicionMapa, encuadre: EncuadreMapa): boolean {
  const centroEste = (encuadre.esteMin + encuadre.esteMax) / 2;
  const centroNorte = (encuadre.norteMin + encuadre.norteMax) / 2;
  const alcance =
    (Math.max(encuadre.esteMax - encuadre.esteMin, encuadre.norteMax - encuadre.norteMin) *
      ALCANCE_ESCANEO_DESVIADO) /
    2;
  return (
    Math.abs(posicion.este - centroEste) <= alcance &&
    Math.abs(posicion.norte - centroNorte) <= alcance
  );
}

/**
 * El encuadre, de vuelta a latitud y longitud.
 *
 * `proyectar` pasa de grados a metros para poder dibujar a escala; para pedir
 * cartografia hay que deshacer ese camino, porque los tiles se piden por
 * coordenadas. Es la inversa exacta de `proyectar`, con el mismo origen.
 */
export function recuadroGeograficoDe(mapa: MapaRecorrido): {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
} | null {
  if (!mapa.origen) return null;
  const { lat, lng } = mapa.origen;
  const gradosPorMetroLat = 1 / (RADIO_TIERRA_M * (Math.PI / 180));
  const gradosPorMetroLon = gradosPorMetroLat / Math.cos((lat * Math.PI) / 180);
  return {
    latMin: lat + mapa.encuadre.norteMin * gradosPorMetroLat,
    latMax: lat + mapa.encuadre.norteMax * gradosPorMetroLat,
    lonMin: lng + mapa.encuadre.esteMin * gradosPorMetroLon,
    lonMax: lng + mapa.encuadre.esteMax * gradosPorMetroLon,
  };
}

// -------------------------------------------------------------- proyeccion

/**
 * Proyeccion equirectangular local: metros al este y al norte del origen.
 *
 * No es Web Mercator y no hace falta que lo sea. Un recinto mide cientos de
 * metros: a esa escala la deformacion de esta proyeccion esta por debajo del
 * error del propio GPS, y a cambio las distancias del dibujo son metros de
 * verdad — que es lo que permite poner una barra de escala honesta.
 */
export function proyectar(lat: number, lng: number, origen: Coordenada): PosicionMapa {
  const rad = (valor: number) => (valor * Math.PI) / 180;
  // Normaliza el salto del antimeridiano: sin esto una diferencia de 359.9
  // grados se dibujaria como media vuelta al mundo.
  let deltaLng = lng - origen.lng;
  if (deltaLng > 180) deltaLng -= 360;
  else if (deltaLng < -180) deltaLng += 360;
  return {
    este: RADIO_TIERRA_M * rad(deltaLng) * Math.cos(rad(origen.lat)),
    norte: RADIO_TIERRA_M * rad(lat - origen.lat),
  };
}

/** Centro de la caja que contiene todo. Es el origen de la proyeccion. */
function centroGeografico(coordenadas: readonly Coordenada[]): Coordenada {
  // El recorte de la traza ocurre después de proyectar. Una ronda extensa
  // puede superar el número de argumentos que admite Math.min(...valores).
  let sur = Infinity, norte = -Infinity, oeste = Infinity, este = -Infinity;
  for (const { lat, lng } of coordenadas) {
    sur = Math.min(sur, lat);
    norte = Math.max(norte, lat);
    oeste = Math.min(oeste, lng);
    este = Math.max(este, lng);
  }
  return {
    lat: (sur + norte) / 2,
    lng: (oeste + este) / 2,
  };
}

/**
 * Encuadre cuadrado-minimo alrededor del contenido.
 *
 * Los lados NUNCA quedan en cero: un solo punto —o todos los puntos en el mismo
 * lugar— daria un lado de cero metros y la escala se iria a infinito. De ahi
 * sale `spanMinimo`.
 */
export function encuadreDe(
  posiciones: readonly PosicionMapa[],
  spanMinimo: number = SPAN_MINIMO_M,
): EncuadreMapa {
  const piso = Math.max(spanMinimo, 1);
  if (posiciones.length === 0) {
    return { esteMin: -piso / 2, esteMax: piso / 2, norteMin: -piso / 2, norteMax: piso / 2 };
  }
  const estes = posiciones.map((p) => p.este);
  const nortes = posiciones.map((p) => p.norte);
  const [esteMin, esteMax] = ladoConAire(Math.min(...estes), Math.max(...estes), piso);
  const [norteMin, norteMax] = ladoConAire(Math.min(...nortes), Math.max(...nortes), piso);
  return { esteMin, esteMax, norteMin, norteMax };
}

function ladoConAire(minimo: number, maximo: number, piso: number): [number, number] {
  const centro = (minimo + maximo) / 2;
  const largo = Math.max((maximo - minimo) * (1 + 2 * MARGEN_ENCUADRE), piso);
  return [centro - largo / 2, centro + largo / 2];
}

// ---------------------------------------------------------- ajuste a la hoja

export interface CajaDibujo {
  readonly x: number;
  readonly y: number;
  readonly ancho: number;
  readonly alto: number;
}

export interface AjusteMapa {
  /** Puntos PDF por metro. Siempre mayor que cero. */
  readonly escala: number;
  /** x del borde OESTE del contenido, ya centrado dentro de la caja. */
  readonly x0: number;
  /** y del borde NORTE del contenido, ya centrado dentro de la caja. */
  readonly y0: number;
  readonly esteMin: number;
  readonly norteMax: number;
  readonly anchoPx: number;
  readonly altoPx: number;
}

/**
 * Mete el encuadre dentro de la caja de la hoja CONSERVANDO LA PROPORCION.
 *
 * Estirar para llenar la caja seria mentir: 100 m a lo ancho y 100 m a lo alto
 * tienen que medir lo mismo en el papel, o la barra de escala deja de valer y
 * dos puntos igual de lejos se ven a distancias distintas.
 */
/**
 * Estira el encuadre hasta la proporcion de la caja, SIN recortar nada.
 *
 * El encuadre nace del contenido y la caja del informe es apaisada, asi que el
 * plano quedaba centrado ocupando 149 de 495 puntos de ancho: dos tercios de la
 * caja en blanco. Se agranda el lado corto en METROS, que es como decir
 * "muestrame mas alrededor": el recorrido se dibuja igual y a la misma escala,
 * pero se aprovecha la hoja y se ve mas contexto.
 *
 * Solo agranda, nunca achica: recortar dejaria puntos fuera del plano, que es
 * justo lo que se acaba de arreglar.
 */
export function expandirAProporcion(encuadre: EncuadreMapa, caja: CajaDibujo): EncuadreMapa {
  const anchoM = Math.max(encuadre.esteMax - encuadre.esteMin, 1e-6);
  const altoM = Math.max(encuadre.norteMax - encuadre.norteMin, 1e-6);
  const proporcionCaja = caja.ancho / Math.max(caja.alto, 1e-6);
  const proporcionMapa = anchoM / altoM;

  if (proporcionMapa < proporcionCaja) {
    const sobra = (altoM * proporcionCaja - anchoM) / 2;
    return { ...encuadre, esteMin: encuadre.esteMin - sobra, esteMax: encuadre.esteMax + sobra };
  }
  const sobra = (anchoM / proporcionCaja - altoM) / 2;
  return { ...encuadre, norteMin: encuadre.norteMin - sobra, norteMax: encuadre.norteMax + sobra };
}

export function ajustarACaja(encuadre: EncuadreMapa, caja: CajaDibujo): AjusteMapa {
  const anchoM = Math.max(encuadre.esteMax - encuadre.esteMin, 1e-6);
  const altoM = Math.max(encuadre.norteMax - encuadre.norteMin, 1e-6);
  const escala = Math.max(
    Math.min(caja.ancho / anchoM, caja.alto / altoM),
    1e-6,
  );
  const anchoPx = anchoM * escala;
  const altoPx = altoM * escala;
  return {
    escala,
    x0: caja.x + (caja.ancho - anchoPx) / 2,
    y0: caja.y + (caja.alto - altoPx) / 2,
    esteMin: encuadre.esteMin,
    norteMax: encuadre.norteMax,
    anchoPx,
    altoPx,
  };
}

/** Metros locales -> coordenadas de la hoja. El norte queda arriba. */
export function enPdf(ajuste: AjusteMapa, posicion: PosicionMapa): { x: number; y: number } {
  return {
    x: ajuste.x0 + (posicion.este - ajuste.esteMin) * ajuste.escala,
    y: ajuste.y0 + (ajuste.norteMax - posicion.norte) * ajuste.escala,
  };
}

/**
 * Largo "redondo" para la barra de escala: 1, 2 o 5 por una potencia de diez.
 *
 * Una barra que dijera "37 m" es correcta y no sirve: nadie estima distancias
 * contra 37.
 */
export function barraEscala(
  anchoCajaPx: number,
  escala: number,
): { metros: number; px: number } {
  const objetivoM = (anchoCajaPx * 0.28) / escala;
  if (!Number.isFinite(objetivoM) || objetivoM <= 0) return { metros: 1, px: escala };
  const magnitud = 10 ** Math.floor(Math.log10(objetivoM));
  let elegido = magnitud;
  for (const factor of [1, 2, 5, 10]) {
    if (factor * magnitud <= objetivoM) elegido = factor * magnitud;
  }
  return { metros: elegido, px: elegido * escala };
}

// -------------------------------------------------------------------- apoyo

/** numeric llega como string desde el driver de postgres. */
function aNumero(valor: string | number | null): number | null {
  if (valor === null || valor === undefined) return null;
  const numero = typeof valor === 'number' ? valor : Number(valor);
  return Number.isFinite(numero) ? numero : null;
}

function aCoordenada(latitud: string | null, longitud: string | null): Coordenada | null {
  const lat = aNumero(latitud);
  const lng = aNumero(longitud);
  if (lat === null || lng === null) return null;
  // Una fila fuera de rango solo puede venir de una escritura a mano: se ignora
  // en vez de deformar el encuadre de todo el mapa.
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return { lat, lng };
}

/**
 * Reducir solo el dibujo. Los cambios de dirección se representan con una
 * observación real de cada ventana, la de mayor área de triángulo. Se procesa
 * cada tramo por separado para no trazar un atajo sobre una interrupción.
 */
function submuestrear(posiciones: readonly PuntoTrazaMapa[], maximo: number): readonly PuntoTrazaMapa[] {
  const techo = Math.max(2, Math.floor(maximo));
  if (posiciones.length <= techo) return posiciones;
  const tramos: PuntoTrazaMapa[][] = [];
  for (const punto of posiciones) {
    const ultimo = tramos[tramos.length - 1];
    if (!ultimo || ultimo[0]!.segment !== punto.segment) tramos.push([punto]);
    else ultimo.push(punto);
  }

  const extremos = tramos.flatMap(t => t.length === 1 ? t : [t[0]!, t[t.length - 1]!]);
  if (extremos.length >= techo) {
    // Incluso si no caben todos los extremos, las muestras conservan su tramo.
    return Array.from({ length: techo }, (_, i) =>
      extremos[Math.round(i * (extremos.length - 1) / (techo - 1))]!);
  }

  const salida: PuntoTrazaMapa[] = [];
  const disponibles = techo - extremos.length;
  const interiores = posiciones.length - extremos.length;
  let visitados = 0, asignados = 0;
  for (const tramo of tramos) {
    if (tramo.length <= 2) {
      salida.push(...tramo);
      continue;
    }
    const n = tramo.length - 2;
    visitados += n;
    const total = Math.round(visitados * disponibles / interiores);
    const cuota = total - asignados;
    asignados = total;
    salida.push(tramo[0]!);
    for (let i = 0; i < cuota; i++) {
      const desde = 1 + Math.floor(i * n / cuota);
      const hasta = 1 + Math.floor((i + 1) * n / cuota);
      const a = salida[salida.length - 1]!, c = tramo[hasta]!;
      let elegido = tramo[desde]!, mayor = -1;
      for (let j = desde; j < hasta; j++) {
        const b = tramo[j]!;
        const area = Math.abs((c.este - a.este) * (b.norte - a.norte) -
          (c.norte - a.norte) * (b.este - a.este));
        if (area > mayor) {
          mayor = area;
          elegido = b;
        }
      }
      salida.push(elegido);
    }
    salida.push(tramo[tramo.length - 1]!);
  }
  return salida;
}

/** Un decimal: la traza tiene precision de metros, no de centimetros. */
function redondear(valor: number): number {
  return Math.round(valor * 10) / 10;
}
