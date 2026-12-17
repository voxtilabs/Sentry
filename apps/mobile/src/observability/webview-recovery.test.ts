import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import ts from 'typescript';
const source=ts.createSourceFile('App.tsx',readFileSync(join(__dirname,'../../App.tsx'),'utf8'),ts.ScriptTarget.Latest,true,ts.ScriptKind.TSX);
function callback():string {let expression='';function walk(n:ts.Node){if(ts.isJsxAttribute(n)&&n.name.getText(source)==='onRenderProcessGone'&&n.initializer&&ts.isJsxExpression(n.initializer))expression=n.initializer.expression?.getText(source)??'';ts.forEachChild(n,walk)}walk(source);assert.ok(expression,'WebView debe manejar la pérdida del renderizador');return expression;}
test('recrea una vez el motor muerto, libera el lector y ofrece recuperación manual si se repite', () => {
  let generation = 0, failures = 0, cierresNfc = 0;
  const reports: string[] = [];
  const cargado = { current: true };
  const handler = new Function(
    'reportarCaida', 'portal', 'recuperacionesMotor', 'cargadoInicialmente', 'setFailed', 'setLoading',
    'setGeneracionWebView', 'setMotivoFallo', 'mostrarFallo', 'puente', `return (${callback()})`,
  )(
    async (e: Error) => { reports.push(e.message); }, { origin: 'https://example.test' },
    { current: 0 }, cargado, () => {}, () => {},
    (f: (n: number) => number) => { generation = f(generation); },
    () => {}, () => { failures++; }, { cerrarLecturaDocumento: () => { cierresNfc++; } },
  );
  handler({ nativeEvent: { didCrash: false } });
  assert.equal(generation, 1);
  assert.equal(cargado.current, false);
  assert.equal(cierresNfc, 1);
  handler({ nativeEvent: { didCrash: true } });
  assert.equal(generation, 1);
  assert.equal(failures, 1);
  assert.equal(cierresNfc, 2);
  assert.deepEqual(reports, ['WebViewRendererKilled', 'WebViewRendererCrash']);
});

test('salir a la cámara y volver solo consulta la conexión, sin recrear WebView',()=>{
  let expression='';
  function walk(n:ts.Node){
    if(ts.isCallExpression(n)&&n.expression.getText(source)==='AppState.addEventListener'){
      expression=n.arguments[1]?.getText(source)??'';
    }
    ts.forEachChild(n,walk);
  }
  walk(source);assert.ok(expression,'falta el listener de primer/segundo plano');
  let consultas=0,recreaciones=0,cancelacionesNfc=0;
  const listener=new Function('manejadores','preguntarDeNuevo','setGeneracionWebView','mostrarFallo',`return (${expression})`)({cancelarEscaneo:()=>{cancelacionesNfc++}},()=>{consultas++},()=>{recreaciones++},()=>{recreaciones++});
  listener('background');assert.equal(consultas,0);assert.equal(recreaciones,0);
  listener('active');assert.equal(consultas,1);assert.equal(recreaciones,0);
  listener('background');listener('active');assert.equal(consultas,2);assert.equal(recreaciones,0);assert.equal(cancelacionesNfc,2);
});

function evaluar(nombre: string, entorno: Record<string, unknown>) {
  let codigo = '';
  function buscar(n: ts.Node) {
    if (ts.isJsxAttribute(n) && n.name.getText(source) === nombre &&
        n.initializer && ts.isJsxExpression(n.initializer)) {
      codigo = n.initializer.expression?.getText(source) ?? '';
    }
    if (ts.isCallExpression(n) && n.expression.getText(source) === 'useEffect' &&
        nombre === 'recuperar' && n.arguments[0]?.getText(source).includes('falloTransitorio.current')) {
      codigo = n.arguments[0].getText(source);
    }
    ts.forEachChild(n, buscar);
  }
  buscar(source);
  assert.ok(codigo, nombre);
  return new Function(...Object.keys(entorno), `return (${codigo})`)(...Object.values(entorno));
}

test('HTTP 502 seguido de onPageFinished no se confunde con una carga sana', () => {
  let fallo = false;
  const entorno = {
    cargadoInicialmente: { current: false }, falloDeCarga: { current: false },
    falloHttpDocumento: { current: false }, puente: { cerrarLecturaDocumento() {} },
    portal: { origin: 'https://example.test' }, esErrorHttpFatalPortal: () => true,
    setFailed: (value: boolean) => { fallo = value; },
    setLoading() {}, setMotivoFallo() {}, mostrarFallo: () => { fallo = true; },
  };
  const cargar = evaluar('onLoad', entorno);
  evaluar('onHttpError', entorno)({ nativeEvent: { url: 'https://example.test/', statusCode: 502 } });
  cargar();
  assert.equal(fallo, true);
  assert.equal(entorno.cargadoInicialmente.current, false);
  evaluar('onLoadStart', entorno)();
  cargar();
  assert.equal(fallo, false);
  assert.equal(entorno.cargadoInicialmente.current, true);
});

test('el fallo transitorio reintenta con señal sin otro evento, sin bucles ni recargas tardías', async () => {
  let ejecutar: (() => void) | undefined;
  let recargas = 0;
  const control = {
    failed: true, falloDeCarga: { current: true }, falloTransitorio: { current: true },
    reintentado: { current: false }, AppState: { currentState: 'active' },
    Network: { getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }) },
    setTimeout: (fn: () => void) => { ejecutar = fn; }, clearTimeout() {},
    reabrir: (automatico: boolean) => { control.reintentado.current = automatico; recargas++; },
  };
  const recuperar = evaluar('recuperar', control);
  recuperar();
  ejecutar!();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(recargas, 1);
  ejecutar = undefined;
  recuperar();
  assert.equal(ejecutar, undefined);
  control.reintentado.current = false;
  const cancelar = recuperar();
  (ejecutar as unknown as () => void)();
  cancelar();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(recargas, 1);
  control.AppState.currentState = 'background';
  recuperar();
  (ejecutar as unknown as () => void)();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(recargas, 1);
});
