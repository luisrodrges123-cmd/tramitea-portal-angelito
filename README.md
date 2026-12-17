# Trámites Angelito · Portal para Render

Portal web de solicitudes con registro, roles (`user`, `admin`), créditos, catálogo DocMX, seguimiento de órdenes y descargas. Usa Node.js y PostgreSQL.

## Despliegue en Render

1. Crea o sincroniza el Blueprint desde este repositorio y verifica que `DATABASE_URL` apunte a la base PostgreSQL del servicio.
2. Define `ADMIN_EMAIL`, `ADMIN_PASSWORD` (mínimo 14 caracteres) y `SESSION_SECRET` (Render lo genera con el Blueprint).
3. En el servicio web, configura `DOCMX_API_BASE`, `DOCMX_API_KEY` y `DOCMX_WEBHOOK_SECRET` como variables de entorno privadas. La API key y el secreto no se guardan en Git ni se envían al navegador.
4. Despliega y entra con la cuenta inicial. En **Administración → Servicios**, usa **Consultar saldo DocMX** y **Sincronizar catálogo DocMX**.
5. En la configuración de webhook de DocMX, registra `https://TU-DOMINIO/api/webhooks/docmx` y el mismo secreto que está en `DOCMX_WEBHOOK_SECRET`.

`render.yaml` declara la API key y el secreto como variables `sync: false`. En un Blueprint ya existente, completa sus valores en **Render → servicio web → Environment** y vuelve a desplegar. Nunca pegues credenciales en el repositorio, el frontend o capturas públicas.

## Recargas con Mercado Pago (principal)

- Configura `MERCADOPAGO_ACCESS_TOKEN` y `MERCADOPAGO_WEBHOOK_SECRET` en **Render → servicio web → Environment**. `PUBLIC_APP_URL` ya apunta al dominio de producción.
- En Mercado Pago → Tus integraciones → Webhooks, registra `https://portal-tramites-zpax.onrender.com/api/webhooks/mercadopago` y activa el evento **Pagos**. Copia la firma secreta de esa aplicación a `MERCADOPAGO_WEBHOOK_SECRET`.
- Desde **Créditos**, cada cuenta puede recargar entre $200 y $2,500 MXN. El servidor consulta el pago a Mercado Pago y solo acredita el saldo cuando el pago aparece aprobado, con protección contra notificaciones repetidas.
- El portal no acredita saldo por regresar desde la página de éxito. No subas el token ni la firma secreta a Git ni los compartas en el chat.

## Integración DocMX

- El servidor llama `GET /api/b2b/services` y `GET /api/b2b/balance` con `X-API-Key`. La sincronización actualiza nombre, categoría, precio MXN, tiempo, ID del proveedor y campos del formulario. Los servicios de DocMX que ya no aparecen se desactivan en el portal.
- Cada servicio sincronizado presenta los campos definidos por DocMX. Los avisos que se copian desde DocMX se muestran en la campana y se administran en **Anuncios**.
- La importación de CSV/JSON admite hasta 1000 servicios DocMX, conserva `required_fields` y actualiza servicios ya importados para completar sus campos.
- En **Administración → Servicios**, el administrador puede cambiar el precio al cliente por servicio, ver el precio DocMX y restablecerlo al precio vigente del proveedor. Los precios generales sobreviven a nuevas sincronizaciones; en **Usuarios y roles** se pueden definir tarifas por usuario.
- Al solicitar un servicio, el portal valida créditos y registra el folio y el cargo en PostgreSQL antes de responder. La llamada a `POST /api/b2b/orders` continúa en segundo plano para que una demora del proveedor no detenga el formulario. Envía un `external_order_id` estable; un reintento conserva ese folio para que DocMX devuelva la orden existente en lugar de cobrar de nuevo.
- Si hay un corte de red, el portal conserva la solicitud local, reintenta automáticamente con el mismo folio y reanuda solicitudes pendientes al reiniciarse. Una respuesta definitiva de error devuelve los créditos locales. DocMX descuenta su saldo de proveedor al aceptar la orden y reembolsa sus fallos/cancelaciones.
- Las órdenes pendientes o en proceso se pueden consultar desde **Mis solicitudes**. El servidor respeta el intervalo mínimo de 30 segundos por orden para `GET /api/b2b/orders/:id`.
- Solo se cancelan órdenes pendientes. Para una orden DocMX, la cancelación se confirma primero con `DELETE /api/b2b/orders/:id`; cuando DocMX la acepta, se reembolsan los créditos del portal una sola vez.
- Los documentos se muestran al completar la orden mediante `document_url` y `documents`. Las ligas firmadas pueden caducar (aprox. 24 horas); descárgalas pronto.
- El webhook acepta `order.completed` y `order.failed`. Comprueba `X-DocMX-Signature` como `sha256=` + HMAC-SHA256 hexadecimal del cuerpo crudo, con comparación de tiempo constante. Los reembolsos de fallos son idempotentes.
- La pantalla **Verificar firma** calcula el HMAC en el navegador. No sustituye la verificación del webhook en el servidor.
- Los errores transitorios y los `429` conservan el folio; se informa `retry_after` para esperar antes de reintentar. La aplicación del portal también envía `RateLimit-Limit`, `RateLimit-Remaining` y `RateLimit-Reset` en sus respuestas API.

## Portal y créditos

- El administrador administra usuarios, roles, catálogo y créditos. También puede asignar un precio por servicio para cada usuario; sin ajuste se aplica el precio general. El administrador puede revisar y gestionar todas las solicitudes; los usuarios solo consultan sus propias solicitudes.
- En **Usuarios y roles**, el administrador puede revisar el saldo, gasto neto e historial de movimientos de cada cuenta.
- El registro crea cuentas `user` con saldo inicial cero. Los créditos pueden asignarse manualmente o recargarse desde **Créditos** mediante Stripe.
- Los formularios informan que los datos se guardan en el historial y limitan su acceso según los roles. Configura una política de privacidad y concede acceso solo a las cuentas operativas necesarias.

## Desarrollo local

Requiere Node.js 20 o superior y PostgreSQL. Copia `.env.example` a `.env`, configura una base local, instala dependencias con `npm install` y ejecuta `npm start`. El servidor crea o actualiza las tablas al iniciar.

