import { huellaEtiqueta, puntoDeEtiqueta, puntoParaPuente } from './guard-etiquetas';

it('la etiqueta del segundo punto recupera sus tareas, incluso al reabrir sin señal', async () => {
  const puntos = JSON.parse(JSON.stringify([
    { id: 'A', tagHashes: [await huellaEtiqueta('r', 'AA11BB22')] },
    { id: 'B', tagHashes: [await huellaEtiqueta('r', '04:AA:00:FF'), await huellaEtiqueta('r', 'VXQ-ABCDEFG2')] },
  ])) as { id: string; tagHashes: string[] }[];
  expect((await puntoDeEtiqueta('r', puntos, '04aa00ff'))?.id).toBe('B');
  expect((await puntoDeEtiqueta('r', puntos, 'VXQ-ABCDEFG2'))?.id).toBe('B');
  expect(await puntoDeEtiqueta('r', puntos, 'FAAAFFFF')).toBeUndefined();
  expect(await puntoDeEtiqueta('otra', puntos, '04AA00FF')).toBeUndefined();
  expect(await puntoDeEtiqueta('r', [{ id: 'A' }], '04AA00FF')).toBeUndefined();
  expect(await puntoDeEtiqueta('r', [...puntos, { ...puntos[1]!, id: 'C' }], '04AA00FF')).toBeUndefined();
});

it('la ruta enviada al lector solo contiene los campos admitidos por el puente', () => {
  const datos = { id: 'A', position: 1, name: 'Entrada', isClosingPoint: false, tagUids: ['01234567'] };
  const punto = { ...datos, kind: 'acceso_critico', latitude: -32, tagHashes: ['otra'], scannedAt: null };
  expect(puntoParaPuente(punto)).toEqual(datos);
});
