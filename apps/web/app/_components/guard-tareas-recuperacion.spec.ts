import { pedirApi } from './guard-outbox';
import { sincronizarTareasGuardadas } from './guard-tareas-flujo';
import { estadoTareasInicial, type EstadoTareas } from './guard-tareas-modelo';
import { recuperarTareasGuardadas, tareasGuardadasConTrabajo } from './guard-tareas-recuperacion';
import { EvidenciaRondaPendiente, enviarTareasAlTerminar } from './guard-round-finish';
import { escribirJson, leerJson } from './guard-storage';

jest.mock('./guard-outbox', () => ({ pedirApi: jest.fn() }));
jest.mock('./guard-tareas-flujo', () => ({ sincronizarTareasGuardadas: jest.fn() }));
jest.mock('./guard-round-finish', () => ({ ...jest.requireActual('./guard-round-finish'), enviarTareasAlTerminar: jest.fn() }));
jest.mock('./guard-storage', () => ({ ...jest.requireActual('./guard-storage'), leerJson: jest.fn(), escribirJson: jest.fn() }));
const pedir = jest.mocked(pedirApi), sincronizar = jest.mocked(sincronizarTareasGuardadas);
const propia = 'a0000000-0000-4000-8000-000000000007';
const ajena = 'b0000000-0000-4000-8000-000000000007';
const pendiente = (patrolId: string): EstadoTareas => ({ ...estadoTareasInicial(patrolId), cola: [{
  itemId: 'tarea', checkpointId: 'punto', value: 'foto', respondidaAt: 'ahora', exigeFoto: true,
  clientScanId: 'scan-cliente', fotos: [{ clientPhotoId: 'foto-cliente' }], estado: 'pendiente',
}] });
beforeEach(() => jest.resetAllMocks());
describe('recuperación tras cerrar una ronda y volver a la portada sin asignación', () => {
  it('tras un cierre manual sube lo capturado sin exigir completar la respuesta',async()=>{
    pedir.mockResolvedValue(new Response(JSON.stringify({patrolStatus:'incompleta',syncScans:[]})));
    await recuperarTareasGuardadas('/api',[pendiente(propia)]);
    expect(enviarTareasAlTerminar).toHaveBeenCalledWith('/api',propia,{permitirIncompletas:true});
  });
  it('conserva una ronda cerrada con evidencia pendiente y sigue enviando las demás', async () => {
    const estados = [pendiente(propia), pendiente(ajena)];
    const antes = JSON.stringify(estados);
    pedir.mockImplementation(async () => new Response(JSON.stringify({ patrolStatus: 'completada' })));
    jest.mocked(enviarTareasAlTerminar)
      .mockRejectedValueOnce(new EvidenciaRondaPendiente('Falta asociar una foto'))
      .mockResolvedValueOnce(undefined);

    await expect(recuperarTareasGuardadas('/api', estados)).resolves.toEqual(new Set([propia]));
    expect(enviarTareasAlTerminar).toHaveBeenNthCalledWith(2, '/api', ajena, { permitirIncompletas: true });
    expect(JSON.stringify(estados)).toBe(antes);
  });
  it('un borrador con foto ya recibida no se vuelve a reenviar para siempre',()=>{
    const estado={...estadoTareasInicial(propia),borradores:{tarea:{value:'',clientScanId:'scan',fotos:[{clientPhotoId:'foto',photoId:'recibo'}]}}};
    const data=JSON.stringify(estado);
    expect(tareasGuardadasConTrabajo({length:1,key:()=>`sentrycore.guard.tareas.v1:${propia}`,getItem:()=>data})).toEqual([]);
  });
  it('encuentra trabajo entre las rondas guardadas sin ofrecer plantillas o JSON corrupto', () => {
    const filas = new Map([
      ['sentrycore.guard.tareas.v1:'+propia, JSON.stringify(pendiente(propia))],
      ['sentrycore.guard.tareas.v1:'+ajena, JSON.stringify(estadoTareasInicial(ajena))],
      ['sentrycore.guard.tareas.v1:corrupta', '{'],
      ['sentrycore.guard.tareas.plantilla.v1:'+propia, '{}'],
    ]);
    const states = tareasGuardadasConTrabajo({ length: filas.size,
      key: (i) => [...filas.keys()][i] ?? null, getItem: (key) => filas.get(key) ?? null });
    expect(states.map((s) => s.patrolId)).toEqual([propia]);
  });
  it('recupera los ids de escaneos del servidor aunque la ronda ya no sea la activa', async () => {
    pedir.mockResolvedValue({ ok: true, status: 200, json: async () => ({ syncScans: [{
      clientScanId: 'scan-cliente', scanId: 'scan-servidor',
    }] }) } as Response);
    await recuperarTareasGuardadas('/api', [pendiente(propia)]);
    expect(pedir).toHaveBeenCalledWith('/api', `/checklists/patrols/${propia}/template?includeScanIds=true`,
      { signal: expect.any(AbortSignal) });
    expect(sincronizar).toHaveBeenCalledWith('/api', propia, {
      'scan-cliente': { clientScanId: 'scan-cliente', scanId: 'scan-servidor' },
    });
  });
  it('una ronda que no pertenece a la sesión no envía fotos ni respuestas y conserva su trabajo', async () => {
    pedir.mockResolvedValue({ ok: false, status: 404 } as Response);
    const estados = [pendiente(ajena)], antes = JSON.stringify(estados), descartadas = new Set<string>();
    await recuperarTareasGuardadas('/api', estados, undefined, { descartadas });
    await recuperarTareasGuardadas('/api', estados, undefined, { descartadas });
    expect(sincronizar).not.toHaveBeenCalled();
    expect(enviarTareasAlTerminar).not.toHaveBeenCalled();
    expect(pedir).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(estados)).toBe(antes);
  });
  it('consulta el lote de rondas y solo pide plantillas que pertenecen a la sesión', async () => {
    const estados = [pendiente(propia), pendiente(ajena)];
    const antes = JSON.stringify(estados);
    pedir.mockResolvedValueOnce(new Response(JSON.stringify({ patrolIds: [propia] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ patrolStatus: 'completada' })));
    await recuperarTareasGuardadas('/api', estados, undefined, { recoveryScope: 'empresa:guardia-A' });
    expect(pedir).toHaveBeenNthCalledWith(1, '/api', '/checklists/patrols/recovery-scope',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ patrolIds: [propia, ajena] }) }));
    expect(pedir).toHaveBeenNthCalledWith(2, '/api', `/checklists/patrols/${propia}/template?includeScanIds=true`,
      { signal: expect.any(AbortSignal) });
    expect(pedir).toHaveBeenCalledTimes(2);
    expect(enviarTareasAlTerminar).toHaveBeenCalledWith('/api', propia, { permitirIncompletas: true });
    expect(JSON.stringify(estados)).toBe(antes);
  });
  it('al recargar evita repetir un rechazo reciente y separa el trabajo por guardia', async () => {
    const almacenamiento = new Map<string, unknown>();
    jest.mocked(leerJson).mockImplementation(<T>(key: string, fallback: T) => (almacenamiento.get(key) ?? fallback) as T);
    jest.mocked(escribirJson).mockImplementation((key, data) => { almacenamiento.set(key, data); });
    pedir.mockResolvedValueOnce(new Response(JSON.stringify({ patrolIds: [] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ patrolIds: [ajena] })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ patrolStatus: 'completada' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ patrolIds: [] })));
    const estados = [pendiente(ajena)];
    const ahora = jest.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      await recuperarTareasGuardadas('/api', estados, undefined, { recoveryScope: 'empresa:guardia-A' });
      await recuperarTareasGuardadas('/api', estados, undefined, { recoveryScope: 'empresa:guardia-A' });
      expect(pedir).toHaveBeenCalledTimes(1);
      expect(pedir).toHaveBeenNthCalledWith(1, '/api', '/checklists/patrols/recovery-scope',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ patrolIds: [ajena] }) }));
      await recuperarTareasGuardadas('/api', estados, undefined, { recoveryScope: 'empresa:guardia-B' });
      expect(pedir).toHaveBeenNthCalledWith(3, '/api', `/checklists/patrols/${ajena}/template?includeScanIds=true`,
      { signal: expect.any(AbortSignal) });
      expect(enviarTareasAlTerminar).toHaveBeenCalledTimes(1);
      ahora.mockReturnValue(1_000 + 30 * 60_000);
      await recuperarTareasGuardadas('/api', estados, undefined, { recoveryScope: 'empresa:guardia-A' });
      expect(pedir).toHaveBeenCalledTimes(4);
    } finally {
      ahora.mockRestore();
    }
  });
  it('un 401 pausa el lote y permite volver a recuperar tras renovar la sesión', async () => {
    pedir.mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockImplementation(async () => new Response(JSON.stringify({ patrolStatus: 'completada' })));
    const estados = [pendiente(propia), pendiente(ajena)];
    const opciones = { descartadas: new Set<string>() };
    await recuperarTareasGuardadas('/api', estados, undefined, opciones);
    expect(pedir).toHaveBeenCalledTimes(1);
    await recuperarTareasGuardadas('/api', estados, undefined, opciones);
    expect(enviarTareasAlTerminar).toHaveBeenCalledTimes(2);
  });
  it('recupera el alias del punto de una ronda anterior sin reemplazar los ids reales', async () => {
    pedir.mockResolvedValue(new Response(JSON.stringify({ syncScans: [
      { checkpointId: 'punto', clientScanId: 'original', scanId: 'primero' },
      { checkpointId: 'punto', clientScanId: 'repetido', scanId: 'segundo' },
    ] })));
    await recuperarTareasGuardadas('/api', [pendiente(propia)]);
    expect(sincronizar).toHaveBeenCalledWith('/api', propia, {
      original: { checkpointId: 'punto', clientScanId: 'original', scanId: 'primero' },
      repetido: { checkpointId: 'punto', clientScanId: 'repetido', scanId: 'segundo' },
      'desde-servidor:punto': { checkpointId: 'punto', clientScanId: 'desde-servidor:punto', scanId: 'primero' },
    });
  });
  it('el panel de la ronda activa conserva su propio proceso de sincronización', async () => {
    await recuperarTareasGuardadas('/api', [pendiente(propia)], propia);
    expect(pedir).not.toHaveBeenCalled();
    expect(sincronizar).not.toHaveBeenCalled();
  });
});

it.each(['red', 'json', 'servidor'])('una ronda con fallo de %s no deja a la siguiente sin enviar', async fallo => {
  pedir.mockImplementationOnce(async () => {
    if (fallo === 'red') throw new TypeError('NetworkError');
    return new Response('{', { status: fallo === 'json' ? 200 : 503 });
  }).mockResolvedValueOnce(new Response(JSON.stringify({ patrolStatus: 'incompleta' })));
  const sinEnviar = await recuperarTareasGuardadas('/api', [pendiente(propia), pendiente(ajena)]);
  expect(sinEnviar).toEqual(new Set([propia]));
  expect(enviarTareasAlTerminar).toHaveBeenCalledWith('/api', ajena, { permitirIncompletas: true });
});
