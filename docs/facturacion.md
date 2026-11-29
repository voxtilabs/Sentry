# Facturación y suscripciones de SentryCore

El cobro mensual usa $15.000 CLP netos por recinto con una cuenta de supervisor incluida, por supervisor adicional y por la opción de marca blanca por empresa. Se agrega IVA del 19%. La pantalla muestra neto, IVA y total antes de abrir Mercado Pago.

## Habilitar cobros

1. Configura `BILLING_ENCRYPTION_KEY` en el entorno de la API con 32 bytes aleatorios en hexadecimal y conserva una copia en el gestor de secretos. La API la usa para cifrar las credenciales del conector.
2. En la aplicación chilena de Mercado Pago, configura como destino de Webhooks la URL que muestra Superadmin → Facturación. Selecciona los eventos de **Planes y suscripciones** y **Pagos**.
3. En esa pantalla de SentryCore guarda el Access Token de producción y la firma secreta de Webhooks. Activa los cobros solo cuando la configuración esté lista.
4. Verifica el primer checkout con un comprador autorizado y verifica en Mercado Pago que el primer cobro figura aprobado. El historial de SentryCore debe mostrar el cargo una sola vez, con el mismo monto en CLP.

El checkout es hospedado por Mercado Pago. El retorno de navegación no habilita el servicio. SentryCore lo habilita para una prueba vencida solo después de verificar un cobro aprobado en la API de Mercado Pago. Cancelar evita renovaciones futuras y conserva el acceso durante el período pagado.

## Facturas del SII

1. Abre el cargo pendiente en **Superadmin → Facturación** y usa los datos tributarios que el cliente guardó para ese cargo.
2. Emite la factura en el Facturador Gratuito del SII.
3. Carga el folio y el PDF de hasta 4 MB en SentryCore. El admin de la empresa puede descargarlo en **Facturación**. El correo avisa que está disponible y enlaza al panel protegido.

El Facturador Gratuito del SII se utiliza desde su sitio oficial. La emisión sigue siendo manual hasta contratar un proveedor con API o certificar un sistema propio. Un comprobante de Mercado Pago no sustituye el documento tributario.
