# SentryCore · auditoría de continuidad
15 de diciembre de 2026

## Decisión operativa

La revisión encontró problemas reproducibles en la continuidad de la ronda, el indicador de evidencia, la validación de configuración y la presentación del informe. Las correcciones se mantienen en API y web. No requieren un nuevo binario para la app de guardias que carga el portal. Los cambios del archivo de dependencias de Android corresponden a futuras compilaciones.

| Prioridad | Qué vio el usuario | Resultado |
|---|---|---|
| Alta | El aviso de ubicación volvía a abrirse y ocultaba los controles al cambiar de estado | Corregido y repetido dos veces en el Motorola. El aplazamiento no otorga consentimiento. |
| Alta | Evidencia interrumpida y cierre lento | En el ciclo de continuidad se aislaron la recepción de fotos, la transacción, la conciliación y el despacho posterior. Validado en QA con cortes controlados. |
| Alta | Configuración parcial que podía sobrescribir opciones al actualizar dependencias | Detectado y corregido en laboratorio. Cambios parciales, límites y solicitudes inválidas cubiertos por pruebas. |
| Media | Fotos de otra ronda aparecían en el contador | Se filtran por ronda, escaneo y evento. La evidencia histórica se conserva. |
| Media | Bitácora repetitiva y evidencia difícil de leer | Se agruparon los datos por punto, se ampliaron fotos y porcentaje, se retiraron barra y cronología adicional y se incorporó el pie gris. |
| Abierta | Cero puntos acreditados en la ronda operativa de las 17:56 | El servidor recibió el cierre sin escaneos registrados. Falta evidencia del dispositivo para identificar la causa. No se alteró el cumplimiento. |

## Alcance comprobado

El inventario inicial leyó 1.298 archivos versionados, incluidos 1.238 de texto. Clasificó 1.102 archivos de código y 319 de pruebas. Se revisaron en detalle áreas prioritarias de continuidad, acceso, configuración, informes y navegación. El inventario automatizado no equivale a revisión manual de cada línea ni acredita que todas las rutas estén libres de defectos.

La revisión combinó pruebas locales, verificación del teléfono y comprobaciones de disponibilidad. El módulo solicitado Elephant Goldfish no estaba instalado entre las herramientas utilizables. Se aplicaron las guías disponibles de QA y seguridad, pruebas de integración, revisión de código y Playwright.

## Peso y fidelidad

El informe de referencia de 16 páginas ocupa 2.456.038 bytes. La variante sin pérdida ocupa 2.441.305 bytes con píxeles equivalentes en sus 28 fotos. Los datos fotográficos por sí solos ocupan más de 2,3 MB. La alternativa de 889.648 bytes conserva el texto y las 28 fotos con menos resolución. Se mantuvo la calidad de evidencia predeterminada. Los ejemplos reales permanecen en el escritorio del responsable.

## Documentos de soporte

- [Servidor y datos](BACKEND_AUDIT.md)
- [Panel y Android](FRONTEND_AUDIT.md)
- [Contratos e integración](INTEGRATION_AUDIT.md)
- [Controles y dependencias](SECURITY_AUDIT.md)
- [Resultados y reproducción](QA_RESULTS.md)

Los siguientes criterios de aceptación requieren trabajo en terreno. Medir cada etiqueta real, verificar coordenadas conocidas y comparar la evidencia local con la recibida después de perder cobertura. Continúa pendiente la actualización compatible de herramientas de Expo y Metro. No se dispone de evidencia para prometer cero errores.
