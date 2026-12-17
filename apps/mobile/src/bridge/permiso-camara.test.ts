import test from 'node:test';
import assert from 'node:assert/strict';
import { permisoCamara } from './permiso-camara';

test('después del NFC no se abre otra actividad si la cámara ya está permitida', async () => {
  for (const actual of [{status:'granted',canAskAgain:true}, {status:'denied',canAskAgain:false}]) {
    const camara = { getCameraPermissionsAsync: async () => actual,
      requestCameraPermissionsAsync: async () => assert.fail('Android abriría una actividad sobre la ronda') };
    assert.equal(await permisoCamara(camara,true),actual);
  }
});

test('consultar no pide permisos y dos tareas comparten el primer diálogo', async () => {
  let count=0;
  const camara = { getCameraPermissionsAsync: async () => ({status:'undetermined',canAskAgain:true}),
    requestCameraPermissionsAsync: async () => {count++; return {status:'granted',canAskAgain:true};} };
  await permisoCamara(camara,false);
  assert.equal(count,0);
  await Promise.all([permisoCamara(camara,true),permisoCamara(camara,true)]);
  assert.equal(count,1);
});
