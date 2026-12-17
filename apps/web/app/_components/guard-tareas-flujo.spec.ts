import * as almacen from './guard-photo-store';
import { guardarFoto, leerFoto, _reiniciarMemoria, anotarReciboFotoTarea, listarFotosDeTarea, listarPendientes } from './guard-photo-store';
import { adoptarFotosDeTareas, anticiparFotosDeTarea, alConfirmarMarcas, sincronizarTareasGuardadas } from './guard-tareas-flujo';
import { subirFotoDeTarea, enviarRespuestasDeTareas } from './guard-outbox';
import { cargarEstadoTareas, guardarEstadoTareas, responderTarea, estadoTareasInicial, _reiniciarTareasDurables,
  rehidratarTareasDurables, recuperarCapturasTareas, modificarEstadoTareas, tareaRespondida, type ItemTarea } from './guard-tareas-modelo';

jest.mock('./guard-outbox', () => ({ subirFotoDeTarea: jest.fn(), enviarRespuestasDeTareas: jest.fn() }));
const subir = jest.mocked(subirFotoDeTarea), enviar = jest.mocked(enviarRespuestasDeTareas);
const tarea: ItemTarea = { id: 'tarea', position: 1, label: '¿Acceso cerrado?', responseType: 'si_no',
  requiresPhoto: true, requiresPhotoOnFail: false, checkpointId: 'punto', photoMinCount: 2, photoMaxCount: 3 };
const registros = { punto: { clientScanId: 'cliente-scan', scanId: 'servidor-scan' } };
const mapa = new Map<string, string>();
const ventanaOriginal = globalThis.window;

it('solapa cuatro subidas, conserva el orden de los recibos y no pierde fotos ante una falla', async () => {
  let liberar!: () => void;
  const espera = new Promise<void>((r) => { liberar = r; });
  let activas = 0, maximas = 0;
  const fotos = Array.from({ length: 9 }, (_, i) => ({ clientPhotoId: `paralela-${i}` }));
  for (const [i, f] of fotos.entries()) await guardarFoto(f.clientPhotoId, new Blob(['foto']), String(i), 'servidor-scan', 'tarea');
  subir.mockImplementation(async (_api, _scan, _foto, fecha) => {
    activas++; maximas = Math.max(maximas, activas);
    await espera; activas--;
    return fecha === '3' ? { ok: false } : { ok: true, photoId: `servidor-${fecha}` };
  });
  const estado = { ...estadoTareasInicial('ronda'), borradores: {
    tarea: { value: 'si', clientScanId: 'cliente-scan', fotos },
  } };
  const pendiente = adoptarFotosDeTareas('/api', estado, registros);
  await new Promise<void>((r) => setImmediate(r));
  const antesDeResponder = activas;
  liberar();
  const resultado = await pendiente;
  expect(antesDeResponder).toBe(4);
  expect(maximas).toBe(4);
  expect(resultado.borradores!.tarea!.fotos.map((f) => f.photoId))
    .toEqual(fotos.map((_, i) => i === 3 ? undefined : `servidor-${i}`));
  expect(await leerFoto('paralela-3')).toBeDefined();
  expect(enviar).not.toHaveBeenCalled();
});
beforeEach(() => {
  mapa.clear(); _reiniciarMemoria(); _reiniciarTareasDurables(); jest.resetAllMocks();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), {
    localStorage: { getItem: (k: string) => mapa.get(k) ?? null, setItem: (k: string, v: string) => mapa.set(k, v) },
  }) });
  subir.mockImplementation(async (_api, _scan, _foto, at) => ({ ok: true, photoId: at }));
  enviar.mockImplementation(async (_api, _ronda, responses) => responses.map((r) => ({ itemId: r.itemId, status: 'aplicado' })));
});
afterEach(() => { Object.defineProperty(globalThis, 'window', { configurable: true, value: ventanaOriginal }); });
async function guardarDosFotos() {
  for (const id of ['foto-1', 'foto-2']) await guardarFoto(id, new Blob([id]), id, null, 'tarea');
  await guardarEstadoTareas({ ...estadoTareasInicial('ronda'), envioSolicitado: true, borradores: {
    tarea: { value: '', clientScanId: 'cliente-scan', fotos: [{ clientPhotoId: 'foto-1' }, { clientPhotoId: 'foto-2' }] },
  } });
}
describe('dos selecciones de la misma foto en una tarea', () => {
  const vinculo = { itemId: 'tarea', checkpointId: 'punto', clientScanId: 'cliente-scan' };
  const primera = '2026-12-01T00:00:01.000Z';
  const segunda = '2026-12-01T00:00:02.000Z';
  async function preparar(minimo: number, envioSolicitado = true) {
    await guardarFoto('original', new Blob(['foto']), primera, 'servidor-scan', 'tarea', 'ronda', vinculo);
    await guardarFoto('copia', new Blob(['foto']), segunda, null, 'tarea', 'ronda', vinculo);
    await guardarEstadoTareas(responderTarea({ ...estadoTareasInicial('ronda'), envioSolicitado }, {
      item: { ...tarea, photoMinCount: minimo }, value: 'si', respondidaAt: segunda,
      clientScanId: 'cliente-scan', fotos: [{ clientPhotoId: 'original' }, { clientPhotoId: 'copia' }],
    }));
    subir.mockResolvedValue({ ok: false });
  }
  it('tras un reinicio usa el recibo durable una sola vez y conserva los dos archivos hasta el acuse de respuesta', async () => {
    await preparar(1);
    await anotarReciboFotoTarea('original', 'recibo');
    _reiniciarTareasDurables();
    enviar.mockResolvedValueOnce(undefined);
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    expect(subir).not.toHaveBeenCalled();
    expect(enviar).toHaveBeenCalledWith('/api', 'ronda', [{
      itemId: 'tarea', value: 'si', respondedAtDevice: segunda, photoIds: ['recibo'],
    }]);
    expect((await leerFoto('original'))?.takenAtDevice).toBe(primera);
    expect(await leerFoto('copia')).toMatchObject({ takenAtDevice: segunda });
    expect((await leerFoto('copia'))?.photoId).toBeUndefined();
    expect(await listarPendientes()).toEqual([]);
    _reiniciarTareasDurables();
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    expect(subir).not.toHaveBeenCalled();
    expect(cargarEstadoTareas('ronda').enviadas).toEqual(['tarea']);
    expect(await leerFoto('original')).toBeUndefined();
    expect(await leerFoto('copia')).toBeUndefined();
  });
  it('si el mínimo es dos vuelve a pedir la foto distinta y preserva la selección anterior', async () => {
    await preparar(2, false);
    await anotarReciboFotoTarea('original', 'recibo');
    await anticiparFotosDeTarea('/api', 'ronda', registros);
    _reiniciarTareasDurables();
    await rehidratarTareasDurables();
    const estado = cargarEstadoTareas('ronda');
    expect(tareaRespondida(estado, 'tarea')).toBe(false);
    expect(estado.borradores?.tarea).toMatchObject({
      value: 'si', clientScanId: 'cliente-scan', fotos: [{ clientPhotoId: 'original', photoId: 'recibo' }],
    });
    await modificarEstadoTareas('ronda', e => ({ ...e, envioSolicitado: true }));
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    expect(subir).not.toHaveBeenCalled();
    expect(enviar).not.toHaveBeenCalled();
    expect(await leerFoto('copia')).toBeDefined();
    await guardarFoto('nueva', new Blob(['otra']), segunda, null, 'tarea', 'ronda', vinculo);
    await modificarEstadoTareas('ronda', e => responderTarea(e, {
      item: tarea, value: 'si', respondidaAt: segunda, clientScanId: 'cliente-scan',
      fotos: [...e.borradores!.tarea!.fotos, { clientPhotoId: 'nueva' }],
    }));
    subir.mockResolvedValueOnce({ ok: true, photoId: 'otro-recibo' });
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    expect(enviar).toHaveBeenCalledWith('/api', 'ronda', [{
      itemId: 'tarea', value: 'si', respondedAtDevice: segunda, photoIds: ['recibo', 'otro-recibo'],
    }]);
    expect(await leerFoto('copia')).toBeUndefined();
  });
  it('resuelve la respuesta si ambas subidas salieron juntas y solo una recibió acuse', async () => {
    await preparar(1);
    subir.mockImplementation(async (_api, _scan, _foto, fecha) =>
      fecha === segunda ? { ok: true, photoId: 'recibo' } : { ok: false });
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    expect(cargarEstadoTareas('ronda').enviadas).toEqual(['tarea']);
    expect(enviar).toHaveBeenCalledWith('/api', 'ronda', [{
      itemId: 'tarea', value: 'si', respondedAtDevice: segunda, photoIds: ['recibo'],
    }]);
  });
  it.each(['original', 'copia'])('no borra el archivo si se sobrescribió la clave %s con la respuesta en vuelo', async id => {
    await preparar(1);
    await anotarReciboFotoTarea('original', 'recibo');
    enviar.mockImplementationOnce(async () => {
      await guardarFoto(id, new Blob(['otra']), segunda, null, 'tarea', 'ronda', vinculo);
      return [{ itemId: 'tarea', status: 'aplicado' }];
    });
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    expect(cargarEstadoTareas('ronda').enviadas).toEqual(['tarea']);
    expect(await (await leerFoto(id))?.blob.text()).toBe('otra');
    expect((await listarPendientes()).map(f => f.clientEventId)).toContain(id);
  });
  it('conserva la copia si el escaneo recuperado pertenece a otro punto', async () => {
    await preparar(1);
    await anotarReciboFotoTarea('original', 'recibo');
    const otro = { ...registros.punto, checkpointId: 'otro' };
    await sincronizarTareasGuardadas('/api', 'ronda', { otro });
    expect(enviar).not.toHaveBeenCalled();
    expect(await leerFoto('copia')).toBeDefined();
  });
  it.each([
    { bytes: 'fota' }, { itemId: 'otro' }, { checkpointId: 'otro' }, { clientScanId: 'otro' },
    { serverId: 'otro' }, { patrolId: 'otra' }, { destino: 'escaneo' as const }, { sinRecibo: true },
  ])('no acredita otra evidencia ni elimina el pendiente %j', async cambio => {
    await preparar(1);
    await guardarFoto('copia', new Blob([cambio.bytes ?? 'foto']), segunda, cambio.serverId ?? null,
      cambio.destino ?? 'tarea', cambio.patrolId ?? 'ronda', { ...vinculo, ...cambio });
    if (!cambio.sinRecibo) await anotarReciboFotoTarea('original', 'recibo');
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    expect(enviar).not.toHaveBeenCalled();
    expect(await leerFoto('copia')).toBeDefined();
    expect((await listarPendientes()).map(f => f.clientEventId)).toContain('copia');
  });
});
describe('fotos y cola de tareas al finalizar sin pérdida de evidencia', () => {
  it('la llegada tardía del id adelanta las dos fotos sin esperar al próximo ciclo y sin publicar la respuesta', async () => {
    await guardarDosFotos();
    await modificarEstadoTareas('ronda', e => responderTarea({...e, envioSolicitado:false}, {
      item:tarea, value:'si', respondidaAt:'ahora', clientScanId:'cliente-scan', fotos:e.borradores!.tarea!.fotos,
    }));
    await anticiparFotosDeTarea('/api', 'ronda', {});
    expect(subir).not.toHaveBeenCalled();
    await Promise.all([alConfirmarMarcas('/api', 'ronda', registros), alConfirmarMarcas('/api', 'ronda', registros)]);
    expect(subir).toHaveBeenCalledTimes(2);
    expect(enviar).not.toHaveBeenCalled();
    expect(await leerFoto('foto-2')).toBeDefined();
    await modificarEstadoTareas('ronda', e => ({...e, envioSolicitado:true}));
    await alConfirmarMarcas('/api', 'ronda',registros);
    expect(subir).toHaveBeenCalledTimes(2);
    expect(enviar).toHaveBeenCalledTimes(1);
  });
  it('anticipa solo fotos confirmadas y conserva los recibos aunque se reinicie antes del cierre', async () => {
    await guardarDosFotos();
    await modificarEstadoTareas('ronda', e => ({...e, envioSolicitado:false}));
    await anticiparFotosDeTarea('/api', 'ronda', registros);
    expect(subir).not.toHaveBeenCalled();
    await modificarEstadoTareas('ronda', e => responderTarea(e, {item:tarea, value:'si',
      respondidaAt:'ahora', clientScanId:'cliente-scan', fotos:e.borradores!.tarea!.fotos}));
    await anticiparFotosDeTarea('/api', 'ronda', {});
    expect(subir).not.toHaveBeenCalled();
    subir.mockResolvedValueOnce({ok:false});
    await Promise.all([anticiparFotosDeTarea('/api','ronda',registros), anticiparFotosDeTarea('/api','ronda',registros)]);
    expect(subir).toHaveBeenCalledTimes(2);
    expect(enviar).not.toHaveBeenCalled();
    expect(await leerFoto('foto-2')).toBeDefined();
    _reiniciarTareasDurables();
    await rehidratarTareasDurables();
    await modificarEstadoTareas('ronda', e => ({...e, envioSolicitado:true}));
    await sincronizarTareasGuardadas('/api','ronda',registros);
    expect(subir).toHaveBeenCalledTimes(3);
    expect(enviar).toHaveBeenCalledWith('/api','ronda',[{itemId:'tarea',value:'si',photoIds:['foto-1','foto-2']}]);
    expect(await listarPendientes()).toEqual([]);
  });
  it('la sincronización normal sin precarga espera al cierre para enviar el lote durable', async () => {
    await guardarDosFotos();
    await modificarEstadoTareas('ronda', (e) => ({ ...e, envioSolicitado: false }));
    const actual = cargarEstadoTareas('ronda');
    await guardarEstadoTareas(responderTarea(actual, { item: tarea, value: 'si', respondidaAt: 'ahora',
      clientScanId: 'cliente-scan', fotos: actual.borradores!.tarea!.fotos }));
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    _reiniciarTareasDurables();
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    expect(subir).not.toHaveBeenCalled();
    expect(enviar).not.toHaveBeenCalled();
    expect(await listarPendientes()).toHaveLength(2);
    await modificarEstadoTareas('ronda', (e) => ({ ...e, envioSolicitado: true }));
    _reiniciarTareasDurables();
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    expect(subir).toHaveBeenCalledTimes(2);
    expect(enviar).toHaveBeenCalledWith('/api', 'ronda', [{ itemId: 'tarea', value: 'si', photoIds: ['foto-1', 'foto-2'] }]);
    expect(await listarPendientes()).toEqual([]);
  });
  it('serializa cambios simultáneos sobre el estado más reciente aunque falle localStorage', async () => {
    await guardarDosFotos();
    window.localStorage.setItem = () => { throw new Error('Cuota agotada'); };
    await Promise.all(['primera', 'segunda'].map((id) => modificarEstadoTareas('ronda', (actual) => ({
      ...actual, borradores: { ...actual.borradores, [id]: { value: id, clientScanId: 'cliente-scan', fotos: [] } },
    }))));
    expect(Object.keys(cargarEstadoTareas('ronda').borradores!)).toEqual(['tarea', 'primera', 'segunda']);
    _reiniciarTareasDurables();
    await rehidratarTareasDurables();
    expect(Object.keys(cargarEstadoTareas('ronda').borradores!)).toEqual(['tarea', 'primera', 'segunda']);
  });
  it('un cierre brusco que revierte localStorage no pierde la respuesta confirmada en IndexedDB', async () => {
    await guardarDosFotos();
    const actual = cargarEstadoTareas('ronda');
    await guardarEstadoTareas(responderTarea(actual, { item: tarea, value: 'no', respondidaAt: 'ahora',
      clientScanId: 'cliente-scan', fotos: actual.borradores!.tarea!.fotos }));
    mapa.set('sentrycore.guard.tareas.v1:ronda', JSON.stringify(estadoTareasInicial('ronda')));
    _reiniciarTareasDurables(); // Proceso nuevo; el almacén durable permanece.
    await rehidratarTareasDurables();
    expect(cargarEstadoTareas('ronda').cola[0]?.fotos).toHaveLength(2);
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    expect(enviar).toHaveBeenCalledWith('/api', 'ronda', [{ itemId: 'tarea', value: 'no', photoIds: ['foto-1', 'foto-2'] }]);
  });
  it('recupera una captura huérfana de una tarea fotográfica inequívoca sin inventar respuestas escritas', () => {
    const item = { ...tarea, responseType: 'foto' as const };
    const base = { ...estadoTareasInicial('ronda'), borradores: { tarea: { value: '', clientScanId: 'cliente-scan', fotos: [{ clientPhotoId: 'f1' }] } } };
    const scans = [{ clientScanId: 'cliente-scan', scanId: 'servidor-scan', checkpointId: 'punto' }];
    const fotos = [{ clientEventId: 'f2', serverId: 'servidor-scan', destino: 'tarea' }];
    const recuperada = recuperarCapturasTareas(base, [item], scans, fotos);
    expect(recuperada.cola).toEqual([]);
    expect(recuperada.borradores?.tarea?.fotos).toHaveLength(2);
    expect(recuperarCapturasTareas(base, [item, { ...item, id: 'otra' }], scans, fotos)).toEqual(base);
    expect(recuperarCapturasTareas(base, [{ ...tarea, responseType: 'texto' }], scans, fotos).cola).toEqual([]);
  });
  it('recupera un recibo perdido y envía la otra foto aunque el UUID local del escaneo ya no coincida', async () => {
    await guardarDosFotos();
    await anotarReciboFotoTarea('foto-1', 'recibo-previo');
    await guardarFoto('foto-2', new Blob(['foto-2']), 'foto-2', 'servidor-scan', 'tarea', 'ronda');
    const base = cargarEstadoTareas('ronda');
    const respondida = responderTarea(base, { item: tarea, value: 'no', respondidaAt: 'ahora',
      clientScanId: 'cliente-anterior', fotos: base.borradores!.tarea!.fotos });
    const scans = [{ ...registros.punto, checkpointId: 'punto' }];
    await guardarEstadoTareas(recuperarCapturasTareas(respondida, [tarea], scans, await listarFotosDeTarea('ronda')));
    await sincronizarTareasGuardadas('/api', 'ronda', registros);

    expect(subir).toHaveBeenCalledTimes(1);
    expect(subir).toHaveBeenCalledWith('/api', 'servidor-scan', expect.any(Blob), 'foto-2', 'punto');
    expect(enviar).toHaveBeenCalledWith('/api', 'ronda', [{ itemId: 'tarea', value: 'no', photoIds: ['recibo-previo', 'foto-2'] }]);
    expect(await listarFotosDeTarea('ronda')).toEqual([]);
  });
  it('usa el escaneo guardado al repetir un punto y conserva las fotos de asociación ambigua', () => {
    const estado = responderTarea(estadoTareasInicial('ronda'), { item: tarea, value: 'si', respondidaAt: 'ahora',
      clientScanId: 'cliente-anterior', fotos: [{ clientPhotoId: 'captura' }] });
    const scans = [
      { clientScanId: 'primero', scanId: 'scan-1', checkpointId: 'punto' },
      { clientScanId: 'segundo', scanId: 'scan-2', checkpointId: 'punto' },
    ];
    const foto = { clientEventId: 'captura', serverId: 'scan-2', destino: 'tarea' };
    expect(recuperarCapturasTareas(estado, [tarea], scans, [foto]).cola[0]?.clientScanId).toBe('segundo');
    expect(recuperarCapturasTareas(estado, [tarea], scans, [{ ...foto, serverId: null }])).toEqual(estado);
    expect(recuperarCapturasTareas(estado, [tarea], scans.slice(0, 1), [{ ...foto, serverId: null }])).toEqual(estado);
    expect(recuperarCapturasTareas(estado, [tarea], scans.slice(0, 1), [foto]).cola[0]?.clientScanId).toBe('');
    const otroPunto = [{ clientScanId: 'cliente-anterior', scanId: 'scan-3', checkpointId: 'otro' }];
    expect(recuperarCapturasTareas(estado, [tarea], otroPunto, []).cola[0]?.clientScanId).toBe('');
  });
  it('no asigna el recibo que quedó tras confirmar otra tarea del mismo punto', () => {
    const estado = { ...estadoTareasInicial('ronda'), enviadas: ['anterior'] };
    const scans = [{ ...registros.punto, checkpointId: 'punto' }];
    const recibos = [{ clientEventId: 'captura-confirmada', serverId: 'servidor-scan', destino: 'tarea', photoId: 'recibo' }];
    expect(recuperarCapturasTareas(estado, [tarea, { ...tarea, id: 'anterior' }], scans, recibos)).toEqual(estado);
  });
  it('recupera la captura interrumpida usando su tarea y escaneo del punto', () => {
    const scans = [{ ...registros.punto, checkpointId: 'punto' }];
    const foto = { clientEventId: 'captura', serverId: null, destino: 'tarea',
      checkpointId: 'punto', itemId: tarea.id, clientScanId: 'cliente-scan' };
    const base = estadoTareasInicial('ronda');
    const recuperada = recuperarCapturasTareas(base, [tarea, { ...tarea, id: 'otra' }], scans, [foto]);
    expect(recuperada.borradores?.tarea?.fotos).toEqual([{ clientPhotoId: 'captura' }]);
    expect(recuperada.cola).toEqual([]);
    expect(recuperarCapturasTareas(base, [tarea], scans, [{ ...foto, checkpointId: 'otro' }])).toEqual(base);
  });
  it('sigue enviando las fotos de una tarea tras repetir el mismo punto', async () => {
    const scans = [
      { ...registros.punto, checkpointId: 'punto' },
      { clientScanId: 'repetido', scanId: 'scan-repetido', checkpointId: 'punto' },
    ];
    await guardarFoto('foto-1', new Blob(['primera']), 'foto-1', 'servidor-scan', 'tarea', 'ronda');
    await guardarFoto('foto-2', new Blob(['segunda']), 'foto-2', 'scan-repetido', 'tarea', 'ronda');
    const estado = responderTarea(estadoTareasInicial('ronda'), { item: tarea, value: 'si', respondidaAt: 'ahora',
      clientScanId: 'repetido', fotos: [{ clientPhotoId: 'foto-1' }, { clientPhotoId: 'foto-2' }] });
    await guardarEstadoTareas(recuperarCapturasTareas({ ...estado, envioSolicitado: true },
      [tarea], scans, await listarFotosDeTarea('ronda')));

    await sincronizarTareasGuardadas('/api', 'ronda', { punto: scans[1]! });

    expect(subir).toHaveBeenCalledWith('/api', 'servidor-scan', expect.any(Blob), 'foto-1', 'punto');
    expect(subir).toHaveBeenCalledWith('/api', 'scan-repetido', expect.any(Blob), 'foto-2', 'punto');
    expect(cargarEstadoTareas('ronda').enviadas).toEqual(['tarea']);
  });
  it('sube cada foto antes de responder y espera la pregunta para completar la tarea', async () => {
    await guardarDosFotos();
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    expect(subir).toHaveBeenCalledTimes(2);
    expect(enviar).not.toHaveBeenCalled();
    expect(await listarPendientes()).toEqual([]); // Fotos confirmadas, aunque aún falte contestar.
    const actual = cargarEstadoTareas('ronda');
    await guardarEstadoTareas(responderTarea(actual, { item: tarea, value: 'si', respondidaAt: 'ahora',
      clientScanId: 'cliente-scan', fotos: actual.borradores!.tarea!.fotos }));
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    expect(enviar).toHaveBeenCalledWith('/api', 'ronda', [{ itemId: 'tarea', value: 'si', photoIds: ['foto-1', 'foto-2'] }]);
    expect(subir).toHaveBeenCalledTimes(2);
    expect(await leerFoto('foto-1')).toBeUndefined();
  });
  it('sin conexión conserva fotos y respuesta; reconectar envía todo una sola vez', async () => {
    await guardarDosFotos();
    const actual = cargarEstadoTareas('ronda');
    await guardarEstadoTareas(responderTarea(actual, { item: tarea, value: 'no', respondidaAt: 'ahora',
      clientScanId: 'cliente-scan', fotos: actual.borradores!.tarea!.fotos }));
    subir.mockResolvedValue({ ok: false });
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    expect(enviar).not.toHaveBeenCalled();
    expect(await leerFoto('foto-1')).toBeDefined();
    expect(cargarEstadoTareas('ronda').cola).toHaveLength(1);
    subir.mockImplementation(async (_api, _scan, _foto, at) => ({ ok: true, photoId: at }));
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    expect(enviar).toHaveBeenCalledTimes(1);
    expect(cargarEstadoTareas('ronda').enviadas).toEqual(['tarea']);
    expect(cargarEstadoTareas('ronda').cola).toEqual([]);
  });
  it('recupera el recibo guardado antes de un cierre de app sin subir otra vez la foto', async () => {
    await guardarDosFotos();
    await anotarReciboFotoTarea('foto-1', 'id-ya-subido');
    await sincronizarTareasGuardadas('/api', 'ronda', registros);
    expect(subir).toHaveBeenCalledTimes(1);
    expect(cargarEstadoTareas('ronda').borradores!.tarea!.fotos[0]!.photoId).toBe('id-ya-subido');
  });
  it('una respuesta en vuelo no borra la foto de otra tarea capturada mientras tanto', async () => {
    let resolver!: (r: { itemId: string; status: 'aplicado' }[]) => void;
    let llego!: () => void;
    const inicio = new Promise<void>((r) => { llego = r; });
    enviar.mockImplementation(() => { llego(); return new Promise((r) => { resolver = r; }); });
    await guardarEstadoTareas(responderTarea({ ...estadoTareasInicial('ronda'), envioSolicitado: true }, { item: { ...tarea, requiresPhoto: false }, value: 'si', respondidaAt: 'ahora' }));
    const enviando = sincronizarTareasGuardadas('/api', 'ronda', registros);
    await inicio;
    await guardarEstadoTareas({ ...cargarEstadoTareas('ronda'), borradores: {
      otra: { value: 'Pendiente de explicación', clientScanId: 'otro-scan', fotos: [{ clientPhotoId: 'foto-nueva' }] },
    } });
    resolver([{ itemId: 'tarea', status: 'aplicado' }]);
    await enviando;
    expect(cargarEstadoTareas('ronda').borradores?.otra?.fotos).toEqual([{ clientPhotoId: 'foto-nueva' }]);
  });
});

it('recupera las fotos tras un fallo transitorio de IndexedDB sin reiniciar la pantalla', async () => {
  await guardarDosFotos();
  _reiniciarTareasDurables();
  mapa.clear();
  const lectura = jest.spyOn(almacen, 'leerTareasDurables').mockRejectedValueOnce(new Error('AbortError'));
  try {
    await expect(rehidratarTareasDurables()).rejects.toThrow('AbortError');
    const [estado] = await rehidratarTareasDurables();
    expect(estado?.borradores?.tarea?.fotos).toHaveLength(2);
    expect(lectura).toHaveBeenCalledTimes(2);
  } finally {
    lectura.mockRestore();
  }
});
