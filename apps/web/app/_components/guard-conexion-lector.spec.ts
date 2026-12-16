import { conectarLector } from './guard-conexion-lector';
import type { EstadoPuente } from '../_lib/bridge/web-client';

const listo = (tieneNfc: boolean): EstadoPuente => ({
  clase: 'listo', info: {
    protocolo: { major: 1, minor: 6 }, majorsSoportados: [1], app: { version: '0.3.8' },
    dispositivo: { tieneNfc, nfcActivado: tieneNfc, tieneCamara: true, nivelApiAndroid: 35 },
  },
});
const sinAntena = listo(false);
const normal = listo(true);
const vigente = () => true;
it('reconsulta una sola vez un NFC temporalmente ausente al iniciar Android', async () => {
  const conectar = jest.fn().mockResolvedValueOnce(sinAntena).mockResolvedValueOnce(normal);
  expect(await conectarLector(conectar, vigente)).toBe(normal);
  expect(conectar).toHaveBeenCalledTimes(2);
});
it('si no hay antena mantiene QR y nunca inventa capacidad NFC', async () => {
  const conectar = jest.fn().mockResolvedValue(sinAntena);
  expect(await conectarLector(conectar, vigente)).toBe(sinAntena);
  expect(conectar).toHaveBeenCalledTimes(2);
});
it('el primer saludo sin respuesta puede recuperarse', async () => {
  const conectar = jest.fn().mockRejectedValueOnce(Error('timeout')).mockResolvedValueOnce(normal);
  expect(await conectarLector(conectar, vigente)).toBe(normal);
});
it.each([normal, {clase:'sin-puente'}, {clase:'incompatible'}])('no repite el saludo para %o', async estado => {
  const conectar = jest.fn().mockResolvedValue(estado);
  expect(await conectarLector(conectar, vigente)).toBe(estado);
  expect(conectar).toHaveBeenCalledTimes(1);
});
it('no inicia otra consulta si la pantalla se cerró', async () => {
  const conectar = jest.fn().mockResolvedValue(sinAntena);
  await conectarLector(conectar, () => false);
  expect(conectar).toHaveBeenCalledTimes(1);
});
