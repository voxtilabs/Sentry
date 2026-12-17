import { esperarEscaneosDeRonda, pedirApi, sincronizar } from './guard-outbox';
import { sincronizarTareasGuardadas } from './guard-tareas-flujo';
import { cargarEstadoTareas, modificarEstadoTareas } from './guard-tareas-modelo';
jest.mock('./guard-outbox', () => ({ esperarEscaneosDeRonda: jest.fn(), pedirApi: jest.fn(), sincronizar: jest.fn() }));
jest.mock('./guard-tareas-flujo', () => ({ sincronizarTareasGuardadas: jest.fn() }));
jest.mock('./guard-tareas-modelo', () => ({ cargarEstadoTareas: jest.fn(), modificarEstadoTareas: jest.fn() }));
beforeEach(() => { jest.clearAllMocks(); jest.mocked(pedirApi).mockResolvedValue(new Response('{}', { status: 503 })); jest.mocked(cargarEstadoTareas).mockReturnValue({ patrolId: 'ronda', cola: [], enviadas: [] }); });
import { confirmarTerminoDeRonda, cerrarRondaManualmente, enviarTareasAlTerminar } from './guard-round-finish';

describe('término de ronda después de trabajar sin conexión',()=>{
  it('confirma una sola vez y vuelve al documento del inicio manteniendo la sesión',async()=>{
    const order:string[]=[],navegar=jest.fn((path:string)=>{order.push(path)});
    const pedir=jest.fn(async()=>{order.push('confirmado');return Response.json({ completed: true })});
    await confirmarTerminoDeRonda('/api','ronda',navegar,pedir);
    expect(pedir).toHaveBeenCalledTimes(1);
    expect(pedir).toHaveBeenCalledWith('/api','/guard/patrols/ronda/confirm-flow',
      expect.objectContaining({ method:'POST', signal: expect.any(AbortSignal) }));
    expect(modificarEstadoTareas).toHaveBeenCalled();
    expect(sincronizar).toHaveBeenCalledWith('/api');
    expect(sincronizarTareasGuardadas).toHaveBeenCalled();
    expect(order).toEqual(['confirmado','/app/guardia']);
  });
  it('no confirma el cierre ni navega mientras quede una foto sin acuse', async () => {
    jest.mocked(cargarEstadoTareas).mockReturnValue({ patrolId: 'ronda', cola: [], enviadas: [],
      borradores: { tarea: { value: '', clientScanId: 'scan', fotos: [{ clientPhotoId: 'foto' }] } } });
    const pedir = jest.fn(), navegar = jest.fn();
    await expect(confirmarTerminoDeRonda('/api', 'ronda', navegar, pedir)).rejects.toThrow('siguen guardadas');
    expect(pedir).not.toHaveBeenCalled();
    expect(navegar).not.toHaveBeenCalled();
  });
  it('conserva el formulario si faltan tareas o falla la conexión',async()=>{
    const navegar=jest.fn();
    await expect(confirmarTerminoDeRonda('/api','ronda',navegar,async()=>new Response('{"message":"Faltan tareas"}',{status:409}))).rejects.toThrow('Faltan tareas');
    await expect(confirmarTerminoDeRonda('/api','ronda',navegar,async()=>{throw new Error('Sin red')})).rejects.toThrow('Sin red');
    expect(navegar).not.toHaveBeenCalled();
  });
});

describe('cierre manual con evidencia incompleta',()=>{
  it('conserva la intención y cierra sin esperar fotos ni respuestas pendientes',async()=>{
    const orden:string[]=[],navegar=jest.fn(()=>orden.push('inicio'));
    jest.mocked(modificarEstadoTareas).mockImplementation(async()=>{orden.push('guardado');return {patrolId:'ronda',cola:[],enviadas:[]}});
    jest.mocked(esperarEscaneosDeRonda).mockImplementationOnce(async () => { orden.push('marcas'); });
    const pedir=jest.fn(async()=>{orden.push('cierre');return Response.json({ id: 'ronda', status: 'incompleta' })});
    await cerrarRondaManualmente('/api','ronda',navegar,{},pedir);
    expect(orden).toEqual(['guardado','marcas','cierre','inicio']);
    expect(pedir).toHaveBeenCalledWith('/api','/guard/patrols/ronda/finish-early',expect.objectContaining({method:'POST'}));
    expect(sincronizarTareasGuardadas).not.toHaveBeenCalled();
  });
  it('mantiene abierta la ronda si el servidor aún no tiene las marcas que se capturaron', async () => {
    jest.mocked(esperarEscaneosDeRonda).mockRejectedValueOnce(new Error('Tus puntos siguen guardados.'));
    const navegar = jest.fn();
    const pedir = jest.fn();
    await expect(cerrarRondaManualmente('/api', 'ronda', navegar, {}, pedir)).rejects.toThrow('puntos siguen guardados');
    expect(pedir).not.toHaveBeenCalled();
    expect(navegar).not.toHaveBeenCalled();
  });
  it('si no hay red conserva el trabajo y permite reintentar sin salir',async()=>{
    const navegar=jest.fn();
    await expect(cerrarRondaManualmente('/api','ronda',navegar,{},async()=>{throw Error('Sin señal')})).rejects.toThrow('Sin señal');
    expect(modificarEstadoTareas).toHaveBeenCalled();expect(navegar).not.toHaveBeenCalled();
  });
  it('el envío de evidencia incompleta permite fotos ya recibidas pero no descarta una pendiente',async()=>{
    const state={patrolId:'ronda',cola:[],enviadas:[],borradores:{tarea:{value:'',clientScanId:'scan',fotos:[{clientPhotoId:'foto',photoId:'server-photo'}]}}};
    jest.mocked(cargarEstadoTareas).mockReturnValue(state);
    await expect(enviarTareasAlTerminar('/api','ronda',{permitirIncompletas:true})).resolves.toBeUndefined();
    jest.mocked(cargarEstadoTareas).mockReturnValue({...state,borradores:{tarea:{...state.borradores.tarea,fotos:[{clientPhotoId:'foto'}]}}});
    await expect(enviarTareasAlTerminar('/api','ronda',{permitirIncompletas:true})).rejects.toThrow();
  });
});

describe('el cierre solo descarta la copia activa con el acuse de su propia ronda', () => {
  const previa = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const datos = new Map<string, string>();
  const clave = 'sentrycore.guard.active-round.v1';
  beforeEach(() => {
    datos.clear();
    datos.set(clave, JSON.stringify({ patrol: { id: 'actual' } }));
    Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), {
      localStorage: {
        getItem: (k: string) => datos.get(k) ?? null, setItem: (k: string, s: string) => datos.set(k, s),
        removeItem: (k: string) => datos.delete(k),
      },
    }) });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (previa) Object.defineProperty(globalThis, 'window', previa);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  it.each(['<html>portal</html>', '{}', '{"id":"otra","status":"completada"}', '{"id":"actual","status":"en_curso"}'])(
    'no da por cerrado ante un 200 sin acuse válido (%s)', async body => {
      const navegar = jest.fn();
      await expect(cerrarRondaManualmente('/api', 'actual', navegar, {}, async () => new Response(body))).rejects.toThrow();
      expect(datos.has(clave)).toBe(true);
      expect(navegar).not.toHaveBeenCalled();
    });
  it('confirm-flow exige completed=true antes de salir', async () => {
    const navegar = jest.fn();
    await expect(confirmarTerminoDeRonda('/api', 'actual', navegar,
      async () => Response.json({ completed: false }))).rejects.toThrow();
    expect(datos.has(clave)).toBe(true);
    expect(navegar).not.toHaveBeenCalled();
  });
  it('un cierre tardío no borra la ronda que se inició después', async () => {
    const navegar = jest.fn();
    await cerrarRondaManualmente('/api', 'vieja', navegar, {}, async () => Response.json({
      id: 'vieja', status: 'completada',
    }));
    expect(datos.has(clave)).toBe(true);
    expect(navegar).not.toHaveBeenCalled();
  });
  it('una ronda libre con acuse confirmado deja de ofrecerse al perder la red', async () => {
    await cerrarRondaManualmente('/api', 'actual', jest.fn(), { freeRoam: true }, async () => Response.json({
      id: 'actual', status: 'completada',
    }));
    expect(datos.has(clave)).toBe(false);
  });
  it('un acuse perdido de cierre libre se recupera al reintentar la misma ronda ya completada', async () => {
    const navegar = jest.fn();
    const pedir = jest.fn()
      .mockResolvedValueOnce(Response.json({ message: 'Este recorrido ya está cerrado' }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ patrolId: 'actual', patrolStatus: 'completada' }));
    await cerrarRondaManualmente('/api', 'actual', navegar, { freeRoam: true }, pedir);
    expect(pedir).toHaveBeenLastCalledWith('/api', '/checklists/patrols/actual/template?includeScanIds=true',
      expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(datos.has(clave)).toBe(false);
    expect(navegar).toHaveBeenCalledTimes(1);
  });
  it.each([{ patrolId: 'otra', patrolStatus: 'completada' }, { patrolId: 'actual', patrolStatus: 'pausada' }, {}])(
    'conserva el recorrido libre si el 409 no se pudo verificar (%j)', async estado => {
      const navegar = jest.fn();
      const pedir = jest.fn()
        .mockResolvedValueOnce(Response.json({ message: 'Este recorrido ya está cerrado' }, { status: 409 }))
        .mockResolvedValueOnce(Response.json(estado));
      await expect(cerrarRondaManualmente('/api', 'actual', navegar, { freeRoam: true }, pedir))
        .rejects.toThrow('Este recorrido ya está cerrado');
      expect(datos.has(clave)).toBe(true);
      expect(navegar).not.toHaveBeenCalled();
    });
  it('no sube la foto de otra ronda al coincidir el identificador de un punto recuperado', async () => {
    const fotos = await import('./guard-photo-store');
    const subir = await import('./guard-evidence-upload');
    const { estadoInicial, registrarEscaneo, guardarEstadoRonda } = await import('./guard-shift-state');
    const clientScanId = 'desde-servidor:punto';
    guardarEstadoRonda(registrarEscaneo(estadoInicial('actual'), {
      checkpointId: 'punto', clientScanId, anomalias: [], confirmado: true, scannedAt: 'hora', metodo: 'nfc',
    }));
    jest.spyOn(fotos, 'listarPendientes').mockResolvedValue([
      { destino: 'escaneo', patrolId: 'otra', clientEventId: clientScanId, serverId: 'marca-otra', takenAtDevice: 'hora' },
    ]);
    const enviar = jest.spyOn(subir, 'subirFotoPersistida').mockResolvedValue(true);
    await enviarTareasAlTerminar('/api', 'actual');
    expect(enviar).not.toHaveBeenCalled();
  });
});
