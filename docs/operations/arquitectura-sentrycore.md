# SentryCore · Arquitectura y operación

## Mapa de conexiones

SentryCore registra recorridos de vigilancia y visitas. La misma API aplica permisos al panel web y a la aplicación Android. Cada empresa ve los recintos que tiene asignados.

**Internet → Traefik → interfaz o API → almacenamiento privado**

| Componente | Se conecta a | Responsabilidad |
|---|---|---|
| Landing en sentry.voxtilabs.cl | Turnstile y API pública | Solicita la prueba y entrega el enlace de activación por correo. |
| Panel en sentrycore.voxtilabs.cl | Next.js, puerto 3000 | Presenta las vistas por rol. Las llamadas a /api se encaminan a NestJS. |
| App Android | WebView y puente nativo | Combina la interfaz web con NFC, cámara, GPS, notificaciones y cola local. |
| NestJS, puerto 3001 | PostgreSQL, Redis, volumen de evidencias y servicios externos | Valida identidad, autorización, reglas de negocio y archivos. |
| PostgreSQL 17, 5432 | Red privada de la aplicación | Conserva empresas, permisos, visitas, rondas, marcas, tareas y referencias a archivos. |
| Redis 7, 6379 | API y trabajadores | Coordina colas y trabajos en segundo plano. Mantiene persistencia AOF. |
| Evidencias | API y respaldos | Guarda fotos y PDF. El archivo y su referencia en la base se verifican juntos. |

### Dónde se ejecuta

Proxmox aloja la VM 200. Ubuntu ejecuta Docker y Dokploy. La VM comparte CPU, memoria y tráfico con otros servicios. Dentro de la VM, SentryCore tiene su propio conjunto de contenedores. El segundo disco también contiene datos de otros proyectos.

### Dónde empezar en el código

El despliegue está en `docker-compose.dokploy.yml`. La API registra sus módulos en `apps/api/src/app.module.ts`. Los contratos comunes viven en `packages/shared`. La entrada del panel por rol está en `apps/web/app/app/[role]`. Android se construye por separado en `apps/mobile`.

## Alta, permisos y estructura

**Solicitud de demo → administrador → cliente → recinto → ruta → puntos y tareas**

1. La landing obtiene la configuración de Turnstile. El servidor valida el formulario en `/api/public-trial`. La invitación llega al correo del solicitante. La prueba comercial tiene vencimiento.
2. El administrador organiza sus clientes y crea instalaciones. Un mismo cliente puede tener varios recintos. El código del teléfono identifica la instalación.
3. El personal se administra por separado. Los permisos y asignaciones determinan qué guardias pueden iniciar jornada y qué supervisores pueden intervenir en cada recinto.
4. Tras iniciar sesión, el panel carga los ámbitos permitidos. Al cambiar de empresa se vuelve a validar la pertenencia. Un filtro de pantalla no otorga permisos.

| Rol | Operación habitual | Control que se debe verificar |
|---|---|---|
| Plataforma | Grupos, empresas, servicios, funciones habilitadas y soporte | Intervención limitada al ámbito autorizado y registro de auditoría. |
| Administrador | Clientes, instalaciones, personal, planificación, facturación e informes | Alcance de su organización, permisos y límites de la cuenta. |
| Supervisor | Guardias, rutas, jornadas, visitas, seguimiento y revisión | Acceso por empresa o recinto, con permisos específicos para gestionar personal. |
| Guardia | Jornada, rondas, visitas, novedades y evidencias | Dispositivo, usuario y recinto correctos antes de cada escritura. |

### Cómo se separan los datos

Autenticación y renovación pasan por `auth`. Los módulos `roles`, `rules` y `database` resuelven el contexto de trabajo. PostgreSQL aplica políticas de seguridad por fila (RLS) con el rol de la aplicación. Los procesos de respaldo necesitan leer el conjunto completo y usan una identidad distinta. Los reportes deben respetar el mismo alcance que la pantalla.

**Prueba de aceptación.** Crear dos recintos del mismo cliente, asignar un supervisor a uno y verificar que ni el listado ni la descarga directa den acceso al otro. Consultar `docs/autorizacion.md` para el detalle de permisos.

## Del recorrido patrón a la ronda

### Preparación

En Android, el supervisor o administrador graba el recorrido de referencia. El módulo `reference` recibe la configuración, las muestras, los escaneos y la finalización. El orden distingue el recorrido previsto del orden en que llegaron los paquetes. Cada etiqueta identifica un punto. La ubicación y su precisión son observaciones independientes.

Planificación utiliza las rutas disponibles, las asignaciones y las ventanas de turno. Un guardia también puede iniciar una ronda voluntaria cuando el recinto lo permite.

| Momento | Conexión | Qué comprobar si falla |
|---|---|---|
| Iniciar | guard → routes → voluntary-patrol | Permiso, instalación del equipo, ronda activa y ruta con puntos. |
| Escanear | Android NFC → bridge → guard → scans | Etiqueta esperada, actividad en primer plano, hora del dispositivo y acuse del servidor. |
| Ubicar | geo → patrol_tracks | Precisión, antigüedad de la lectura, distancias y muestras cercanas. |
| Responder | checklists → responses | Identidad de tarea, tipo, respuesta y evidencia exigida. |
| Adjuntar | evidence → scans → photos | Tamaño, hash, archivo en disco y referencia a la marca. |
| Terminar | guard → confirm-flow o finish-early | Estado de cierre, cola pendiente, marcas reales y datos que faltan. |

### Tres estados que conviene distinguir

Una lectura física puede quedar pendiente de confirmación. Un cierre puede existir antes de que llegue la última foto. Un informe puede haberse calculado antes de que la cola terminara. Para investigar hay que comparar las marcas en PostgreSQL, las respuestas y los archivos con la versión del PDF.

**Código.** `apps/mobile/src/nfc`, `bridge`, `geo` y `offline`. En la API, consultar `guard`, `geo`, `reference`, `scheduling`, `checklists`, `evidence` y `sync`.

## Teléfono, portería y novedades

### Red intermitente y reintentos

La app combina WebView y funciones nativas. La disponibilidad depende de la sesión, de los datos ya descargados y del estado del sistema operativo. El guardia necesita conectividad para autenticar una cuenta nueva y completar las sincronizaciones con el servidor.

| Flujo | Datos y conexión | Revisión |
|---|---|---|
| Reabrir la app | Estado local y renovación de sesión | Comprobar la versión, el recinto vinculado y si existe una ronda recuperable. |
| Bloquear y desbloquear | Ciclo de vida de Android y lector NFC | Probar una lectura nueva tras cada desbloqueo. Comprobar que otro visor no tomó la etiqueta. |
| Enviar pendientes | route-store, sync-queue y sync-task → /api/sync | Contrastar la cola con el acuse. Evitar repetir un registro ya aceptado. |
| Visita de ingreso | Cámara y OCR → formulario → visits | Confirmar nombre, RUT y patente. La lectura de texto y la consulta de vehículo son operaciones distintas. |
| Visita recurrente o salida | returning-visitor, find-exit y exit | Aplicar el ámbito autorizado. Verificar identidad y la visita abierta antes de asociar la salida. |
| Vehículo | visits → vehicle-lookup, cuando está activo | Si falta una fuente, conservar el dato como desconocido. No inferir antecedentes. |
| Novedad | Registro del evento y sus fotos | Verificar el libro de novedades aunque la ronda ya esté cerrada. |

### Diagnóstico seguro

Anotar recinto, hora local con fecha, versión, acción y resultado. Comparar la hora del evento con la de recepción. Evitar enviar RUT, fotos, códigos de acceso o credenciales al grupo de alertas. Antes de borrar datos de Android, confirmar si quedan evidencias por enviar.

**Código.** En Android, revisar `src/visits`, `src/offline` y `src/observability`. En el servidor, `visits`, `sync`, `consent`, `feedback` y `observability`. La consulta externa vive en `services/vehicle-lookup`.

## Supervisión, informes y cobros

### Seguimiento

La vista de jornada indica quién inició actividad. La vista en vivo necesita una ronda en curso en un recinto permitido. El canal de eventos del supervisor entrega actualizaciones del servidor al navegador mediante SSE. Si falta el recorrido, comprobar primero la selección del recinto y después las últimas coordenadas aceptadas.

| Función | Origen y destino | Evidencia de funcionamiento |
|---|---|---|
| Resumen | dashboard y stats → datos del período | Mismo filtro de fechas y recintos que el detalle. Separar rondas en curso, cerradas e incompletas. |
| Seguimiento | supervisor → sites → stream | Acceso al recinto, canal conectado, evento reciente y trayectoria legible. |
| Informes | reports → PostgreSQL y evidencias | Las tareas, fotos, horas y marcas corresponden al mismo identificador de ronda. |
| Correo | Reglas → cola → proveedor de correo | Destinatarios por frecuencia y umbral, envío y respuesta del proveedor. La aceptación no garantiza llegada a la bandeja. |
| Notificaciones | push y escalation | Separar eventos del negocio de avisos técnicos sobre infraestructura. |
| Suscripción | billing → Mercado Pago → webhook | Verificar firma y cobro antes de habilitar el servicio. Volver del portal no confirma el pago. |
| Factura | Emisión por el emisor → folio y PDF → panel | La emisión en el SII es manual. El administrador autorizado descarga el documento. |

### Cómo rastrear un informe

1. Identificar la ronda exacta, la sede y la zona horaria. Comparar sus puntos previstos con las marcas recibidas.
2. Revisar respuestas y fotos asociadas. Contrastar el archivo físico con el tamaño y el hash guardados.
3. Revisar la versión del PDF y cuándo se generó. Consultar el historial de entrega antes de reenviar para evitar duplicados.

**Referencias.** `apps/api/src/reports/patrol-report.service.ts`, `docs/correos-y-resumenes.md` y `docs/facturacion.md`.

## Capacidad y alertas

**Linux y Docker → monitor → SQLite → resumen sin identificadores → Telegram**

| Frecuencia | Qué se mide | Para qué sirve |
|---|---|---|
| 5 segundos | CPU de los contenedores, memoria y presión de E/S | Detectar ráfagas al subir fotos y distinguirlas de la carga general. |
| 1 minuto | Uso del host, núcleos usados, peticiones, errores, latencia y fotos | Determinar si la demora coincide con saturación, errores o copias. |
| 1 hora | Tráfico de hasta 48 horas y actividad por minuto | Estimar demanda en el minuto más intenso y concurrencia observada. |
| 05:40 de Chile | Recinto, mes y últimos 30 días | Contar rondas, archivos y bytes. Comparar el crecimiento real con la previsión. |

### Qué pedir en el grupo

- **/estado** muestra recursos y copias. **/metricas** resume el margen del servidor y el punto para probar carga.
- **/metricas 100** simula cien recintos en total. **/detalle** presenta CPU, fotos, tráfico y demoras.
- **Ya voy**, **Resolviendo** y **Omitir 30 min** aplazan recordatorios. El bot edita el mismo aviso. Una escalada puede avisarse antes.

### Cómo interpretar el resultado

La proyección multiplica el consumo promedio de 30 días por tres. Reserva espacio para otra copia local y deja libre un 20% del disco de la VM. Los tamaños por sede estiman las filas de PostgreSQL y suman los bytes reales de fotos y PDF. Los índices compartidos y otros servicios afectan al disco general.

La referencia de CPU divide un presupuesto de 0,70 núcleos por el coste alto observado por solicitud. Es una señal para probar carga en un entorno aislado. Se debe repetir con picos simultáneos, fallos de red y subidas de imágenes antes de prometer capacidad.

**Alertas.** Kuma comprueba web, landing, API con sus dependencias, CPU, RAM, disco y copias. El asistente recibe métricas agregadas. Gemma sugiere comprobaciones sin ejecutar instrucciones. Si el proveedor falla, se usa una guía local. Código en `services/operations` y `services/log-analyzer`.

## Respaldo y recuperación

**Proxmox protege la VM completa. El respaldo de la aplicación permite recuperar datos concretos.**

| Capa | Contenido | Prueba necesaria |
|---|---|---|
| VM 200 | Configuración virtual y discos de 135 y 32 GiB | Validar el archivo VMA y ensayar su restauración en una red aislada. |
| PostgreSQL | Volcado lógico en formato personalizado | Comprobar SHA-256 y restaurar con pg_restore en una instancia aislada. |
| Aplicación | Volcado, volumen de evidencias, RDB de Redis y configuración del despliegue | Recuperar desde Drive y cotejar los archivos con el manifiesto. |
| Historial | Rondas, fotos e informes | La web consulta los datos del servidor. Drive requiere una restauración. El respaldo no elimina el historial. |

### Si se pierde el servidor

1. Preparar otro Proxmox con espacio para los dos discos. Recuperar la copia con la credencial y clave de recuperación custodiadas por separado. Comprobar integridad.
2. Restaurar con un identificador libre y mantener las interfaces de red aisladas. Comprobar las asignaciones de almacenamiento, el puente y el arranque antes de conectar la VM.
3. Verificar Docker, volúmenes, PostgreSQL, Redis y la ruta interna de disponibilidad. Comparar una ronda con sus fotos, una visita y un PDF. Mantener desactivados correos, cobros y tareas duplicadas durante el ensayo.
4. Si la copia de datos es más reciente, decidir el corte y restaurar base y evidencias de forma coherente. Evitar reproducir trabajos de Redis ya procesados. Conmutar tráfico solo con una instancia activa.

### Historial y plazos

Los 90 días del cálculo de capacidad son una proyección. La aplicación conserva sus reglas por empresa para las trazas GPS y las fotos. La rotación de una imagen local de Proxmox afecta solo a la copia de la máquina. Las rondas y la evidencia se consultan desde los volúmenes activos.

### Límites de la recuperación

El respaldo de la VM no reinstala el hipervisor, su red física ni DNS. La copia de un disco en ejecución puede requerir recuperación de PostgreSQL al arrancar. Los datos de otros proyectos presentes en esos discos exigen la misma custodia. Un archivo que ya estaba vacío en origen exige recuperar una versión anterior o la evidencia del dispositivo.

**Operación.** Consultar `services/operations/README.md`, `docs/operations/backup-restore.md` y `docs/respaldos.md`. El inventario diario y los registros de ejecución permiten comprobar lo que realmente se completó.
