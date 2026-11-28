import { rondasConEvidenciaAlCerrar } from './guard-end-day-evidence';
import { estadoTareasInicial } from './guard-tareas-modelo';
import type { FotoPendiente } from './guard-photo-store';

const antigua = '00000000-0000-4000-8000-000000000001';
const activa = '00000000-0000-4000-8000-000000000002';
const local = {
  length: 1, key: () => 'sentrycore.guard.patrol.v1:' + antigua, getItem: () => null,
};
const foto: FotoPendiente = { clientEventId: 'captura', destino: 'escaneo', serverId: null, takenAtDevice: '' };

it('omite el historial al terminar la jornada sin evidencia pendiente', () => {
  const terminada = { ...estadoTareasInicial(antigua), enviadas: ['tarea-aceptada'] };
  expect([...rondasConEvidenciaAlCerrar([terminada], local, []).keys()]).toEqual([]);
});

it('incluye una foto localizada o un borrador durable aunque falte el registro local de la ronda', () => {
  expect([...rondasConEvidenciaAlCerrar([], local, [{ ...foto, patrolId: activa }]).keys()]).toEqual([activa]);
  const borrador = { ...estadoTareasInicial(activa), borradores: {
    tarea: { value: '', clientScanId: 'punto', fotos: [{ clientPhotoId: 'pendiente' }] },
  } };
  expect(rondasConEvidenciaAlCerrar([borrador], local, []).get(activa)).toEqual(borrador);
});

it('conserva las rondas candidatas para recuperar fotos antiguas sin identificador', () => {
  expect(new Set(rondasConEvidenciaAlCerrar([estadoTareasInicial(activa)], local, [foto]).keys()))
    .toEqual(new Set([activa, antigua]));
});
