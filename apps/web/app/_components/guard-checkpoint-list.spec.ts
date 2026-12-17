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

it.each([
  { flags: ['sin_fix_gps'], observa: false },
  { flags: ['gps_impreciso'], observa: false },
  { flags: ['fuera_de_radio_gps'], observa: true },
  { flags: ['sin_fix_gps', 'dispositivo_duplicado'], observa: true },
  { flags: ['gps_impreciso', 'reloj_desfasado'], observa: true },
  { flags: ['observacion_futura'], observa: true },
])('separa el estado del NFC del diagnóstico GPS sin borrar $flags', ({ flags, observa }) => {
  const puntos = [{ id:'p1', name:'Portería', position:1 }, { id:'p2', name:'Taller', position:2 }];
  const estado = registrarEscaneo(estadoInicial('r'), { checkpointId:'p1', confirmado:true, anomalias:flags,
    clientScanId:'marca', metodo:'nfc', scannedAt:'2026-12-17T22:02:49Z' });
  const html = renderToStaticMarkup(createElement(GuardCheckpointList, {
    puntos, registros:estado.puntos, siguiente:puntos[1], fase:'inactivo',
    opciones:{modo:'nfc',nfc:true,qr:false}, anuncio:'',
    onEscanear:jest.fn(), onEscanearQr:jest.fn(), onCancelar:jest.fn(),
  }));
  expect(estado.puntos.p1?.anomalias).toEqual(flags);
  expect(html).toContain('Punto 2 de 2');
  expect(html.includes('Escaneado con observación')).toBe(observa);
  if (!observa) {
    expect(html).toContain('>Escaneado<');
    expect(html).not.toContain('guardia-punto-anomalia');
  }
});
