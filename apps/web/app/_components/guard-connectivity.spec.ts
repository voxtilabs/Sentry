import { confirmarContacto, contactoReciente, hayConexion, observarConexion, olvidarContacto } from './guard-connectivity';

const original = Object.fromEntries(['window','document','navigator','fetch'].map(k =>
  [k,Object.getOwnPropertyDescriptor(globalThis,k)]));
const status = {onLine:false};
const api = jest.fn();
const now = Date.parse('2026-12-17T11:00Z');
let stop: undefined | (() => void);
let doc: EventTarget & {hidden:boolean};
let win: EventTarget;
const setGlobal = (name:string,value:unknown) => Object.defineProperty(globalThis,name,{configurable:true,value});
beforeEach(()=>{
  jest.useFakeTimers();
  jest.setSystemTime(now);
  api.mockReset();
  doc = Object.assign(new EventTarget(),{hidden:false});
  win = new EventTarget();
  status.onLine=false;
  setGlobal('navigator',status);
  setGlobal('document',doc);
  setGlobal('window',win);
  setGlobal('fetch',api);
  olvidarContacto();
});
afterEach(()=>{
  stop?.();stop=undefined;
  jest.useRealTimers();
  for(const [name,descriptor] of Object.entries(original)) {
    if(descriptor) Object.defineProperty(globalThis,name,descriptor);
    else Reflect.deleteProperty(globalThis,name);
  }
});
it('una respuesta verificada corrige el falso negativo y despierta la cola solo una vez',async()=>{
  api.mockResolvedValue({ok:true,json:async()=>({user:{role:'GUARDIA'}})});
  const restored=jest.fn(), changed=jest.fn();
  win.addEventListener('online',restored);
  expect(hayConexion()).toBe(false);
  stop=observarConexion('/api',false,changed);
  await jest.advanceTimersByTimeAsync(1);
  expect(hayConexion()).toBe(true);
  expect(restored).toHaveBeenCalledTimes(1);
  expect(changed).toHaveBeenLastCalledWith(true);
  await jest.advanceTimersByTimeAsync(20_000);
  expect(api).toHaveBeenCalledTimes(2);
  expect(restored).toHaveBeenCalledTimes(1);
  win.dispatchEvent(new Event('offline'));
  expect(hayConexion()).toBe(false);
});
it('no confunde un HTML de portal cautivo o un error transitorio con una sesión',async()=>{
  api.mockResolvedValueOnce({ok:true,json:async()=>{throw new SyntaxError('HTML');}})
    .mockResolvedValueOnce({ok:false,status:503})
    .mockResolvedValueOnce({ok:false,status:401,json:async()=>({statusCode:401})});
  stop=observarConexion('/api',true,jest.fn());
  await jest.advanceTimersByTimeAsync(4100);
  expect(hayConexion()).toBe(false);
  await jest.advanceTimersByTimeAsync(8000);
  expect(hayConexion()).toBe(true);
});
it('no sondea con red sana ni en segundo plano y cancela toda respuesta tras el desmontaje',async()=>{
  const changed=jest.fn();
  status.onLine=true;
  stop=observarConexion('/api',true,changed);
  await jest.advanceTimersByTimeAsync(35_000);
  expect(api).not.toHaveBeenCalled();
  status.onLine=false;doc.hidden=true;
  win.dispatchEvent(new Event('offline'));
  await jest.advanceTimersByTimeAsync(3000);
  expect(api).not.toHaveBeenCalled();
  doc.hidden=false;
  let finish!:(r:unknown)=>void;
  api.mockImplementationOnce(()=>new Promise(r=>{finish=r;}));
  doc.dispatchEvent(new Event('visibilitychange'));
  expect(api).toHaveBeenCalledTimes(1);
  stop();
  expect(api.mock.calls[0]?.[1]?.signal.aborted).toBe(true);
  finish({ok:true,json:async()=>({user:{role:'GUARDIA'}})});
  await jest.advanceTimersByTimeAsync(50_000);
  expect(changed).not.toHaveBeenCalledWith(true);
  expect(api).toHaveBeenCalledTimes(1);
});
it('si cambia el reloj o la respuesta envejece deja de contradecir al sistema',()=>{
  confirmarContacto();
  jest.setSystemTime(now+45_000);
  expect(contactoReciente()).toBe(false);
  jest.setSystemTime(now-5);
  expect(hayConexion()).toBe(false);
});
