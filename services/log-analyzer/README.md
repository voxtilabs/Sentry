# Diagnóstico de SentryCore con Gemma

Servicio opcional de operaciones para un host Linux con Dokploy. Funciona sin tener
abierto el chat de soporte. No hay panel público, correo, modificación de rondas ni
acciones automáticas sobre las aplicaciones. Si Google tarda o deja de responder,
la captura y la consulta local siguen funcionando.

## Investigar un incidente

Ejecutar en el host. Usar la hora de Santiago. El fin de un intervalo es excluyente.

```bash
sudo sentrycore-logs --estado
sudo sentrycore-logs --resumen --horas 48
sudo sentrycore-logs --horas 48 --nivel revisar
sudo sentrycore-logs --recinto "Patio" --desde "2026-12-19 22:20" --hasta "2026-12-19 23:00"
sudo sentrycore-logs --recepcion --horas 12 --codigo GuardScan --version 0.3.11
sudo sentrycore-logs --ficha 0123456789ab
sudo sentrycore-logs --ficha 0123456789ab --json
sudo sentrycore-logs --todos --peticion 00000000-0000-4000-8000-000000000000
```

1. Comprobar `captura`, la antigüedad de `feed`, `db`, `ingest` y el estado de los cuatro
   contenedores. `cobertura` muestra reconexiones, descartes o fallos de lectura recientes.
   Si faltan latidos durante 150 segundos, el estado pasa a «revisar».
   `senales` cuenta las incidencias y cuántas tienen una hipótesis de Gemma.
   `patrones` cuenta los grupos de incidentes equivalentes. Así se distingue una
   consulta que explica varias señales de una serie de respuestas independientes.
2. Filtrar por `--empresa` o `--recinto` y hora del suceso. Con `--recepcion` se filtra
   por cuándo llegó al servidor. Una caída antigua puede llegar al recuperar la red.
   Las fechas incluyen milisegundos y desplazamiento UTC. Un reloj incoherente aparece
   como `reloj_incierto` y se ordena por recepción.
3. Anotar la referencia de 12 caracteres. `--ficha` muestra los eventos de esa ronda
   en orden, incluidos los éxitos. Si falta la ronda, usa la misma petición dentro de
   la empresa o la señal individual. Con `--todos` se ve también tráfico normal.
   `--json` entrega datos estructurados, `--limite 0` quita el tope de 30 filas.
   La ficha completa ya viene sin ese tope.
   Con `--resumen` se agrupan las señales por empresa, recinto y patrón, primero
   por gravedad y luego por frecuencia. Cada grupo incluye su primera y última
   aparición en el intervalo, la hipótesis y una ficha para abrir el contexto.
4. Comparar hechos, lectura local e hipótesis. Una ficha con `ia.estado` está pendiente
   o explica el error del proveedor. `ia.analizado` indica la fecha de la interpretación
   compartida, que puede ser anterior a otra aparición del mismo patrón.

**Un aviso no equivale a una caída.** Un mismo intento puede generar varias señales.
`GuardScan.sin_acuse` indica que el teléfono no recibió confirmación a tiempo. Una
marca NFC con firma en los 12 segundos anteriores o posteriores sirve de pista solo
si hay una candidata del mismo guardia. El número de punto se indica como temporal.
En ese caso `reenvio_marca=duplicado` confirma que el servidor ya tenía esa marca
al recibir el reintento con los mismos identificadores de cliente y servidor.
`espera_envio_decimas` mide el intervalo entre envío y aviso reportado por el
teléfono. `recepcion_menos_aviso_s` es la hora del servidor al recibir la marca
menos la hora del aviso en el teléfono. Un desfase de reloj altera esta diferencia.
Una lectura aceptada con GPS fuera de radio conserva sus mediciones relativas. Las
distancias se calculan con las coordenadas y reglas disponibles en el momento de la
consulta. Una muestra antes y otra después ayudan a investigar un salto aislado.
Incluso si Google está en espera, la lectura local indica si ambas posiciones vecinas
estaban dentro del radio, si faltaba una o si el desvío continuaba. Una medición
simultánea o redondeada en el borde no basta para asegurar el cruce. La decisión de
interfaz sigue en la API. El bot desconoce qué vio la pantalla. Si la muestra
más próxima queda a más de 15 segundos, se conserva hasta un minuto de distancia
con el sufijo `_distante` para explicar huecos de la traza. Esa muestra queda
fuera de la decisión y se trata como ausente en el patrón enviado al modelo.

`guard_refresh_recovered` indica que el servidor pudo recuperar la renovación de
la sesión. Si el contexto de petición aún no tiene empresa, el lector acepta solo
la referencia de empresa validada por AuthService en ese evento. El recinto queda
sin atribuir cuando la señal no lo identifica.

Para interpretar la ubicación se usa una única ronda activa en el momento del suceso,
una marca próxima identificada o una jornada inequívoca. Se excluyen rondas vencidas
sin cierre de la búsqueda de actividad. Si falta información, la ubicación queda sin
atribuir. Las cargas de fotos de un escaneo se enlazan por referencia interna y empresa.
El alias es local y solo se lee al presentar el informe. Una empresa o recinto sin alias
aparece con una referencia corta. `--version` solo filtra señales donde el teléfono
declaró la versión. Carecer de señales no garantiza que un teléfono funcionó bien.

### Reconstruir un envío o una demora

Un error de la aplicación y la terminación de la petición pueden ser dos señales
del mismo intento. Se vinculan si hay un único cierre de la misma empresa con la
misma referencia en un margen de cinco segundos. Ante una carga de foto interrumpida,
se busca un POST aceptado para la misma marca en los 90 segundos siguientes. El vínculo
prueba que llegó una foto de esa marca. No identifica los bytes del archivo ni confirma
que todas las fotos esperadas hayan llegado.

Cuando la aplicación y el lector emiten avisos distintos a menos de un segundo en
la misma ronda, la ficha indica si hay una única señal compañera. Muestra también
la próxima marca NFC registrada en esa ronda, sin atribuirle el punto que generó
el aviso. Los relojes inciertos se excluyen de esta comparación.

En `--estado`, revisar `muestreo.vigente`, `presion` y `esperas_pg`. Cada cinco segundos
el lector toma [contadores PSI de Linux](https://docs.kernel.org/accounting/psi.html)
del host y los grupos de control de los contenedores API y PostgreSQL. La columna
`some` mide intervalos con alguna tarea en espera de CPU, memoria o E/S. Se descartan
saltos de contador y cambios de contenedor. El detalle de `--ficha … --json` muestra
intervalos que se solapan con la petición, hasta los últimos 120 segundos. El porcentaje
máximo de espera usa como denominador la duración de cada intervalo de medición.

Una conexión de solo lectura con el rol de aplicación cuenta las sesiones activas,
transacciones inactivas, bloqueos y esperas de E/S de ese rol en
[`pg_stat_activity`](https://www.postgresql.org/docs/17/monitoring-stats.html).
Se distingue entre escritura o sincronización del registro de transacciones (WAL),
archivos de datos y transacciones de más de dos segundos en espera de E/S.
No consulta el texto de las sentencias. No mantiene una transacción entre mediciones.
Ante un fallo, la fuente continúa con los demás contadores y reintenta al minuto.
La ficha solo incorpora instantes de PostgreSQL dentro del plazo de la petición.
Cero mediciones deja la causa abierta. La presión y las esperas se comparten con
otras operaciones, y el tiempo de transacción incluye trabajo de la aplicación.

Si fallan a la vez las cuatro inspecciones de contenedores, revisar el lector antes
de diagnosticar una caída. `systemctl show sentrycore-log-feed -p TasksCurrent -p TasksMax`
y el contador `max` de `pids.events` de su grupo de control permiten detectar si el
CLI de Docker agotó la reserva de hilos. Se limita a dos el paralelismo de Go en
ese servicio y se reservan hasta 128 tareas para los procesos y sus hilos.

Las muestras se quedan en el servidor. Se purgan después de 15 minutos salvo las
que acompañan incidencias de la API. Se conservan como máximo las 6 000 más recientes
y se retiran al caducar sus incidencias. La consulta de la ficha puede ganar datos
durante los primeros segundos posteriores al suceso.

### Detectar demoras periódicas de almacenamiento

El lector sigue también la salida normal del contenedor Redis. Solo guarda el
instante y el tipo de inicio, fin, fallo de guardado RDB o espera de sincronización
de AOF. No se conecta a Redis ni obtiene el contenido de claves o trabajos.
Las marcas se conservan hasta 14 días o 24 000 filas. Las muestras de presión
incluyen el grupo de control de Redis.

`--estado` muestra `redis_24h`. Revisar `lector_conectado` y
`primera_api_disponible` antes de interpretar el conteo. La API y Redis pueden
tener ventanas históricas diferentes. Se comparan peticiones observadas de al
menos cuatro segundos, incluidas las interrumpidas, con las copias que terminaron.
Se exige un inicio y un fin exitoso en un intervalo de hasta cinco minutos.
Una copia abierta todavía no cuenta. La comparación usa como máximo los últimos
120 segundos de una petición.

`--codigo copia_redis_con_demora` agrupa las coincidencias por copia, sin mezclar
los datos de las empresas. `--ficha … --json` indica el intervalo de guardado
para cada petición afectada. Si existe la ficha de la copia, abrir la referencia
de `recursos.copia_redis.ficha` para ver también los intervalos anteriores al inicio
de la petición. Incluye el recuento de esperas AOF y si se observó una espera de
sincronización del registro de transacciones de PostgreSQL durante esa copia.

Cuando Redis y PostgreSQL comparten un único disco identificable,
`muestreo.disco_compartido` confirma que el lector pudo medir sus escrituras.
Se cruza [io.stat de cada grupo](https://docs.kernel.org/admin-guide/cgroup-v2.html)
con los [contadores del dispositivo](https://docs.kernel.org/block/stat.html).
Se excluyen particiones y capas intermedias como LVM para evitar el doble conteo.
Si cambia el contenedor, cambia el disco, se reinicia un contador o hay varios
discos candidatos, se omite la medición. Los identificadores permanecen en memoria.

`recursos.disco_compartido` suma los intervalos de medición que se solapan con
la petición o la copia. Se conservan intervalos completos, incluso cuando la espera
comenzó antes. El total del disco incluye otros procesos. La escritura contabilizada
a un contenedor puede completarse en otro intervalo y una sincronización puede
acumular más tiempo que la muestra en la que termina. Revisar `recursos.detalle`
para ver la cobertura. Estos contadores quedan en el servidor. La coincidencia
orienta la investigación y no justifica reducir la durabilidad de la base.

## Qué se conserva y qué sale

| Proceso | Acceso y alcance |
| --- | --- |
| `sentrycore-log-feed` | Lector local de Docker sin red IP. Sigue la API, la web y los mensajes de persistencia de Redis, consulta estado de API, web, Redis y PostgreSQL, y lee la regla base del paquete compartido al cambiar el contenedor API. |
| `sentrycore-log-analyzer` | Recibe únicamente por un socket UNIX de root. Descarta los textos y rutas originales antes de persistir campos permitidos. Usuario `sentrycore-logs`, sin red IP ni acceso a Docker. |
| `sentrycore-gemma` | Usuario sin acceso a Docker ni al directorio de Dokploy. Extrae patrones de la bitácora y usa la credencial cifrada de systemd. La respuesta se valida como datos y nunca se ejecuta. |
| `sentrycore-logs` | Consulta local de solo lectura con alias de operaciones. No se concede acceso a clientes o supervisores. |

La única carga a Google es una lista de hasta cuatro patrones con un número de orden
efímero por consulta. Se permiten categorías técnicas, versión de app, pasos enumerados,
bandas de demora, códigos HTTP/SQLSTATE, dos indicadores de espera de escritura
y señales como «dentro», «fuera» o «sin muestra».
No se incluyen horas absolutas, ubicaciones, nombres, empresas, identificadores, RUT,
texto libre, capturas, fotos, coordenadas, valores de etiquetas ni credenciales de la app.
Una segunda lista de campos y valores permitidos bloquea cualquier dimensión desconocida.
Este canal de diagnóstico es independiente del driver opcional de Sentry y de su DSN.

La carga inicial de PostgreSQL busca las últimas 48 horas de recepción y las rondas en
curso. Las siguientes lecturas se solapan por al menos diez minutos cada 45 segundos.
La lectura es una transacción de solo lectura con límites de tiempo, alcance por empresa
y rol de aplicación sujeto a RLS. El catálogo inicial solo aporta referencias de empresas.
El lector de Docker toma hasta 30 000 líneas disponibles por contenedor al arrancar y
sigue las nuevas. El historial anterior a la recreación del contenedor puede faltar.
La telemetría depende de lo remitido por cada dispositivo y de los módulos de cada empresa.

La bitácora está en `/var/lib/sentrycore-log-analyzer/registro.sqlite3`. Se purga
por recepción a los 14 días. Se priorizan incidencias frente a contexto si se superan
90 000 filas o 25 000 páginas usadas. El límite de la base principal es de 32 768
páginas (128 MiB con páginas de 4 KiB). El WAL y los archivos de control ocupan espacio
adicional. Si un patrón deja de tener ocurrencias se elimina su hipótesis.

Las consultas usan [Gemma en la API de Google](https://ai.google.dev/gemma/docs/core/gemma_on_gemini_api),
modelo `gemma-4-31b-it`. Un patrón nuevo espera 30 segundos para absorber datos tardíos.
Hay un límite local de 24 solicitudes en una ventana móvil de 24 horas, incluidos
los intentos fallidos, y un mínimo de un minuto entre solicitudes. Ante una respuesta
incompleta se reduce el siguiente lote. Si la API señala explícitamente el
[límite de salida](https://ai.google.dev/api/generate-content#FinishReason), solo se
aprovechan objetos completos y validados antes del corte. Las respuestas bloqueadas
por el proveedor se descartan. Los casos sin diagnóstico siguen pendientes.
Los fallos sucesivos aumentan la espera. El límite y las pausas sobreviven a
reinicios. Si se agota la cuota local, `fuentes.gemma.reintentar_desde` indica
cuándo puede liberarse la primera consulta. Los límites y costos del proveedor
son independientes. El análisis local queda disponible en todos estos casos.

## Instalar o actualizar

Requiere un host con systemd y credenciales cifradas, Python 3.11 o posterior con SQLite
y zona America/Santiago, CLI Docker local y el compose de SentryCore. El contenedor de
PostgreSQL debe permitir la conexión administrativa local que usa Dokploy para este
proyecto. El usuario de servicio dedicado no debe pertenecer a grupos adicionales.
Usar un checkout revisado y de confianza accesible solo a administradores.

```bash
cd services/log-analyzer
python3 -I -B -m unittest discover -s .
# SC_PROJECT contiene el nombre del compose, sin sufijos de servicio.
sudo bash gemma-from-dokploy.sh "$SC_PROJECT"
sudo bash install.sh "$SC_PROJECT"
sudo sentrycore-logs --estado
```

El primer script toma la clave habilitada de la organización del compose y la cifra
con la clave del host. Nunca se copia al repositorio o al entorno del contenedor.
El cifrado de la credencial no sustituye el cifrado del disco. Si se rota la clave
en Dokploy, ejecutar de nuevo ese script y `sudo systemctl restart sentrycore-gemma`.
Para actualizar solo el código basta el instalador. Las unidades quedan habilitadas en
el arranque del host, independientes del despliegue de la API y la web.

Los alias opcionales se guardan en `/etc/sentrycore-log-analyzer/places.json` con
propietario root y modo 0600. Es un objeto JSON cuyas claves son UUID de empresa o
recinto y cuyos valores son nombres de operación aprobados. No incluir guardias.

```bash
sudo systemctl is-active sentrycore-log-analyzer.socket sentrycore-log-analyzer sentrycore-log-feed sentrycore-gemma
sudo journalctl -u sentrycore-log-feed -u sentrycore-log-analyzer -u sentrycore-gemma -n 20 --no-pager
sudo sentrycore-logs --horas 48 --codigo fuera_de_radio_gps
```

Para suspender las consultas a Google se puede detener solo `sentrycore-gemma`. Para
retirar el servicio completo sin eliminar la bitácora se deshabilitan estas unidades.

```bash
sudo systemctl disable --now sentrycore-gemma.service sentrycore-log-feed.service sentrycore-log-analyzer.service sentrycore-log-analyzer.socket
```
