import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import test from 'node:test';

test('un GPS sin fix libera el lector y desuscribe incluso si Android entrega tarde la suscripción', async () => {
  const loader=Module as unknown as {_load:(name:string,...args:unknown[])=>unknown};
  const original=loader._load;
  let finishWatch!:()=>void;
  let removed=0;
  loader._load=(name,...args)=>name==='expo-location'?{
    Accuracy:{BestForNavigation:6},
    getForegroundPermissionsAsync:async()=>({status:'granted'}),
    getLastKnownPositionAsync:async()=>null,
    getCurrentPositionAsync:()=>new Promise(()=>{}),
    watchPositionAsync:()=>new Promise(resolve=>{
      finishWatch=()=>resolve({remove:()=>{removed++;}});
    }),
  }:original(name,...args);
  let read:typeof import('./posicion').posicionDelEscaneo;
  try { read=createRequire(__filename)('./posicion').posicionDelEscaneo; }
  finally { loader._load=original; }
  const result=await Promise.race([read(),new Promise<string>(resolve=>{
    const timer=setTimeout(()=>resolve('atascado'),4_000);timer.unref();
  })]);
  assert.equal(result,undefined);
  finishWatch();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(removed,1);
});

type Fix = { timestamp: number; coords: { latitude: number; longitude: number; accuracy: number } };
const fix = (precision = 4, age = 0): Fix => ({
  timestamp: Date.now() - age, coords: { latitude: -33, longitude: -70, accuracy: precision },
});
function escenario() {
  const loader = Module as unknown as { _load: (name: string, ...args: unknown[]) => unknown };
  const original = loader._load;
  const req = createRequire(__filename);
  delete req.cache[req.resolve('./posicion')];
  let entregar: ((dato: Fix) => void) | undefined;
  let altas = 0, bajas = 0;
  const puerto = {
    Accuracy: { BestForNavigation: 6 },
    getForegroundPermissionsAsync: async () => ({ status: 'granted' }),
    getLastKnownPositionAsync: async (): Promise<Fix | null> => null,
    watchPositionAsync: async (_opciones: unknown, recibir: (dato: Fix) => void) => {
      entregar = recibir;
      altas++;
      return { remove: () => { bajas++; } };
    },
  };
  loader._load = (nombre, ...args) => nombre === 'expo-location' ? puerto : original(nombre, ...args);
  try {
    const gps = req('./posicion') as typeof import('./posicion');
    return { gps, puerto, enviar: (dato: Fix) => entregar!(dato), conteo: () => [altas, bajas] };
  } finally { loader._load = original; }
}

test('el NFC usa la posición fresca del receptor activo sin volver a encenderlo', async () => {
  const { gps, conteo } = escenario();
  const recibir = gps.abrirPosicionDeRonda();
  recibir(fix(3.3) as Parameters<typeof recibir>[0]);
  assert.deepEqual(await gps.posicionDelEscaneo(), { latitude: -33, longitude: -70, accuracyM: 3.3 });
  assert.deepEqual(conteo(), [0, 0]);
  gps.borrarPosicionDeRonda();
});

test('una caché bloqueada no impide la primera ubicación y se descartan posiciones caducadas o futuras', async () => {
  const { gps, puerto, enviar, conteo } = escenario();
  puerto.getLastKnownPositionAsync = () => new Promise(() => {});
  const lectura = gps.posicionDelEscaneo();
  await new Promise(resolve => setImmediate(resolve));
  enviar(fix(1, 6000));
  enviar(fix(2, -1000));
  enviar(fix(999_999));
  enviar(fix(80));
  enviar(fix(5));
  assert.equal((await lectura)?.accuracyM, 5);
  assert.deepEqual(conteo(), [1, 1]);
});

test('al cambiar de ronda no se reutiliza la posición previa ni su callback tardío', async () => {
  const { gps, puerto, conteo } = escenario();
  const anterior = gps.abrirPosicionDeRonda();
  const lectura = gps.posicionDelEscaneo();
  await new Promise(resolve => setImmediate(resolve));
  const actual = gps.abrirPosicionDeRonda();
  assert.equal(await lectura, undefined);
  anterior(fix(1) as Parameters<typeof anterior>[0]);
  const otra = gps.posicionDelEscaneo();
  await new Promise(resolve => setImmediate(resolve));
  actual(fix(4) as Parameters<typeof actual>[0]);
  assert.equal((await otra)?.accuracyM, 4);
  puerto.getForegroundPermissionsAsync = async () => ({status:'denied'});
  assert.equal(await gps.posicionDelEscaneo(), undefined);
  assert.deepEqual(conteo(), [2, 2]);
  gps.borrarPosicionDeRonda();
});

test('un fallo del proveedor de últimas posiciones no bloquea el GPS activo', async () => {
  const { gps, puerto, enviar, conteo } = escenario();
  puerto.getLastKnownPositionAsync = async () => { throw new Error('cache desconectada'); };
  const lectura = gps.posicionDelEscaneo();
  await new Promise(resolve => setImmediate(resolve));
  enviar(fix(6));
  assert.equal((await lectura)?.accuracyM, 6);
  assert.deepEqual(conteo(), [1, 1]);
});
