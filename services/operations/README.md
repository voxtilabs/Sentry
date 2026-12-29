# Operación de SentryCore

Estos trabajos son independientes de la API y de la aplicación de los guardias. El [mapa de arquitectura](../../docs/operations/arquitectura-sentrycore.md) explica las conexiones. Las unidades `sentrycore-*` se ejecutan en Ubuntu. Las unidades `sc-vm-drive.*` son exclusivas del nodo Proxmox. Un archivo de unidad en Git no prueba que una copia haya terminado.

## Inventario y capacidad

- `monitor.py` toma muestras de cgroup v2 y Linux cada cinco segundos. Conserva agregados de un minuto por 90 días en SQLite. Las etiquetas CPU corresponden al host invitado. Un núcleo equivale a un segundo de CPU por segundo real. Usa memory.current para contenedores, que incluye caché. Las esperas de disco se conservan para diagnóstico sin enviar alertas. El monitor revisa los errores de almacenamiento en los últimos tres minutos del registro del kernel y comparte solo un indicador. Si SQLite falla por falta de espacio, error de E/S o volumen de solo lectura, deja un aviso en memoria hasta que vuelva a escribir.
- `capacity.py` escribe inventarios diarios durante 400 días. El CSV privado por recinto y mes atribuye los PDF a la fecha de la ronda y las fotos a la de creación. Las filas de BD se estiman con pg_column_size. Los índices compartidos y otros contenedores afectan al consumo del disco. El inventario describe objetos aún presentes. El cambio neto se mide comparando el uso del host desde ocho registros diarios.
- `demand.py` agrega hasta 48 horas de logs disponibles del contenedor de API actual y 30 días de marcas, fotos y trazas. Agrupa por minuto, recinto y guardia dentro del período activo con un minuto de tolerancia al cierre. La concurrencia real puede ser mayor si hay teléfonos sin tráfico. No se guardan cuerpos, rutas ni identificadores en el resumen de tráfico.
- `scale.py` usa un arreglo JSON privado de UUID de recintos de referencia. Cuenta los que tienen rondas en los últimos 30 días. El consumo de 90 días es tres veces su media mensual. La previsión suma todo el crecimiento de los próximos 90 días y reserva otra copia completa del histórico y de los datos nuevos. No descuenta borrados. Al dimensionar conserva un 20% libre. Otras aplicaciones, snapshots de la VM, el crecimiento de las copias y la variabilidad de fotos deben presupuestarse aparte.
- La referencia de tráfico usa todo el tráfico de la API y el coste p95 de CPU por petición de al menos cinco minutos con 10 o más peticiones, escrituras, cero 5xx y p95 de latencia inferior a 1,5 s. Divide 0,70 núcleos por ese coste, compara con el mayor minuto y escala el total de recintos. Es una señal temprana para ensayar. En una réplica aislada aumentar la simultaneidad por escalones, incluir subidas tras cortes de red y detener ante colas crecientes, errores o deterioro sostenido de la latencia.

## Instalación en la VM

Requiere Docker, Python 3.11 o posterior, systemd, Bash, Restic, Duplicati CLI, findmnt, SHA-256 y un tmpfs privado con suficiente capacidad. Los nombres de contenedor y volúmenes provienen del compose de Dokploy. Verificar los nombres y la ruta del proyecto antes de instalar en otro host.

1. Crear con permisos 0700 `/etc/sentrycore-ops`, `/var/lib/sentrycore-ops` y `/opt/sentrycore-ops`. Instalar los Python operativos y scripts de snapshot en el último directorio con propietario root y modo 0700. Instalar advisor.py en `/usr/local/lib/sentrycore-advisor.py` con modo 0755. Los binarios esperados son restic y duplicati/duplicati-cli dentro del directorio de operación.
2. Aprovisionar en el directorio de configuración los archivos reference.json, push.json, restic.key y dup.params con modo 0600. El último tiene dos líneas, --authid y --passphrase, cada una con su valor separado por un signo igual. Obtener autorización Google Drive limitada en el portal oficial de Duplicati. Guardar la frase de recuperación fuera del servidor y de la misma cuenta de Drive. No versionar los secretos ni el inventario.
3. En Kuma 1.x con un solo propietario activo, guardar primero una copia coherente de SQLite. Ejecutar kuma.cjs desde /app del contenedor por la entrada estándar de Node. Lee opcionalmente /tmp/sc-telegram.json con token y chat, genera /tmp/sc-push.json para copiarlo a push.json y vincula al bot los tres monitores HTTP. Retirar los temporales privados y recargar Kuma. El script bind-telegram.sh cifra la configuración del bot con systemd-creds. Gemma usa la credencial del analizador de logs. Los tokens en la base de Kuma requieren custodia independiente.
4. Instalar sentrycore-*.service y sentrycore-*.timer en /etc/systemd/system. Ejecutar daemon-reload, la primera captura de inventario y demanda y activar métricas antes de iniciar el asistente. Comprobar los latidos en Kuma y la ausencia de otro controlador Telegram con webhook o getUpdates para el mismo bot.
5. Activar los tres timers una vez comprobadas las rutas, los permisos y las ventanas de baja actividad. La primera copia se debe revisar junto a su restauración. El grupo de operaciones es el único destinatario de los comandos del bot.

~~~bash
systemctl daemon-reload
systemctl start sentrycore-capacity sentrycore-demand
systemctl enable --now sentrycore-metrics.service
systemctl enable --now sentrycore-{demand,capacity,snapshot}.timer
systemctl enable --now sentrycore-advisor.service
systemctl list-timers 'sentrycore-*'
journalctl -u sentrycore-snapshot -n 40
python3 -B /opt/sentrycore-ops/capacity.py --report
~~~

## Telegram y Uptime Kuma

`/metricas` resume recursos y escala. `/metricas 100` simula 100 instalaciones totales. `/detalle` presenta carga, latencia y origen de la estimación. `/estado` incluye las copias. Para pruebas, crear /run/sentrycore-ops-testing y quitarlo al terminar. Los mensajes del asistente se marcan durante esa ventana. Los eventos HTTP directos de Kuma siguen su propia plantilla.

Kuma comprueba web, landing y /ready cada minuto con reintentos. Recibe además cinco pulsos cada minuto para CPU, RAM, disco, dump local y restauración de Drive. El aviso de recursos se consolida en el asistente para evitar duplicar mensajes. Una caída total del host también detiene Kuma y el asistente. Para cubrirla se requiere un observador en otra máquina.

| Indicador | Atención | Crítico |
|---|---|---|
| CPU de Ubuntu | 70% | 85% |
| RAM de Ubuntu | 75% | 85% |
| Disco | — | 90% o menos de 10 GiB disponibles |
| Error de almacenamiento | — | Fallo detectado por Linux o al guardar las métricas |
| Errores 5xx en tres muestras | 2 | 5 |
| Subidas de fotos rechazadas en tres muestras | 2 | 3 |
| p95 alto en tres muestras | 1,5 segundos | 4 segundos en la última |
| Respaldo | Revisar el historial | 30 horas sin verificación válida |

CPU y RAM esperan tres muestras y disco se evalúa de inmediato. Un valor del 95% dispara aviso crítico. El identificador de incidente, mensaje y grupo validan los botones. Ya voy aplaza 15 minutos, Resolviendo y Omitir aplazan 30. Se edita el aviso existente, incluida la recuperación. La sugerencia de Gemma se obtiene en paralelo con reintentos acotados y un tope de 24 consultas diarias. El proceso carece de Docker, credenciales de BD o herramientas de ejecución. Solo escribe su estado y mensajes. Su guía local funciona aunque falle la IA.

## Copias y retención

El dump de las 04:00 del contenedor conserva su propia configuración. El timer adicional de las 04:25 espera hasta tres horas si hay presión de disco o rondas recientes. Limita CPU y E/S. La comprobación de ventana es previa al inicio. Una nueva ronda puede comenzar durante una copia.

1. snapshot.sh obtiene un dump nuevo, comprueba su catálogo y lo incorpora junto con el volumen de evidencias, el RDB disponible de Redis y configuración de Dokploy a Restic. Conserva tres días locales. El RDB puede ser anterior a las últimas escrituras. No reproducir automáticamente las colas tras un desastre.
2. drive.sh reconstruye el snapshot en RAM, crea un manifiesto y usa Duplicati cifrado en `SentryCore/Operaciones-v1`. Conserva versiones por 30 días. Retira la fuente en RAM antes de descargar la última versión. Comprueba hashes e identidad del snapshot y solo entonces anota transport.ok.
3. restore-test.sh levanta PostgreSQL 17 en un contenedor efímero sin red, restaura el dump y ejecuta audit_evidence.py. Se compara el tamaño y la huella de cada archivo con los de la base restaurada. drive.ok se escribe al superar las comprobaciones. Usar drive.sh --verify-only para repetir el ensayo del último snapshot con el mismo manifiesto ya cotejado.
4. Las tareas de copia no borran rondas ni fotografías de producción. Los 90 días del bot son un horizonte de planificación. La web y los PDF utilizan la base y el almacenamiento locales. Drive es un respaldo cifrado sin conexión de lectura directa con el panel. Las políticas de conservación ya existentes del servicio de la API se mantienen por separado.

Si falla, consultar el journal, dup.log y restore-drive.log bajo el directorio privado de estado. No fabricar marcadores de éxito. Para recuperar la aplicación usar Duplicati CLI con restore-path en una carpeta vacía, revisar snapshot.id y voxia.sha256 y restaurar primero en una base aislada. Mantener la clave fuera del directorio de despliegue. Los temporales /dev/shm/sc-snapshot, sc-tmp.* y sc-restore.* deben inspeccionarse tras una interrupción forzada antes de reintentar.

## VM completa en Proxmox

El script vm-drive.sh se ejecuta solo en el nodo. Requiere Duplicati CLI en /var/lib/sc-vm-drive/dup/usr/lib/duplicati y drive.params privado con credencial y una clave de recuperación independiente. El modo --historical verifica y copia el último VMA existente de la VM 200 desde WDGreen-Backups a una carpeta independiente. No modifica las imágenes antiguas.

El par sc-vm-mirror.service y sc-vm-mirror.timer revisa la partición existente a las 03:45. Solo considera el último archivo de la VM 200 con registro de finalización correcta. Si el archivo ya se replicó y tiene más de 36 horas devuelve código 2 para señalar la antigüedad. La réplica depende de que el trabajo original genere un nuevo archivo.

El modo de captura independiente sc-vm-drive requiere un volumen dedicado montado en /mnt/sc-vm200 y un archivo volume.uuid coincidente. Nunca formatea discos. La tarea comprueba que los dos discos estén incluidos, limita el ancho de banda, genera VMA comprimido con Zstandard, valida su estructura, sube a la carpeta VM200 y prueba los volúmenes de Drive. Conserva la imagen local ante un fallo. Revisar la competencia con el trabajo general de Proxmox antes de habilitar sc-vm-drive.timer. No habilitar dos capturas simultáneas. Un VMA de una fecha previa a una ampliación puede carecer de un disco.

En otro nodo, recuperar con Duplicati el VMA y su SHA-256. Verificar el nombre de archivo con el manifiesto y comprobar el contenido con zstd y vma. Elegir un ID y almacenamiento disponibles para qmrestore y validar con la red aislada. Revisar bridges, discos, BIOS, firewall, DNS, certificados, volúmenes y salud antes de dar tráfico. No iniciar dos copias con la misma IP o con despachos de correo activos.

## Pruebas locales

~~~bash
cd services/operations
python3 -B -m unittest -v
bash test-cleanup.sh
bash test-rotation.sh
for script in *.sh; do bash -n "$script" || exit; done
node --check kuma.cjs
~~~

## Rotación de una sola imagen local

Para la VM 200 hay dos modos excluyentes. Si se usa sc-vm-drive.timer, deshabilitar sc-vm-mirror.timer y excluir únicamente la VM 200 de la otra captura de Proxmox. El resto del trabajo de la partición original se conserva. Antes de cambiar el trabajo guardar su configuración. La tarea independiente se inicia a las 03:00 de Chile. El área de paso es un sistema de archivos dedicado con UUID conocido, espacio lógico de 100 GiB y límites de uso del pool. Eliminar un archivo no libera necesariamente bloques físicos hasta ejecutar fstrim en el montaje correspondiente. Revisar capacidad física y metadatos con lvs antes de crecer.

Conservar una imagen local significa que, al comenzar la siguiente captura, la anterior solo se retira si ya existe verificación completa de esa imagen en Drive y su SHA sigue coincidiendo. Antes de rotar se estima el espacio recuperable y se exige una consulta nueva a Drive que incluya la imagen y su manifiesto. Durante la captura nueva la versión anterior puede estar disponible solo en Drive. Un error de subida deja la copia local pendiente de reintento. Si se requiere que siempre exista una copia local incluso en ese intervalo se necesita espacio para dos imágenes durante la rotación.

La migración histórica es independiente. Colocar en /var/lib/sc-vm-drive/archive-list solo los nombres de los VMA antiguos aprobados, sus tamaños exactos en bytes y las fechas de modificación Unix separadas por espacios. sc-vm-archive.timer intenta un archivo por ejecución, a las 00:35, 06:35, 12:35 y 18:35. Requiere un VMA actual ya verificado en Drive y presente en el volumen local. Comprueba identidad, fecha, registro de finalización y estructura VMA. Sube a una carpeta independiente por archivo y contrasta el listado remoto, los bloques cifrados, la suma del original y la presencia de la nueva copia antes de retirar el antiguo. Los archivos históricos no se incorporan a la rotación de 30 días de la carpeta VM200. Las notas antiguas se conservan en el directorio de operación. Deshabilitar el timer de migración al completar el inventario.

Para comprobar el estado en el nodo consultar el journal de sc-vm-drive y sc-vm-archive y los registros privados capture.log, VM200.upload.log y VM200.verify.log. La existencia de un VMA legible o de una carpeta de Drive no demuestra que esté restaurado. Para el ensayo final descargar en destino aislado, verificar la suma relativa al nombre del archivo y ejecutar qmrestore con un identificador libre sin conectar la VM a la red de producción.

## Excepción de integridad conocida

El archivo privado /etc/sentrycore-ops/known-empty-photo.json identifica una sola foto histórica que ya tenía cero bytes en el origen. Se compara la ruta relativa exacta, el tamaño original esperado y la huella SHA-256 de la fila con esa excepción. El archivo debe seguir presente con cero bytes o coincidir con el original completo. Cualquier otra falta, corrupción o repetición invalida la prueba. El ensayo indica por separado cuántos archivos coincidieron con la excepción. La excepción nunca cambia la base o las fotos.
