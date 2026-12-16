import { fotosDeRonda, contarFotosDeRonda } from './guard-round-photos';
import { estadoInicial } from './guard-shift-state';
import { estadoTareasInicial } from './guard-tareas-modelo';
import { resumirSync } from './sync-estado';

const foto = {clientEventId:'f', destino:'tarea' as const, takenAtDevice:'2026-12-15T00:00:00Z', serverId:null};
it('en un teléfono compartido no cuenta pendientes de otra ronda ni fotos sin vínculo', () => {
  const propia = {...foto, patrolId:'b'};
  const fotos = [{...foto, patrolId:'a'}, foto, propia];
  expect(fotosDeRonda(fotos, estadoInicial('b'))).toEqual([propia]);
  expect(fotos).toHaveLength(3);
});
it('una foto del borrador y del almacén cuenta una vez hasta su acuse', () => {
  const tareas = {...estadoTareasInicial('b'), borradores:{i:{value:'',clientScanId:'s',fotos:[{clientPhotoId:'f'}]}}};
  expect(contarFotosDeRonda([], tareas)).toBe(1);
  expect(contarFotosDeRonda([foto], tareas)).toBe(1);
  Object.assign(tareas.borradores.i.fotos[0]!, {photoId:'ok'});
  expect(contarFotosDeRonda([foto], tareas)).toBe(0);
});
it('no anuncia Todo subido si aún hay evidencia, y da prioridad a los rechazos', () => {
  const estado = {pendientes:0,rechazadas:0,sincronizando:false,fallo:false,enLinea:true,fotosGuardadas:true};
  expect(resumirSync(estado).titulo).toBe('Fotos guardadas');
  expect(resumirSync({...estado,rechazadas:1}).estado).toBe('error');
  expect(resumirSync({...estado,fotosGuardadas:false}).titulo).toBe('Todo subido');
});
