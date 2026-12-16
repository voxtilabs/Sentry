# SentryCore · experiencia y continuidad

## Guardia en Android

**Alta, interrupción reproducida en el Motorola.** Después de publicar un aviso nuevo de prueba, elegimos «Responder más tarde». Al iniciar la ronda se desmontaba el componente que guardaba la elección. La base mostraba la ronda en curso y el guardia volvía al aviso. La primera corrección conservó el componente al iniciar. Al pulsar Pausar se recargó el documento y volvió a perderse la decisión.

La solución mantiene una única pantalla de trabajo en `apps/web/app/app/[role]/page.tsx` y evita abrir Visitas sin contexto. En `consentimiento-carga.tsx`, `consentimiento-puerta.tsx` y `consentimiento-sesion.ts` se conserva únicamente el aplazamiento en la pestaña. La huella cambia al cambiar de empresa, usuario, sesión o versión del aviso. Si no hay almacenamiento, el aplazamiento se limita a la pantalla. El aviso permanece disponible y no se envía una aceptación. El permiso de registrar posiciones depende del servidor.

**Media, fotos de otra ronda.** Se reprodujo un contador de fotos antiguas que confundía al guardia. `guard-round-photos.ts`, `guard-shift.tsx` y `sync-estado.tsx` separan ronda, escaneo y evento. Una foto repetida se cuenta una vez y una ya confirmada deja de figurar pendiente. No se vacía el almacén para ocultar el aviso.

**Baja, espacio útil.** Ayuda y reportes está al pie, por encima de la navegación en el desplazamiento final del Motorola. Se abrió y cerró. Se mantienen los pasos habituales de escaneo, pausa y término. Con fuente grande el usuario puede necesitar desplazarse para acceder a algunos controles.

## Panel y tutoriales

| Rol | Vistas por tamaño | Comprobación |
|---|---:|---|
| Administrador | 17 | Organización, informes, visitas, cuenta, ajustes, ayuda y tour de 11 pasos |
| Supervisor | 12 | Selección de recinto, planificación, operación, informes y tour de 13 pasos |
| Plataforma | 6 | Empresas, revisiones, grupos, facturación, supervisión y sesiones |

Se probaron 35 vistas en escritorio y las mismas 35 en móvil. Se inspeccionaron capturas de resumen, informes, visitas y supervisión. Sin desbordamiento horizontal global en las vistas recorridas. El inventario registró 185 apariciones de controles en escritorio, con texto base de 17 px. Contar controles visibles no certifica que se haya ejecutado cada acción destructiva, cada combinación de filtros ni cada estado de facturación.

La consulta de diagnóstico devolvió dos HTTP 404 en la cuenta sin módulo, uno por tamaño. El componente contrasta la respuesta con el catálogo de funciones. Se verificó la ruta habilitada por separado. Se comprobaron los doce tutoriales del sitio público y anchos entre 320 y 1440 px.

## Prueba de campo aún necesaria

Probar la lectura de cada etiqueta en ambos sentidos del recorrido, comparar el orden y la hora y registrar la precisión GPS en los puntos físicos. Para el estacionamiento, documentar conexión, tamaño de las imágenes, número de reintentos, hora de cierre y recepción del último archivo. No hay medición de cobertura del recinto en esta revisión.

## Verificación adicional en el Motorola

Al volver al inicio, el final de «Iniciar ronda» quedaba debajo de la navegación fija en el dispositivo de QA. Se redujo el espacio vertical solo en la tarjeta previa al inicio en móviles. Se conservaron el tamaño de la letra, los botones y el orden. En la ventana probada de 432 × 869 píxeles CSS el borde inferior del botón pasó de 857 a 734, con el inicio de la navegación en 750. Se comprobó el destino táctil cuatro píxeles por encima del borde inferior. Fuentes más grandes, textos más largos y pantallas más bajas todavía pueden requerir desplazamiento.
