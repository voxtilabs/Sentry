# SentryCore · registro de verificación
15 de diciembre de 2026, hora de Santiago

| Ejecución | Resultado observado |
|---|---|
| API con PostgreSQL y Redis efímeros | 215 suites correctas, 3.109 pruebas pasadas y una prueba de rendimiento separada |
| Ensayo de alertas con 1.000 rondas | 4 pruebas pasadas con la bandera de rendimiento en una segunda base de laboratorio. Tres también forman parte de la ejecución normal. |
| Web | 84 suites, 1.066 pruebas pasadas |
| Android, pruebas de código | 112 pasadas y cero omitidas. Paridad del puente y tipos verificados. |
| Servicio de consulta vehicular | 5 pruebas pasadas |
| API integrada | 199 comprobaciones correctas, sin omisiones, en una instancia local con datos simulados |
| Chromium y Playwright | 70 recorridos de vista entre escritorio y móvil. Pruebas de navegación del tour en dos roles. |
| Compilación, lint y tipos | Compilación de paquetes, API y web, verificación de tipos y lint terminados. Se recompiló la web después del último cambio al aviso. |
| Informe | 6 fallas iniciales de regresión del PDF. 68 de 68 pruebas de informe al corregirlas. |

## Teléfono físico

En el Motorola G35 con la aplicación de Google Play 0.3.8 (15) se ejercitó el inicio, apertura y cancelación del lector, pausa, reanudación y cierre anticipado en una cuenta de pruebas. El resultado 0/2 fue intencional. Para validar el código antes de publicarlo se utilizó el mismo teléfono con una APK separada de QA y la WebView conectada por USB al servicio de laboratorio. Playwright condujo la WebView mediante CDP. La desconexión del ensayo se aplicó al contexto web. No equivale a recorrer un estacionamiento sin señal.

| Caso tras corregir el aplazamiento | HTTP de cierre | Desde confirmar hasta respuesta | Hasta el inicio |
|---|---|---:|---:|
| Primera repetición | 201 | 594 ms | 813 ms |
| Segunda repetición | 201 | 557 ms | 775 ms |

Ambas pruebas incluyeron la cancelación de NFC sin red, comprobación del identificador de ronda, tres aperturas y cancelaciones adicionales, pausa, reanudación y cierre. No incluyen transferencia de imágenes. En otra prueba controlada, la recuperación de una foto tras un fallo transitorio tomó aproximadamente dos segundos. Estas mediciones no constituyen un SLA.

## Cómo repetir de forma segura

1. Usar una base aislada PostgreSQL 17, un usuario de aplicación sin BYPASSRLS, Redis de QA y credenciales sintéticas. Compilar shared antes de la API y la web.
2. Ejecutar `npm run typecheck`, `npm run lint`, `npm run build`, `npm test -w @sentrycore/api -- --runInBand` y `npm test -w @sentrycore/web -- --runInBand`. Las pruebas de integración requieren las URL de QA de administración y aplicación y Redis.
3. Ejecutar `npm --prefix apps/mobile test`, `npm --prefix apps/mobile run typecheck` y `npm run bridge:check`. Revisar ambos árboles con `npm audit --omit=dev`.
4. Para el benchmark usar la base efímera específica y los requisitos del archivo `alertas-ronda.performance.integration.spec.ts`. Para el humo preparar un recinto de demostración con una ronda visible, los módulos de QA habilitados y una entrega ficticia.
5. Con un guardia ficticio cuyo aviso cambió, elegir Responder más tarde. Iniciar, verificar el lector, pausar, reanudar y finalizar. El aviso sigue disponible. Comprobar que al cambiar de usuario o de política se pregunte de nuevo. No aceptar el aviso en nombre de otra persona.

Durante la preparación se corrigieron un entorno de pruebas sin clave temporal, una ejecución con el proxy de QA vencido y una reinstalación local que interrumpió una prueba del PDF. Se repitieron con dependencias completas. No se contabilizaron esos intentos fallidos como verificaciones exitosas.
