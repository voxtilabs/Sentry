import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { GuardCheckpointList } from './guard-checkpoint-list';
import { estadoInicial, registrarEscaneo } from './guard-shift-state';

it.each([
  ['nfc', ['fuera_de_radio_gps'], 's1', false],
  ['nfc', ['fuera_de_radio_gps'], 'otro', true],
  ['qr', ['fuera_de_radio_gps'], 's1', true],
  ['nfc', ['fuera_de_radio_gps', 'fuera_de_turno'], 's1', true],
] as const)('GPS en la lista del guardia · %s %j con contexto de %s', (metodo, anomalias, id, alerta) => {
  const puntos = [{ id:'p1', name:'Portería', position:1 }, { id:'p2', name:'Zona', position:2 }];
  const estado = registrarEscaneo(estadoInicial('r'), { checkpointId:'p1', confirmado:true, anomalias,
    clientScanId:'marca', scanId:'s1', metodo, scannedAt:'2026-12-19T22:26:51-03:00' });
  const html = renderToStaticMarkup(createElement(GuardCheckpointList, {
    puntos, registros:estado.puntos, siguiente:puntos[1], fase:'inactivo', gpsSinAviso: new Set([id]),
    opciones:{modo:'nfc',nfc:true,qr:false}, anuncio:'',
    onEscanear:jest.fn(), onEscanearQr:jest.fn(), onCancelar:jest.fn(),
  }));
  expect(html.includes('Escaneado con observación')).toBe(alerta);
  expect(html.includes('GPS fuera del radio del punto')).toBe(alerta);
  expect(html).toContain('Punto 2 de 2');
  expect(estado.puntos.p1?.anomalias).toEqual(anomalias);
});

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
