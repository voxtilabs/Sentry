# SentryCore · seguridad defensiva
15 de diciembre de 2026

## Cambios comprobados

| Componente | Resultado inicial de npm audit --omit=dev | Resultado tras actualizar |
|---|---|---|
| API, web y contratos compartidos | 4 avisos, uno crítico, uno alto y dos moderados | 0 avisos en el inventario consultado |
| Proyecto Android | 12 avisos, uno crítico, cinco altos y seis moderados | 7 avisos, tres altos y cuatro moderados |

Se actualizaron los archivos de bloqueo, se fijó semver 7.8.6 para BullMQ y se alineó Zod 4.6.7 en API, web y contratos compartidos. Se mantuvieron validaciones estrictas, límites, campos omitidos y mensajes útiles si faltan opciones de correo. Referencia externa de la migración de validación en [GitHub Advisory Database](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5).

**Pendiente en las herramientas Android.** El árbol de Expo contiene avisos altos asociados a @expo/cli, image-size y zod, y moderados en @expo/fingerprint, expo, glob y minimatch. Parte de los avisos se heredan por dependencia. El árbol de npm incluye herramientas de configuración y empaquetado. La presencia en ese árbol no acredita que una ruta afectada se ejecute en la APK. No se forzó un cambio incompatible de SDK ni se sustituyó el paquete publicado. La próxima revisión nativa debe comprobar el árbol resuelto, compilar en modo release y repetir cámara, OCR, puente, NFC y almacenamiento con el nuevo binario.

## Controles y límites de la auditoría

- **Acceso y sesiones.** Se ejecutaron pruebas con roles y organizaciones distintas, privilegios efectivos, sesiones y políticas de fila. Se mantiene la validación del servidor. Aplazar el aviso de ubicación no crea una aceptación ni habilita la geolocalización en el servidor.
- **Entradas y salidas.** Se revisaron validadores, restricciones de configuración, tratamiento de errores, consultas con parámetros y datos que se proyectan en diagnósticos. Los errores técnicos de la app se muestran mediante una lista de campos permitidos.
- **Navegador.** La API aplica Helmet y controles de origen y CSRF diferenciados entre el panel y el formulario público. Se comprobaron navegación y validación funcional. La revisión no certifica todos los destinos externos, rutas dinámicas, entradas HTML o consultas SQL posibles.
- **Datos.** El código del aviso usa una huella por cuenta, usuario, sesión y versión. La clave de interfaz no alimenta autenticación. Los informes reales quedaron en el escritorio local, fuera de los anexos y del repositorio.
- **Disponibilidad.** La espera de conexiones y el número de recepciones multipart son acotados. El diagnóstico del servidor no justifica atribuirle automáticamente cualquier ronda incompleta.
- **Operación.** Las credenciales que se compartieron en la conversación requieren rotación coordinada por el responsable. No se modificaron secretos. Para preservar sesiones y códigos vigentes conviene verificar compatibilidad y reversión antes de rotar material de firma.

Se limitaron las comprobaciones de producción al funcionamiento autorizado. Las pruebas con datos sintéticos y la carga se ejecutaron en un entorno separado. No se hicieron ataques, pruebas de saturación en producción ni auditorías intrusivas de servicios externos. Un inventario sin avisos conocidos no garantiza ausencia de defectos.
