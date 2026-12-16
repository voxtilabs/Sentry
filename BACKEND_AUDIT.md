# SentryCore · servidor y persistencia
15 de diciembre de 2026 · Revisión de continuidad

## Qué pudo comprobarse

La ronda operativa de siete puntos de Antofagasta comenzó a las 17:54 y terminó a las 17:56 en Chile con cero escaneos registrados. Los antecedentes muestran posiciones y cierre anticipado. No se encontró una petición de escaneo en la ventana consultada. La ronda posterior de dos puntos a las 22:49 corresponde a una prueba. No hay antecedentes que permitan atribuir a un guardia, al teléfono o a la red la falta de lecturas de las 17:56.

| Prioridad | Hallazgo y causa | Corrección y comprobación |
|---|---|---|
| Alta | Una carga de foto interrumpida podía retener una transacción durante la lectura multipart. En el incidente de disponibilidad se observaron diez conexiones inactivas en transacción. | En el ciclo anterior, `tenant-context.interceptor.ts`, `database.module.ts`, `auth.guard.ts` y `evidence.controller.ts` separaron la recepción de la transacción. Hasta seis cargas simultáneas y espera de conexión de cuatro segundos. Pruebas de interrupción, liberación y autorización. |
| Alta | Esperar el despacho del informe o reservar otra conexión en un callback puede retrasar el cierre. | Se libera el recurso antes de los callbacks de confirmación. Se separó el despacho y se conserva la recuperación de informes pendientes. Verificado el cierre HTTP, la generación de PDF y la respuesta del worker en QA. |
| Alta | Al cambiar de validador, un ajuste parcial podía materializar 70 valores de reglas, 7 de marca o 4 de módulos que el usuario no había enviado. Detectado antes de publicar. | `rules/partial-settings.ts` elimina el valor predeterminado exterior de cada campo solo en validación parcial. DTO, catálogo, aprovisionamiento y controlador de marca usan las mismas restricciones. La batería inicial de migración falló en 44 pruebas, entre ellas pruebas que leían internals del validador. Se corrigió el lector de límites con la API pública y se conservaron las comparaciones. |
| Media | Un formato de color inválido podía provocar una excepción sin traducir. | `branding/branding.controller.ts` devuelve error de validación del cliente antes de escribir. Prueba de valor inválido y de petición parcial con nulo. |
| Media | Informe repetitivo, fotos pequeñas y PDF viejo en caché. | El renderer, el modelo, las primitivas PDF y la versión de caché de `reports/patrol-report.service.ts` cambian juntos. 68 comprobaciones del informe pasaron. |
| Baja | Las pruebas de acceso y ronda patrón dependían de una variable de autenticación ajena al entorno aislado. | Los dos archivos de integración generan un valor efímero de prueba si falta. Ni el servidor ni las credenciales reales cambian. |

## Datos y rendimiento

El esquema migrado de PostgreSQL 17 en laboratorio tiene 89 tablas, 89 claves primarias, 144 referencias, 52 restricciones únicas, 247 restricciones de comprobación y 254 índices. RLS está habilitado y forzado en 78 tablas, con 83 políticas. Las 11 restantes corresponden a migraciones, autorización, membresías de plataforma, planes, niveles de cobro, reglas de plataforma, cambios y bajas. El número de políticas por sí solo no acredita aislamiento.

Se ejecutó el ensayo específico de 1.000 rondas en una base desechable reservada para QA. El primer cálculo de alertas tardó 151,7 ms en el servicio. En 25 consultas estabilizadas la mediana fue 46,2 ms y el percentil 95 fue 49,6 ms. Se probó la reevaluación de una marca tardía y el control de duplicados. Estas mediciones son de laboratorio y no estiman el tiempo de subida de fotos por red móvil.

La revisión no cambió el esquema ni corrigió datos de clientes. No se hizo una inspección fila por fila de producción. Falta medir durante un turno real la presión de memoria con cargas próximas al máximo, la latencia de extremo a extremo y el uso de disco según la retención.
