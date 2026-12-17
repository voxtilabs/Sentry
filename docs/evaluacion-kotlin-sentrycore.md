# SentryCore · Evaluación de una migración a Kotlin

16 de diciembre de 2026 · Base de la revisión `faf6475`

**Recomendación para la próxima versión de Android**. Publicar las correcciones del lector y la sincronización después de verificarlas en equipos físicos. Mantener la interfaz del guardia, la API y el panel actuales. Si persisten incidentes al bloquear o reanudar, probar primero un módulo Kotlin que controle el lector. Evaluar por separado la cola cifrada. Una reescritura de todo el sistema aumentaría las superficies que hay que validar durante el incidente.

## Qué explica el incidente de Maquinaria

Las capturas del 15 de diciembre muestran un registro pendiente junto a los errores de NORTE B y PONIENTE 1. Ese contador puede corresponder a otra operación. Que el informe final contenga los puntos tampoco identifica qué intento tuvo éxito. Para atribuir cada caso hay que correlacionar la lectura física, el guardado en el teléfono, la aceptación del servidor y la confirmación local mediante el mismo identificador de operación.

| Etapa | Evidencia en el código | Decisión |
|---|---|---|
| Leer la etiqueta | [Puerto NFC](../apps/mobile/src/nfc/native-port.ts) usa el lector de Android mediante React Native. Comparte el recurso con el acceso por tarjeta. | Medir adquisición, cancelación y reanudación por separado. Reproducir bloqueo y desbloqueo con etiqueta real. |
| Guardar la marca | [Respaldo nativo](../apps/web/app/_components/guard-native-outbox.ts) replica la operación de la web en SQLCipher con el mismo `clientId`. En la revisión analizada un primer saludo fallido deja memorizado un cliente ausente. | Probar inyección tardía del puente y recuperar el respaldo sin reiniciar la app. |
| Obtener la respuesta | [API de sincronización](../apps/api/src/sync/sync.service.ts) distingue `aplicado`, `duplicado` y `rechazado`. | Una respuesta perdida después de insertar en PostgreSQL exige reintentar con el mismo identificador. Contabilizar una sola marca. |
| Retirar el pendiente | [Cola móvil](../apps/mobile/src/offline/sync-queue.ts) en `faf6475` ya aplica el acuse en la conexión cifrada abierta. La transacción exclusiva anterior creaba otra conexión sin la clave. | Verificar en compilación de distribución que un acuse retire solo su fila y sobreviva al reinicio. Es una causa posible de reenvíos aun con el punto registrado. |

La evidencia disponible no permite atribuir todas las capturas a una única causa, a RAM, a latencia de red ni a un HTTP 400. Migrar el lenguaje conservaría cualquier error de reconciliación que se copie al nuevo código.

## Alcance y costo

El árbol de `faf6475` contiene 52 archivos de código en móvil, 201 en web, 480 en API y 9 en el contrato compartido. Conteo de archivos versionados TS, TSX, JS, JSX, Kotlin y Python, excluyendo nombres con `.spec.`, `.test.` y `__tests__`. Incluye migraciones y configuración. Sirve para ubicar el alcance, sin equivalencia directa con horas de desarrollo.

| Componente | Qué aportaría Kotlin | Costo y decisión |
|---|---|---|
| Android y Expo | Ya hay cinco archivos Kotlin para OCR, GPS de ronda patrón y diagnóstico de cierres en [sentry-ocr](../apps/mobile/modules/sentry-ocr/android/src/main/java/cl/voxtilabs/sentryocr). Un módulo NFC separado puede gestionar el ciclo de vida de la actividad directamente. | Piloto acotado. Preservar el botón, las familias NFC A/B/F/V, la firma, GPS, QR de respaldo y el protocolo con la web. Requiere AAB. |
| Cola y evidencia | Kotlin permite reunir persistencia y envío en un único componente Android. | Riesgo alto de perder datos pendientes. Verificar compatibilidad de SQLCipher, acceso a la clave, sesión, cookies y migración de fotos antes de retirar cualquier respaldo. |
| Interfaz del guardia | Jetpack Compose permitiría renderizar la ronda sin depender del proceso de WebView. | Rehacer acceso, rondas, cámara, tareas, novedades, visitas, permisos, accesibilidad y operación sin señal. Solo justificarlo con fallos persistentes atribuibles al renderizador o al puente. |
| API y contratos | [Kotlin/JVM](https://kotlinlang.org/docs/server-overview.html) con Ktor o Spring permitiría implementar servicios nuevos. | Mantener NestJS y [reglas compartidas](../packages/shared/src/rules.ts). Sustituirlos exige reproducir permisos, RLS, sesiones, auditoría, idempotencia, informes, correo, facturación y tareas programadas. El lector seguiría dependiendo del teléfono. |
| Panel y sitio público | [Kotlin/JS](https://kotlinlang.org/docs/js-overview.html) permite compilar módulos para navegador. | Mantener Next.js y la web pública estática. Recrear navegación, mapas, formularios, tour, accesibilidad y renderizado en servidor no resuelve el incidente del lector. |
| Procesamiento e infraestructura | Un servicio JVM podría convivir con los contenedores actuales. | Conservar PostgreSQL, políticas por empresa, Redis, BullMQ, Dokploy y [consulta de vehículos en Python](../services/vehicle-lookup/README.md). Un servicio adicional implica medir RAM, arranque, conexiones, reintentos y operación paralela. |

**Estimación preliminar**. Para una persona con experiencia en Android y acceso a dos teléfonos de prueba, reservar 1–2 semanas de ingeniería para instrumentar y validar el lector, 2–4 adicionales para un piloto de cola cifrada y 1–2 para pruebas de actualización y reversión. Son rangos de planificación sujetos al primer prototipo. Excluyen aprobación de Play, sustitución de la interfaz, backend y panel. Para presupuestar una reescritura completa, medir primero una pantalla real, un flujo sin señal y un endpoint protegido de principio a fin.

## Plan con salida reversible

1. **Estabilizar la versión actual.** Reproducir el incidente con la versión anterior y repetir con la candidata. Registrar tiempos de lectura, persistencia, envío y acuse, clase de error y versión. Excluir UID de etiquetas, credenciales, nombres, RUT, coordenadas, fotos y grabación continua. Usar grabación de pantalla solo en QA con datos ficticios y autorización.
2. **Aislar el lector si persisten fallos.** Añadir una capacidad opcional al [protocolo móvil](../apps/mobile/src/bridge/protocol.ts) y su [contraparte web](../apps/web/app/_lib/bridge/protocol.ts). El [modo lector de Android](https://developer.android.com/reference/android/nfc/NfcAdapter#enableReaderMode(android.app.Activity,%20android.nfc.NfcAdapter.ReaderCallback,%20int,%20android.os.Bundle)) requiere la actividad en primer plano. Al bloquear, soltar el lector e invalidar respuestas tardías. Al volver, restablecer únicamente una solicitud vigente del mismo punto, guardia y ronda. Una sola implementación controla NFC durante cada intento.
3. **Probar un único responsable del envío.** Mantener envío inmediato cuando sea posible. [WorkManager](https://developer.android.com/develop/background-work/background-tasks/persistent) puede recuperar trabajo pendiente tras reiniciar. Ya existe una [tarea Expo](../apps/mobile/src/offline/sync-task.ts). Si se prueba otro planificador, impedir que ambos envíen en paralelo. Conservar el `clientId`, alcance por empresa, recinto y guardia, firma y hora original. Confirmar persistencia local antes de avanzar. Retener archivos hasta el acuse de evidencia. Distinguir un rechazo explícito de una respuesta parcial.
4. **Ensayar actualización y retroceso.** Mantener paquete, firma de distribución, claves y formato legible para la versión de respaldo. Copiar con identificadores estables y comprobar conteos y huellas de archivos antes de retirar la copia antigua. Activar por equipo piloto al inicio de una ronda. Ante discrepancias, pausar el despliegue y volver al controlador anterior cuando haya reconciliado la cola. Evitar borrar datos o desinstalar. Un binario correctivo para Play debe llevar un código de versión superior.
5. **Reconsiderar el resto con mediciones.** Si persiste un problema específico del WebView, prototipar únicamente la pantalla de ronda. Si hay un cuello de botella de API medido, comparar un endpoint de lectura JVM con NestJS sobre los mismos datos de prueba, con RLS y permisos equivalentes. Evitar escrituras dobles, correos duplicados y migraciones simultáneas.

## Pruebas de aceptación propuestas

Estas son condiciones de salida del piloto. Este análisis documental no certifica que estén ejecutadas.

| Prueba | Criterio para avanzar |
|---|---|
| Motorola de pruebas y otro modelo Android, compilación de distribución | 100 ciclos por equipo de escanear, bloquear, desbloquear y volver a leer. Ningún lector bloqueado, marca doble ni respuesta aplicada al punto siguiente. |
| Ronda de 14 puntos en modo avión con fotos y preguntas | Al recuperar red, 14 marcas únicas con hora original, archivos íntegros, una sola finalización y cola vacía después de los acuses. Una ronda incompleta conserva su porcentaje real. |
| Servidor confirma y se pierde la respuesta, lote parcial, 401, 413, 429 y 5xx | Reintentos acotados, identificadores estables, renovación de sesión coordinada, ningún descarte silencioso ni bloqueo de las demás operaciones válidas. |
| Cierre del proceso, pérdida del renderizador, puente tardío y actualización con pendientes | Recuperación automática de la ronda y las evidencias bajo la misma identidad. Un segundo guardia o recinto nunca hereda datos del anterior. |
| Sesión de 12 horas y tres rondas seguidas | Comparar percentil 95 de lectura a guardado local, cola más antigua, memoria al reposo, batería y tiempo de cierre con la versión base en condiciones iguales. Investigar cualquier deterioro antes de ampliar el piloto. |
| Navegador y Android anterior contra web actualizada | Playwright cubre navegación, permisos y cambios de recinto. El teléfono físico cubre NFC, cámara, GPS, bloqueo y recuperación. La versión anterior conserva su flujo. |

**Frenar la expansión** ante una sola evidencia perdida, marca atribuida a otro punto, acceso fuera del recinto autorizado, cierre duplicado o bloqueo que obligue a reiniciar. Conservar el caso reproducible y comprobar que la prueba falla con el código anterior y pasa con la corrección.
