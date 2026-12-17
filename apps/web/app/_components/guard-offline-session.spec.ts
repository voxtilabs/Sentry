import {
  rememberEntrance, forgetOfflineSession, readEntrance, rememberOfflineRound, readOfflineRound,
  forgetOfflineRound,
} from './guard-offline-session';
import type { GuardShiftData } from './guard-shift';
import { estadoInicial, recuperarEstadoSinConexion, registrarEscaneo } from './guard-shift-state';
import type { VisitsContext } from './visits';

const before = Object.getOwnPropertyDescriptor(globalThis, 'window');
const values = new Map<string,string>();
const storage = {
  getItem: (key:string) => values.get(key) ?? null,
  setItem: (key:string,value:string) => values.set(key,value),
  removeItem:(key:string) => values.delete(key),
};
const scope='t:g';
const context:VisitsContext={
  tenantId:'t',actorId:'g',notice:'Información de ingreso',retentionDays:30,
  sites:[{id:'1',name:'Sitio A',branchName:'A'},{id:'2',name:'Sitio B',branchName:'B'}],
};
function round(recoveryScope=scope):GuardShiftData {
  return {
    recoveryScope,hasAssignment:true,
    shift:{scheduledStartAt:new Date().toISOString(),scheduledEndAt:new Date(Date.now()+4*3600000).toISOString()},
    patrol:{id:'p',siteName:'Sitio B',routeName:'Ruta',status:'en_curso',estimatedDurationMin:20,
      completedCheckpointCount:0,checkpoints:[{id:'c',name:'Norte',position:1,tagHashes:['hash']}]},
    synchronization:{pendingItems:2},
  };
}
beforeAll(()=>{
  Object.defineProperty(globalThis,'window',{configurable:true,value:{localStorage:storage}});
});
beforeEach(()=>{values.clear();jest.useFakeTimers();jest.setSystemTime(new Date('2026-12-17T09:00:00Z'));});
afterEach(()=>{jest.useRealTimers();jest.restoreAllMocks();});
afterAll(()=>{
  if (before) Object.defineProperty(globalThis,'window',before);
  else Reflect.deleteProperty(globalThis,'window');
});
it('recuerda solo el recinto elegido y los campos públicos del aviso, nunca otros datos de una visita',()=>{
  const extra={...context,run:'privado',guard:'privado',sites:context.sites.map(s=>({...s,phone:'privado'}))};
  rememberEntrance(extra,scope,'2');
  expect(readEntrance()?.context).toEqual({...context,sites:context.sites.slice(1)});
  expect([...values.values()].join('')).not.toContain('privado');
});
it.each([['otro:g','2'],['t:otro','2'],[scope,'3'],[scope,''],[undefined,'2']])(
  'rechaza un alcance o recinto distinto (%s, %s)',(actor,site)=>{
    rememberEntrance(context,scope,'2');
    rememberEntrance(context,actor,site);
    expect(readEntrance()).toBeNull();
  });
it('no conserva autorizaciones sin aviso o si los permisos se retiraron',()=>{
  rememberEntrance(context,scope,'2');
  rememberEntrance({...context,notice:''},scope,'2');
  expect(readEntrance()).toBeNull();
  rememberEntrance(context,scope,'2');
  rememberEntrance(null,scope,'2');
  expect(readEntrance()).toBeNull();
});
it('la apertura del respaldo no renueva el acceso ni permite retroceder el reloj',()=>{
  rememberEntrance(context,scope,'2');
  jest.advanceTimersByTime(12*3600000-1);
  expect(readEntrance()?.siteId).toBe('2');
  jest.advanceTimersByTime(1);
  expect(readEntrance()).toBeNull();
  rememberEntrance(context,scope,'2');
  jest.setSystemTime(Date.now()-5000);
  expect(readEntrance()).toBeNull();
});
it('el cierre de ronda mantiene portería y el cierre de sesión quita ambos accesos',()=>{
  rememberEntrance(context,scope,'2');
  rememberOfflineRound(round());
  expect(readOfflineRound()?.recoveryScope).toBe(scope);
  forgetOfflineRound();
  expect(readOfflineRound()).toBeNull();
  expect(readEntrance()?.siteId).toBe('2');
  rememberOfflineRound(round());
  forgetOfflineSession();
  expect(readEntrance()).toBeNull();
  expect(readOfflineRound()).toBeNull();
});
it('un acuse tardío no borra la ronda nueva y una vista antigua no resucita la cerrada',()=>{
  const original=round();
  const next=round();
  next.patrol!.id='siguiente';
  rememberOfflineRound(next);
  forgetOfflineRound('p');
  expect(readOfflineRound()?.patrol?.id).toBe('siguiente');
  rememberOfflineRound(original);
  expect(readOfflineRound()?.patrol?.id).toBe('siguiente');
  forgetOfflineRound('siguiente');
  rememberOfflineRound(next);
  expect(readOfflineRound()).toBeNull();
});
it('mantiene las huellas de la ronda sin persistir UIDs de etiquetas, nombres de guardias ni credenciales',()=>{
  const data=round();
  Object.assign(data.shift!,{fullName:'privado'});
  Object.assign(data.patrol!.checkpoints[0]!,{tagUids:['privado']});
  rememberOfflineRound({...data,...{cookie:'privado'}});
  expect(readOfflineRound()?.patrol?.checkpoints[0]?.tagHashes).toEqual(['hash']);
  expect([...values.values()].join('')).not.toContain('privado');
});
it('restaura la hora y las alertas mixtas desde la copia de la ronda sin escribir ni inventar un método', () => {
  const data = round();
  const scannedAt = '2026-12-17T09:00:00Z';
  const scanAnomalies = ['gps_impreciso', 'fuera_de_turno'];
  Object.assign(data.patrol!.checkpoints[0]!, { scannedAt, scanAnomalies });
  rememberOfflineRound(data);
  const escritura = jest.spyOn(storage, 'setItem');
  const copia = readOfflineRound()!.patrol!;
  expect(copia.checkpoints[0]).toMatchObject({ scannedAt, scanAnomalies });
  const recuperado = recuperarEstadoSinConexion(estadoInicial(copia.id), copia.checkpoints);
  expect(recuperado.puntos.c).toEqual({
    confirmado: true, estado: 'con_anomalia', anomalias: scanAnomalies,
    scannedAt, clientScanId: 'desde-servidor:c',
  });
  expect(escritura).not.toHaveBeenCalled();
});
it.each([false, true])('la copia anterior no desplaza ni mezcla alertas con una lectura local (confirmada %s)', confirmado => {
  const data = round();
  Object.assign(data.patrol!.checkpoints[0]!, {
    scannedAt: '2026-12-17T08:59:00Z', scanAnomalies: ['gps_impreciso', 'reloj_desfasado'],
  });
  rememberOfflineRound(data);
  const copia = readOfflineRound()!.patrol!;
  const local = registrarEscaneo(estadoInicial(copia.id), {
    checkpointId: 'c', clientScanId: 'cli', confirmado, metodo: 'qr', fotoRequerida: true,
    scannedAt: '2026-12-17T09:00:00Z', anomalias: confirmado ? ['sin_fix_gps'] : [],
  });
  expect(recuperarEstadoSinConexion(local, copia.checkpoints)).toEqual(local);
});
it('impide reanudar el contexto anterior si cambia el guardia en cualquier orden',()=>{
  rememberEntrance(context,scope,'2');
  rememberOfflineRound(round('t:h'));
  expect(readEntrance()).toBeNull();
  rememberEntrance(context,scope,'1');
  expect(readOfflineRound()).toBeNull();
});
it('con cuota de almacenamiento agotada no conserva el recinto de otra persona',()=>{
  rememberEntrance(context,scope,'2');
  jest.spyOn(storage,'setItem').mockImplementation(()=>{throw Error('quota');});
  rememberEntrance({...context,actorId:'h'},'t:h','1');
  expect(readEntrance()).toBeNull();
});
