import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { GuardCheckpointList } from './guard-checkpoint-list';
import { estadoInicial, registrarEscaneo } from './guard-shift-state';

it('el encabezado indica el número del punto pendiente, aunque se haya marcado el segundo primero', () => {
  const puntos = [{ id: 'a', name: 'Acceso', position: 1 }, { id: 'b', name: 'Patio', position: 2 }];
  const estado = registrarEscaneo(estadoInicial('r'), { checkpointId: 'b', confirmado: false, anomalias: [],
    clientScanId: 'cliente', metodo: 'nfc', scannedAt: '2026-12-15T23:01:00Z' });
  const html = renderToStaticMarkup(createElement(GuardCheckpointList, {
    puntos, registros: estado.puntos, siguiente: puntos[0], fase: 'inactivo',
    opciones: { modo: 'nfc', nfc: true, qr: false }, anuncio: '',
    onEscanear: jest.fn(), onEscanearQr: jest.fn(), onCancelar: jest.fn(),
  }));
  expect(html).toContain('Punto 1 de 2');
});
