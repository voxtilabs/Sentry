'use client';

import { useRef, useState } from 'react';
import { GuardCameraInput, type PedirPermisoCamara } from './guard-camera-input';
import { procesarFoto } from './guard-photo';
import { guardarFoto, prepararFotoDeTarea } from './guard-photo-store';
import { nuevoUuid } from './guard-storage';
import {
  cargarEstadoTareas, cantidadesDeFotos, modificarEstadoTareas, responderTarea, tareaExigeFoto,
  tareasDelPuntoPorResponder, type BorradorTarea, type EstadoTareas, type ItemTarea,
} from './guard-tareas-modelo';

/** Una tarea a la vez: cámara → pregunta → guardado local, sin confirmaciones duplicadas. */
export function GuardTareasPunto({ nombrePunto, checkpointId, clientScanId, scanId,
  items, estado, foto, idDelEscaneo, onEstado, pedirPermisoCamara,
}: {
  apiUrl: string; nombrePunto: string; checkpointId: string; clientScanId: string; scanId?: string;
  items: readonly ItemTarea[]; estado: EstadoTareas;
  foto: { sitio: string; ruta: string; zonaHoraria?: string; objetivoBytes?: number };
  idDelEscaneo: () => string | undefined;
  onEstado: (estado: EstadoTareas) => void;
  pedirPermisoCamara?: PedirPermisoCamara;
}) {
  const [ocupada, setOcupada] = useState(false);
  const candado = useRef(false);
  const [aviso, setAviso] = useState<string>();
  const pendientes = tareasDelPuntoPorResponder(items, estado, checkpointId);
  const item = pendientes[0];
  if (!item) return null;
  const borrador = estado.borradores?.[item.id] ?? { value: '', clientScanId, fotos: [] };

  async function anotar(tarea: ItemTarea, cambio: Partial<BorradorTarea>) {
    const siguiente = await modificarEstadoTareas(estado.patrolId, (actual) => {
      const previo = actual.borradores?.[tarea.id] ?? { value: '', clientScanId, fotos: [] };
      return { ...actual, envioSolicitado: actual.envioSolicitado ?? false, borradores: { ...actual.borradores, [tarea.id]: { ...previo, ...cambio } } };
    });
    onEstado(siguiente);
    return siguiente;
  }

  async function completar(tarea: ItemTarea, value: string) {
    const actual = cargarEstadoTareas(estado.patrolId);
    const fotos = actual.borradores?.[tarea.id]?.fotos ?? [];
    if (!value.trim() || (tareaExigeFoto(tarea, value) && fotos.length < cantidadesDeFotos(tarea).min)) return;
    onEstado(await modificarEstadoTareas(estado.patrolId, (reciente) => responderTarea(reciente, { item: tarea, value,
      respondidaAt: new Date().toISOString(), clientScanId, fotos: reciente.borradores?.[tarea.id]?.fotos ?? fotos })));
  }

  async function responder(tarea: ItemTarea, value: string) {
    if (candado.current) return;
    candado.current = true;
    setOcupada(true);
    try {
      await anotar(tarea, { value });
      await completar(tarea, value);
    } catch {
      setAviso('No pudimos guardar la respuesta. Intenta de nuevo antes de continuar.');
    } finally {
      candado.current = false;
      setOcupada(false);
    }
  }

  async function capturar(tarea: ItemTarea, archivo: File) {
    if (candado.current) return;
    const actual = cargarEstadoTareas(estado.patrolId);
    const previas = actual.borradores?.[tarea.id]?.fotos ?? [];
    if (previas.length >= cantidadesDeFotos(tarea).max) return;
    candado.current = true;
    setOcupada(true);
    setAviso(undefined);
    try {
      const clientPhotoId = nuevoUuid();
      const tomadaAt = new Date().toISOString();
      const captura = await prepararFotoDeTarea(archivo, previas.map(f => f.clientPhotoId), () =>
        procesarFoto(archivo, { sitio: foto.sitio, ruta: foto.ruta, fecha: new Date(tomadaAt),
          ...(foto.zonaHoraria ? { zonaHoraria: foto.zonaHoraria } : {}),
          ...(foto.objetivoBytes ? { objetivoBytes: foto.objetivoBytes } : {}) }));
      if (!captura) {
        setAviso('Ya agregaste esta foto. Toma una distinta.');
        return;
      }
      await guardarFoto(clientPhotoId, captura.imagen, tomadaAt, scanId ?? idDelEscaneo() ?? null, 'tarea', estado.patrolId,
        { itemId: tarea.id, checkpointId, clientScanId, huellaOriginal: captura.huellaOriginal });
      const siguiente = await anotar(tarea, { fotos: [...previas, { clientPhotoId }] });
      const value = siguiente.borradores?.[tarea.id]?.value ?? '';
      if ((tarea.responseType === 'ok_falla' || tarea.responseType === 'si_no') && value) {
        await completar(tarea, value);
      }
      setAviso('Foto guardada.');
    } catch {
      setAviso('No pudimos guardar la foto. Vuelve a tomarla antes de continuar.');
    } finally {
      candado.current = false;
      setOcupada(false);
    }
  }

  return <section className="guardia-tareas-punto" aria-labelledby="guardia-tareas-titulo">
    <h2 id="guardia-tareas-titulo">Tareas de {nombrePunto}</h2>
    <p className="guardia-nota">{pendientes.length} {pendientes.length === 1 ? 'tarea pendiente' : 'tareas pendientes'}.</p>
    <TareaPuntoFormulario key={item.id} item={item} borrador={borrador} ocupada={ocupada}
      onFoto={(archivo) => void capturar(item, archivo)}
      onTexto={(value) => { void anotar(item, { value }).catch(() => setAviso('No pudimos guardar el texto en el teléfono. Intenta de nuevo.')); }}
      onResponder={(value) => void responder(item, value)}
      {...(pedirPermisoCamara ? { pedirPermisoCamara } : {})} />
    {aviso ? <p className="guardia-anuncio" role="status">{aviso}</p> : null}
  </section>;
}

/** El formulario permite comprobar el orden de los controles sin simular la red. */
export function TareaPuntoFormulario({ item, borrador, ocupada, onFoto, onTexto, onResponder, pedirPermisoCamara }: {
  item: ItemTarea; borrador: BorradorTarea; ocupada: boolean;
  onFoto: (archivo: File) => void; onTexto: (value: string) => void; onResponder: (value: string) => void;
  pedirPermisoCamara?: PedirPermisoCamara;
}) {
  const { min, max } = cantidadesDeFotos(item);
  const [texto, setTexto] = useState(borrador.value);
  const exigeFoto = tareaExigeFoto(item, borrador.value);
  const lista = !exigeFoto || borrador.fotos.length >= min;
  const binaria = item.responseType === 'ok_falla' || item.responseType === 'si_no';
  const campo = `tarea-${item.id}`;
  return <div className="guardia-tarea" aria-busy={ocupada}>
    <p className="guardia-tarea-label" id={campo}>{item.label}</p>
    {item.dueLocalTime ? <p className="guardia-nota">Hora de referencia: {item.dueLocalTime.slice(0, 5)}</p> : null}
    {exigeFoto ? <div className="guardia-tarea-fotos">
      <p className="guardia-nota" role="status">{borrador.fotos.length} de {max} fotos · mínimo {min}</p>
      {borrador.fotos.length < max ? <GuardCameraInput id={`${campo}-foto`} disabled={ocupada}
        etiqueta={borrador.fotos.length ? 'Agregar foto' : 'Tomar foto'} onFoto={onFoto}
        {...(pedirPermisoCamara ? { pedirPermiso: pedirPermisoCamara } : {})} /> : null}
      {!lista ? <p className="guardia-nota">Falta{min - borrador.fotos.length > 1 ? 'n' : ''} {min - borrador.fotos.length} {min - borrador.fotos.length === 1 ? 'foto' : 'fotos'}.</p> : null}
    </div> : null}
    {item.responseType === 'foto' ? <button className="guardia-boton-enviar ancho" type="button"
      disabled={ocupada || !lista} onClick={() => onResponder('foto')}>
      {ocupada ? 'Guardando…' : 'Enviar tarea'}
    </button> : null}
    {lista && item.responseType !== 'foto' ? <>
      {binaria ? <div className="guardia-ok-falla" role="group" aria-labelledby={campo}>
        <button className="guardia-boton-opcion" disabled={ocupada} type="button"
          onClick={() => onResponder(item.responseType === 'ok_falla' ? 'ok' : 'si')}>SÍ</button>
        <button className="guardia-boton-opcion" disabled={ocupada} type="button"
          onClick={() => onResponder(item.responseType === 'ok_falla' ? 'falla' : 'no')}>NO</button>
      </div> : <>
        {item.responseType === 'numero' ? <input className="guardia-entrada" aria-labelledby={campo} inputMode="decimal"
          maxLength={500} value={texto} onChange={(e) => { setTexto(e.target.value); onTexto(e.target.value); }} />
          : <textarea className="guardia-texto" aria-labelledby={campo} placeholder="Escribe tu respuesta"
            maxLength={500} rows={3} value={texto} onChange={(e) => { setTexto(e.target.value); onTexto(e.target.value); }} />}
        <button className="guardia-boton-enviar ancho" type="button" disabled={ocupada || !texto.trim()}
          onClick={() => onResponder(texto)}>{ocupada ? 'Guardando…' : 'Enviar'}</button>
      </>}
    </> : null}
    {ocupada ? <p className="guardia-nota" role="status">Guardando…</p> : null}
  </div>;
}
