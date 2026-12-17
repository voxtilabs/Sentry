import type { OperacionEnCola } from './guard-outbox';

export const OTRA_SESION = 'Este registro pendiente pertenece a otra sesión';
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** El alcance viene de /guard/home. No se infiere del último inicio de sesión. */
export function identidadDeCola(alcance?: string) {
  if (typeof alcance !== 'string') return;
  const partes = alcance.split(':');
  if (partes.length !== 2) return;
  const [expectedTenantId, expectedActorId] = partes;
  if (!expectedTenantId || !expectedActorId || !UUID.test(expectedTenantId) || !UUID.test(expectedActorId)) return;
  return { expectedTenantId, expectedActorId };
}

/** undefined = formato antiguo. Una identidad incompleta nunca se considera antigua. */
export function autorDeCola({ payload }: OperacionEnCola): string | null | undefined {
  const { expectedTenantId: empresa, expectedActorId: guardia } = payload;
  if (empresa === undefined && guardia === undefined) return undefined;
  if (typeof empresa !== 'string' || typeof guardia !== 'string') return null;
  const alcance = empresa + ':' + guardia;
  return identidadDeCola(alcance) ? alcance : null;
}

export function rechazoDeSesion(operacion: OperacionEnCola, motivo?: string): boolean {
  if (motivo === OTRA_SESION) return true;
  // En las colas antiguas el control de dueño estaba únicamente en la ronda.
  return !!operacion.patrolId && autorDeCola(operacion) === undefined &&
    (motivo === 'La ronda asignada no existe' || motivo === 'La ronda indicada no existe' ||
      motivo === 'Dispositivo no registrado');
}
