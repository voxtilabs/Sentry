'use client';

import { useEffect, useRef } from 'react';
import { idGpsRevisable } from './guard-gps-context';
import {
  BOTON_QR_PRINCIPAL,
  BOTON_QR_RESPALDO,
  ETIQUETA_METODO,
  NOTA_QR_RESPALDO,
  type OpcionesEscaneo,
} from './guard-escaneo-modelo';
import {
  describirAnomalia,
  soloGpsIncierto,
  puntoExigeFoto,
  type EstadoRonda,
  type PoliticaFoto,
  type PuntoRuta,
  type RegistroPunto,
} from './guard-shift-state';

/**
 * Ejecución guiada punto por punto (#91).
 *
 * La pantalla responde una sola pregunta: A DÓNDE VOY AHORA. El resto de la
 * lista está para ubicarse, no para elegir: el orden lo define la ruta y puede
 * venir sorteado (rutas predecibles son un problema de seguridad, ver CLAUDE.md).
 *
 * Cada punto muestra dos cosas separadas a propósito: lo que pasó en terreno
 * (pendiente / escaneado / con anomalía) y si ya se subió. Una anomalía NO es un
 * escaneo fallido: el sistema marca y avisa, nunca rechaza, porque un GPS
 * impreciso en un subterráneo es condición normal de trabajo.
 *
 * El respaldo por QR (#227) se pinta con dos jerarquías distintas y eso NO es
 * decoración: con antena es un botón secundario debajo del grande, y sin antena
 * pasa a ser el botón grande pero con su etiqueta de respaldo encima. Si los dos
 * caminos se vieran iguales, nadie compraría etiquetas NFC y el producto perdería
 * la única evidencia que obliga a pisar el punto — un QR se fotografía una vez y
 * se reusa desde la garita.
 */

export type FaseEscaneo = 'inactivo' | 'escaneando' | 'escaneando-qr' | 'enviando';

export function GuardCheckpointList({
  puntos,
  registros,
  gpsSinAviso,
  siguiente,
  fase,
  opciones,
  politicaFoto,
  esperandoFoto,
  esperandoTareas,
  aviso,
  error,
  anuncio,
  onEscanear,
  onEscanearQr,
  onCancelar,
  onDejarParaDespues,
  saltados = [],
  fotosGuardadas,
}: {
  puntos: readonly PuntoRuta[];
  registros: EstadoRonda['puntos'];
  gpsSinAviso?: ReadonlySet<string>;
  /** Capturas persistidas que esperan el envío al terminar la ronda. */
  fotosGuardadas?: ReadonlySet<string>;
  siguiente: PuntoRuta | undefined;
  fase: FaseEscaneo;
  /** Qué caminos ofrece la pantalla. Lo decide `opcionesDeEscaneo`. */
  opciones: OpcionesEscaneo;
  /** Horario y reglas con que se decide, punto a punto, si toca fotografiar. */
  politicaFoto?: PoliticaFoto;
  /**
   * Hay una foto obligatoria pendiente en pantalla: no se marca el punto
   * siguiente hasta resolverla. Apaga los TRES caminos —NFC, QR de respaldo y
   * QR único—, no solo el botón grande.
   */
  esperandoFoto?: boolean;
  /**
   * Las tareas del punto recién marcado están en pantalla (#265). Misma palanca
   * que `esperandoFoto` y por la misma razón: lo del punto que se acaba de
   * marcar se resuelve antes de ir al siguiente. No es un bloqueo del turno —el
   * panel se cierra en un toque— y por eso la tarea sin responder solo avisa.
   */
  esperandoTareas?: boolean;
  aviso?: string;
  error?: string;
  anuncio: string;
  onEscanear: () => void;
  onEscanearQr: () => void;
  onCancelar: () => void;
  /**
   * Deja este punto para el final. Solo viene cuando hay OTRO punto pendiente
   * al que ir; si no viene, el boton no se pinta.
   */
  onDejarParaDespues?: () => void;
  /** Los que ya se dejaron para el final, para decirlo en la lista. */
  saltados?: readonly string[];
}) {
  const acciones = useRef<HTMLElement>(null);
  useEffect(() => {
    // A texto ampliado el botón cambia de altura al iniciar la lectura.
    // Mantener también Cancelar a la vista sin mover una tarea o una cámara.
    if (fase === 'escaneando') {
      acciones.current?.querySelector('.guardia-cancelar')?.scrollIntoView({ block: 'nearest' });
    }
  }, [fase]);
  const total = puntos.length;
  // `esperandoFoto` entra acá y no en cada botón: apagar el camino de marcado
  // mientras falta una evidencia es lo mismo que estar ocupado escaneando, y
  // así ningún camino nuevo se olvida de mirarlo.
  const ocupado = fase !== 'inactivo' || esperandoFoto === true || esperandoTareas === true;
  const soloQr = opciones.modo === 'solo-qr';

  return (
    <section ref={acciones} className="guardia-ronda" aria-labelledby="guardia-destino">
      {/*
        * Un recorrido libre (#231) no tiene puntos: decirle "Punto 0 de 0 ·
        * Ronda completa" al guardia que acaba de salir a caminar es mentirle
        * con dos frases seguidas. Sin puntos se dice lo que si es cierto.
        */}
      {total === 0 ? (
        <>
          <p className="guardia-progreso">Recorrido libre</p>
          <h2 className="guardia-destino" id="guardia-destino">
            Sin puntos que marcar
          </h2>
        </>
      ) : (
        <>
          <p className="guardia-progreso">
            Punto {siguiente?.position ?? total} de {total}
          </p>
          <h2 className="guardia-destino" id="guardia-destino" data-largo={siguiente?.name.split(/\s+/).some(palabra => palabra.length >= 9)}>
            {siguiente ? siguiente.name : esperandoFoto || esperandoTareas ? 'Completa la evidencia del último punto' : 'Ronda completa'}
          </h2>
        </>
      )}
      {/* Se avisa ANTES de llegar: el guardia tiene que saber que además de
          marcar hay que fotografiar, no enterarse con la etiqueta ya leída. */}
      {siguiente && puntoExigeFoto(siguiente, politicaFoto) ? (
        <p className="guardia-nota">
          Este punto exige foto del acceso. Se pide apenas quede marcado.
        </p>
      ) : null}

      {/* Mientras el puente saluda —y en el escritorio del supervisor, donde no
          hay puente— el botón sigue apareciendo DESHABILITADO, como siempre. Que
          desapareciera y volviera movería la pantalla bajo el dedo del guardia.
          Solo se retira cuando el QR pasa a ser el camino, que es otro botón. */}
      {siguiente && !soloQr ? (
        <button
          className="guardia-boton-escanear"
          type="button"
          onClick={onEscanear}
          disabled={ocupado || !opciones.nfc}
        >
          {fase === 'escaneando'
            ? 'Acerca la etiqueta'
            : fase === 'enviando'
              ? 'Registrando…'
              : 'Escanear punto'}
        </button>
      ) : null}

      {siguiente && soloQr ? (
        <>
          {/* La marca va ARRIBA del botón: se lee antes de apretarlo, no
              después. Es la diferencia entre informar y justificarse. */}
          <p className="guardia-marca-respaldo">Respaldo por QR</p>
          <button
            className="guardia-boton-escanear respaldo"
            type="button"
            onClick={onEscanearQr}
            disabled={ocupado}
          >
            {fase === 'escaneando-qr'
              ? 'Apunta la cámara al código del punto'
              : fase === 'enviando'
                ? 'Registrando…'
                : BOTON_QR_PRINCIPAL}
          </button>
          <p className="guardia-nota">{NOTA_QR_RESPALDO}</p>
        </>
      ) : null}

      {siguiente && opciones.qr && !soloQr ? (
        <button
          className="guardia-boton-secundario ancho"
          type="button"
          onClick={onEscanearQr}
          disabled={ocupado}
        >
          {fase === 'escaneando-qr' ? 'Apunta la cámara al código' : BOTON_QR_RESPALDO}
        </button>
      ) : null}

      {fase === 'escaneando' || fase === 'escaneando-qr' ? (
        <button className="guardia-boton-secundario ancho guardia-cancelar" type="button" onClick={onCancelar}>
          {fase === 'escaneando-qr' ? 'Cerrar la cámara' : 'Cancelar escaneo'}
        </button>
      ) : null}

      {/* Los cambios del escaneo se anuncian: el guardia camina y no mira la
          pantalla. El nodo aria-live queda SIEMPRE en el DOM (un live region
          que aparece recién con el contenido no siempre se anuncia), pero si el
          mismo texto ya está en la caja de error de abajo, acá no se repite:
          el mismo mensaje dos veces en pantalla se vio en un teléfono real y
          lee como si fueran dos errores distintos. */}
      <p className="guardia-anuncio" data-lectura={fase === 'escaneando' || fase === 'escaneando-qr'} role="status" aria-live="polite">
        {anuncio === error ? '' : anuncio}
      </p>
      {aviso ? <p className="guardia-aviso">{aviso}</p> : null}
      {error ? (
        <p className="guardia-error" role="alert">
          {error}
        </p>
      ) : null}

      {/*
        * "Dejarlo para despues" va DESPUES del error y no arriba: es la salida
        * al problema que el guardia acaba de tener, y solo tiene sentido
        * leerla cuando el problema ya esta en pantalla.
        *
        * Reportado en terreno: el punto 6 esta al fondo de un pasillo sin
        * salida —se entra derecho y se sale haciendo una U—. Si el escaneo
        * falla ahi, la pantalla seguia pidiendo el 6 y el guardia, que ya
        * camino de vuelta, tenia que rehacer el pasillo entero.
        *
        * No lo perdona: el punto vuelve a salir cuando ya no queda otro, y si
        * igual no se puede marcar, la ronda se cierra incompleta con su
        * porcentaje real. Una cosa es darle una salida al guardia y otra es
        * darle una forma de fingir que recorrio.
        */}
      {siguiente && onDejarParaDespues ? (
        <button
          className="guardia-boton-secundario ancho dejar-para-despues"
          type="button"
          aria-label={`Posponer punto · ${siguiente.name}`}
          onClick={onDejarParaDespues}
          disabled={ocupado}
        >
          Posponer
        </button>
      ) : null}

      <ol className="guardia-puntos">
        {puntos.map((punto) => (
          <Punto
            key={punto.id}
            punto={punto}
            registro={registros[punto.id]}
            gpsSinAviso={gpsSinAviso}
            esSiguiente={punto.id === siguiente?.id}
            saltado={saltados.includes(punto.id) && registros[punto.id] === undefined}
            exigeFoto={puntoExigeFoto(punto, politicaFoto)}
            fotoGuardada={fotosGuardadas?.has(registros[punto.id]?.clientScanId ?? '') ?? false}
          />
        ))}
      </ol>
    </section>
  );
}

function Punto({
  punto,
  registro,
  gpsSinAviso,
  esSiguiente,
  saltado,
  exigeFoto,
  fotoGuardada,
}: {
  punto: PuntoRuta;
  registro: RegistroPunto | undefined;
  gpsSinAviso?: ReadonlySet<string>;
  esSiguiente: boolean;
  saltado: boolean;
  exigeFoto: boolean;
  fotoGuardada: boolean;
}) {
  const idGps = idGpsRevisable(registro);
  const gpsIncierto = registro?.confirmado && registro.estado === 'con_anomalia' &&
    (soloGpsIncierto(registro.anomalias) || (idGps && gpsSinAviso?.has(idGps)));
  const estado = gpsIncierto ? 'escaneado' : registro?.estado ?? 'pendiente';
  // La deuda es la que quedó escrita al escanear, no la que se calcula ahora: un
  // recinto que abrió mientras tanto no borra una evidencia que faltó.
  const debeFoto = registro
    ? registro.fotoRequerida === true && !registro.fotoSubida
    : exigeFoto;
  return (
    <li
      className={`guardia-punto ${estado}${esSiguiente ? ' siguiente' : ''}`}
      {...(esSiguiente ? { 'aria-current': 'step' as const } : {})}
    >
      <span className="guardia-punto-orden" aria-hidden="true">
        {punto.position}
      </span>
      <span className="guardia-punto-cuerpo">
        <strong>{punto.name}</strong>
        <span className="guardia-punto-estados">
          <span className={`guardia-chip ${estado}`}>{TEXTO_ESTADO[estado]}</span>
          {/* Se dice con todas las letras para que el guardia no crea que se
              perdio: sigue contando y sigue faltando. */}
          {saltado ? <span className="guardia-chip saltado">Para el final</span> : null}
          {/* Solo se marca el QR. Poner también "NFC" en cada punto llenaría la
              lista con una etiqueta que no dice nada: NFC es lo normal y lo que
              hay que ver de un vistazo es la excepción. */}
          {registro?.metodo === 'qr' ? (
            <span className="guardia-chip por-qr">Por {ETIQUETA_METODO.qr}</span>
          ) : null}
          {debeFoto ? (
            <span className="guardia-chip foto">
              {fotoGuardada ? 'Foto guardada' : registro ? 'Falta la foto' : 'Pide foto'}
            </span>
          ) : null}
        </span>
        {!gpsIncierto && registro?.anomalias.map((codigo) => (
          <small className="guardia-punto-anomalia" key={codigo}>
            {describirAnomalia(codigo)}
          </small>
        ))}
      </span>
    </li>
  );
}

const TEXTO_ESTADO = {
  pendiente: 'Pendiente',
  escaneado: 'Escaneado',
  con_anomalia: 'Escaneado con observación',
} as const;
