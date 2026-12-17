import assert from 'node:assert/strict';
import test from 'node:test';

import { ErrorEscaneo } from '../bridge/native';
import { crearLectorNfc, type PuertoNfc } from './nfc-reader';

function puerto(parcial: Partial<PuertoNfc> = {}): PuertoNfc {
  return {
    iniciar: async () => undefined,
    soportado: async () => true,
    activado: async () => true,
    esperarEtiqueta: async () => ({ id: '04:aa:bb:cc:dd:ee:ff' }),
    cancelar: async () => undefined,
    posicion: async () => ({ latitude: -33.45, longitude: -70.66, accuracyM: 8 }),
    confirmar: () => undefined,
    firmar: async () => ({
      clientScanId: '3a0c8f7e-1111-4222-8333-444455556666',
      deviceId: '4a0c8f7e-1111-4222-8333-444455556666',
      signature: 'a'.repeat(64),
    }),
    clasificarError: () => 'desconocido',
    ahora: () => new Date('2026-08-04T12:00:00.000Z'),
    ...parcial,
  };
}

test('normaliza el UID NTAG y adjunta GPS y timestamp del dispositivo', async () => {
  let vibraciones = 0;
  const lector = crearLectorNfc(puerto({ confirmar: () => { vibraciones += 1; } }));

  assert.deepEqual(await lector.escanear(1_000), {
    uid: '04AABBCCDDEEFF',
    tech: 'nfc',
    scannedAt: '2026-08-04T12:00:00.000Z',
    latitude: -33.45,
    longitude: -70.66,
    accuracyM: 8,
    clientScanId: '3a0c8f7e-1111-4222-8333-444455556666',
    deviceId: '4a0c8f7e-1111-4222-8333-444455556666',
    signature: 'a'.repeat(64),
  });
  assert.equal(vibraciones, 1);
});

test('una consulta de antena sin respuesta no afirma que falte NFC ni ofrece un QR no contratado', async () => {
  let intentoLectura = false;
  const lector = crearLectorNfc(puerto({
    soportado: async () => false,
    esperarEtiqueta: async () => { intentoLectura = true; return null; },
  }));

  await assert.rejects(
    lector.escanear(1_000),
    (error: unknown) => error instanceof ErrorEscaneo &&
      error.codigo === 'nfc-no-disponible' && !/QR|no tiene NFC/.test(error.message) && error.reintentable,
  );
  assert.equal(intentoLectura, false);
});

test('distingue radio apagada, timeout y UID ilegible', async (t) => {
  await t.test('radio apagada', async () => {
    const lector = crearLectorNfc(puerto({ activado: async () => false }));
    await assert.rejects(lector.escanear(100), (e: unknown) =>
      e instanceof ErrorEscaneo && e.codigo === 'nfc-desactivado' && !e.reintentable);
  });
  await t.test('timeout', async () => {
    const lector = crearLectorNfc(puerto({ esperarEtiqueta: () => new Promise(() => undefined) }));
    await assert.rejects(lector.escanear(5), (e: unknown) =>
      e instanceof ErrorEscaneo && e.codigo === 'timeout' && e.reintentable);
  });
  await t.test('UID ilegible', async () => {
    const lector = crearLectorNfc(puerto({ esperarEtiqueta: async () => ({ id: 'no-es-uid' }) }));
    await assert.rejects(lector.escanear(100), (e: unknown) =>
      e instanceof ErrorEscaneo && e.codigo === 'etiqueta-ilegible');
  });
});

test('cancelar interrumpe la sesión activa y siempre libera el lector', async () => {
  let rechazarLectura: ((error: Error) => void) | undefined;
  let cancelaciones = 0;
  const lector = crearLectorNfc(puerto({
    esperarEtiqueta: () => new Promise((_, reject) => { rechazarLectura = reject; }),
    cancelar: async () => {
      cancelaciones += 1;
      rechazarLectura?.(new Error('cancelled'));
    },
  }));
  const lectura = lector.escanear(10_000);
  await new Promise((resolve) => setTimeout(resolve, 0));
  lector.cancelar();

  await assert.rejects(lectura, (e: unknown) =>
    e instanceof ErrorEscaneo && e.codigo === 'cancelado');
  assert.ok(cancelaciones >= 1);
});

test('rechaza un segundo escaneo concurrente sin cancelar el primero', async () => {
  let resolver: ((tag: { id: string }) => void) | undefined;
  const lector = crearLectorNfc(puerto({
    esperarEtiqueta: () => new Promise((resolve) => { resolver = resolve; }),
  }));
  const primero = lector.escanear(1_000);
  await new Promise((resolve) => setTimeout(resolve, 0));

  await assert.rejects(lector.escanear(1_000), (e: unknown) =>
    e instanceof ErrorEscaneo && e.codigo === 'error-desconocido');
  resolver?.({ id: '04AABBCC' });
  await primero;
});

test('un NFC que no contesta NO cuelga las capacidades', async () => {
  // El caso que dejo a un guardia sin poder trabajar: `NfcManager.start()` no
  // resolvia nunca, el puente no respondia el saludo, y el portal deshabilitaba
  // el escaneo esperando un `ready` que no iba a llegar. Ni NFC ni QR.
  const lector = crearLectorNfc(puerto({
    iniciar: () => new Promise<void>(() => undefined), // no resuelve jamas
  }));

  const capacidades = await lector.capacidades();
  assert.deepEqual(capacidades, { tieneNfc: false, nfcActivado: false });
});

test('reintenta la inicialización del lector después de desbloquear sin reiniciar la app', async () => {
  let intentos = 0;
  const lector = crearLectorNfc(puerto({iniciar: async () => {
    if (++intentos === 1) throw new Error('activity paused');
  }}));
  assert.equal((await lector.capacidades()).tieneNfc, false);
  assert.equal((await lector.escanear(100)).tech, 'nfc');
});

test('un NFC que lanza excepcion tampoco cuelga', async () => {
  const lector = crearLectorNfc(puerto({
    iniciar: async () => { throw new Error('la pila de NFC del sistema fallo'); },
  }));

  assert.deepEqual(await lector.capacidades(), { tieneNfc: false, nfcActivado: false });
});

test('cancelar permite reintentar aunque Android no conteste ni lectura ni limpieza', { timeout: 5500 }, async () => {
  let attempts = 0;
  let cancellations = 0;
  const reader = crearLectorNfc(puerto({
    esperarEtiqueta: async () => ++attempts === 1 ? new Promise(() => {}) : { id: '04AABBCC' },
    cancelar: async () => { if (++cancellations === 1) await new Promise(() => {}); },
  }));
  const pending = reader.escanear(15_000);
  await new Promise(resolve => setImmediate(resolve));
  reader.cancelar();
  await assert.rejects(pending, (e: unknown) => e instanceof ErrorEscaneo && e.codigo === 'cancelado');
  assert.equal((await reader.escanear(100)).uid, '04AABBCC');
  assert.equal(cancellations, 2);
});

for (const etapa of ['posicion', 'firmar'] as const) {
  test(`el bloqueo durante ${etapa} conserva la lectura confirmada y libera la antena una vez`, async () => {
    const eventos: string[] = [];
    let firmas = 0;
    let liberar!: () => void;
    const espera = new Promise<void>(resolve => { liberar = resolve; });
    const lector = crearLectorNfc(puerto({
      confirmar: () => eventos.push('vibracion'),
      cancelar: async () => { eventos.push('antena-libre'); },
      posicion: async () => {
        if (etapa === 'posicion') await espera;
        return { latitude: -33, longitude: -70 };
      },
      firmar: async marca => {
        firmas++;
        if (etapa === 'firmar') await espera;
        return puerto().firmar(marca);
      },
      diagnostico: codigo => eventos.push(codigo),
    }));
    const lectura = lector.escanear(10_000);
    await new Promise(resolve => setImmediate(resolve));
    lector.cancelar('background');
    liberar();
    const marca = await lectura;
    assert.equal(marca.uid, '04AABBCCDDEEFF');
    assert.equal(marca.latitude, -33);
    assert.equal(marca.signature, 'a'.repeat(64));
    assert.equal(firmas, 1);
    assert.deepEqual(eventos, ['vibracion', 'antena-libre', 'pausa-con-lectura']);
    assert.equal((await lector.escanear(100)).tech, 'nfc');
  });
}

test('al bloquear antes del UID la lectura caduca y una respuesta tardía no marca el siguiente punto', async () => {
  let devolverAntigua!: (tag: { id: string }) => void;
  let solicitudes = 0;
  let confirmaciones = 0;
  const diagnosticos: string[] = [];
  const lector = crearLectorNfc(puerto({
    esperarEtiqueta: () => ++solicitudes === 1
      ? new Promise(resolve => { devolverAntigua = resolve; })
      : Promise.resolve({ id: '01020304' }),
    confirmar: () => { confirmaciones++; },
    diagnostico: codigo => diagnosticos.push(codigo),
  }));
  const lectura = lector.escanear(10_000);
  await new Promise(resolve => setImmediate(resolve));
  lector.cancelar('background');
  await assert.rejects(lectura, { codigo: 'cancelado' });
  assert.equal(solicitudes, 1);
  const siguiente = lector.escanear(100);
  devolverAntigua({ id: '04AABBCC' });
  assert.equal((await siguiente).uid, '01020304');
  assert.equal(confirmaciones, 1);
  assert.deepEqual(diagnosticos, ['pausa-sin-lectura']);
});

test('Cancelar manual sigue interrumpiendo una lectura en espera del GPS', async () => {
  const lector = crearLectorNfc(puerto({ posicion: () => new Promise(() => {}) }));
  const lectura = lector.escanear(10_000);
  await new Promise(resolve => setImmediate(resolve));
  lector.cancelar();
  await assert.rejects(lectura, { codigo: 'cancelado' });
});

test('una excepción de la vibración no pierde la marca ni expone el error nativo', async () => {
  const diagnosticos: string[] = [];
  const lector = crearLectorNfc(puerto({
    confirmar: () => { throw new Error('detalle privado'); },
    diagnostico: codigo => diagnosticos.push(codigo),
  }));
  assert.equal((await lector.escanear(100)).uid, '04AABBCCDDEEFF');
  assert.deepEqual(diagnosticos, ['vibracion-fallida']);
});
