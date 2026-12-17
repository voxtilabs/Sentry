import { alertasPanico, dispararPanico, iniciarPanico, suscribirPanico } from './panico-envio';
import { enviarNovedad } from './guard-outbox';

jest.mock('./guard-outbox', () => ({
  enviarNovedad:jest.fn(async () => ({clase:'encolado'})),
  suscribirVeredictos:jest.fn(() => () => undefined),
  sincronizar:jest.fn(),
}));

describe('pánico en un teléfono de relevo', () => {
  const fakeWindow=Object.assign(new EventTarget(),{
    setTimeout:jest.fn(()=>1),clearTimeout:jest.fn(),
    localStorage:{setItem:jest.fn(),getItem:jest.fn()},
  });
  const setup=(recoveryScope:string)=>iniciarPanico({apiUrl:'/api',segundosReintento:10,recoveryScope});
  beforeAll(()=>{
    Object.defineProperty(globalThis,'window',{configurable:true,value:fakeWindow});
    Object.defineProperty(globalThis,'document',{configurable:true,value:new EventTarget()});
  });
  afterAll(()=>{
    Reflect.deleteProperty(globalThis,'window');
    Reflect.deleteProperty(globalThis,'document');
  });
  it('envía de inmediato y recupera únicamente con su autor, incluso sin una ronda', async()=>{
    const stop=setup('t:g');
    const alert=dispararPanico({});
    expect(enviarNovedad).toHaveBeenCalledTimes(1);
    stop();
    const release=setup('t:relevo');
    const observe=jest.fn();
    const unsub=suscribirPanico(observe);
    await Promise.resolve();
    expect(enviarNovedad).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenLastCalledWith([]);
    expect(alertasPanico()).toHaveLength(0);
    const other=dispararPanico({});
    expect(enviarNovedad).toHaveBeenCalledTimes(2);
    expect(alertasPanico().map(a=>a.clientEventId)).toEqual([other.clientEventId]);
    unsub();
    release();
    const finish=setup('t:g');
    expect(enviarNovedad).toHaveBeenCalledTimes(3);
    expect(enviarNovedad).toHaveBeenLastCalledWith('/api',
      expect.objectContaining({clientEventId:alert.clientEventId,criticality:'panico'}),'t:g');
    expect(alertasPanico().map(a=>a.clientEventId)).toEqual([alert.clientEventId]);
    finish();
  });
});
