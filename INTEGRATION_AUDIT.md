# SentryCore · integración de punta a punta

## De la lectura al informe

| Límite entre componentes | Prueba realizada | Resultado |
|---|---|---|
| Aplicación y servidor | Iniciar, aplazar el aviso, abrir y cancelar NFC, desconectar la WebView de prueba, reanudar la conexión, pausar y finalizar | La ronda conservó su identificador. Se verificó el regreso al inicio. |
| Puente y cámara | Paridad de cliente y protocolo. Pruebas automatizadas de Android | Sin cambio de contrato del puente. Falta repetir con etiqueta y captura física en el lugar. |
| Escaneo y reconciliación | Marca del segundo punto fuera de orden repetida en QA con firma de laboratorio | Un único punto de avance tras reconciliar. No se acredita una segunda visita. |
| Envío y cierre | Recepción interrumpida y respuesta temporal de red en QA. Flujo con foto y cierre anticipado | El registro conservó su asociación. La prueba aislada de un punto sobre dos terminó con 50 %. |
| Datos e informes | Generación a partir de un recorrido de 14 puntos, 30 tareas y 28 imágenes | El nuevo PDF agrupa la evidencia por punto y mantiene las horas. |
| Roles y monitoreo | Humo de API con recinto sintético, permisos, tablero y configuración de pruebas | 199 de 199 después de preparar una ronda pendiente. Las cuatro pruebas del tablero precisaban una ronda visible. |

## Contratos

El inventario estático inicial detectó 52 archivos de controladores, 307 pares método y ruta y 252 patrones de ruta. Se extrajeron 155 referencias de web y móvil. Once no coincidieron literalmente. La inspección de esos casos encontró prefijos de URL, ejemplos, segmentos construidos al ejecutar y parámetros de consulta. Por ejemplo, el catálogo del supervisor opera bajo la instalación y la edición de una plantilla usa su identificador. Las acciones de cierre distinguen ruta libre y término anticipado. No se detectó una ruta rota entre esas referencias por la diferencia literal.

El conteo de patrones complementa las pruebas de API. No garantiza que se llamara a cada endpoint con cada rol y cada parámetro. Las verificaciones con PostgreSQL y Redis aislados incluyen límites de organización, programación, sesiones, reintentos, permisos, evidencia e informes. El flujo HTTP local también cubrió publicación del aviso de prueba, inicio, firma de laboratorio y registro de avance.

## Límites del diagnóstico

El 404 de diagnóstico deshabilitado se diferencia del 404 de una etiqueta desconocida y de un error del proxy. El servidor comprueba disponibilidad en su ruta interna de readiness. En el dominio público de API consultado, las rutas de readiness devolvieron 404. La verificación de disponibilidad se hizo dentro del contenedor y se contrastó con el portal público. No se habilitó una nueva ruta pública de diagnóstico.

La validación no incluye cobro con tarjeta real, emisión tributaria, cambios masivos de cuentas ni certificación de entrega de correo a cada buzón. La aceptación SMTP se informa por separado de la lectura del mensaje.
