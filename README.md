# Trámites Angelito · portal para Render

Portal web de solicitudes con registro, inicio de sesión, roles (`user`, `operator`, `admin`), saldo de créditos, catálogo configurable y seguimiento de solicitudes. Usa Node.js y PostgreSQL; no guarda datos en el disco efímero del servicio.

## Despliegue

1. Sube este proyecto a un repositorio privado de GitHub.
2. En Render, crea un **Blueprint** desde ese repositorio y revisa el `render.yaml`.
3. Antes del primer despliegue, completa `ADMIN_EMAIL` y `ADMIN_PASSWORD` como valores secretos en Render. Usa una contraseña única y larga. Render genera `SESSION_SECRET` y conecta `DATABASE_URL` a PostgreSQL.
4. Render instala dependencias con `npm install`, inicia con `npm start` y verifica `/api/health`.
5. Al abrir la app, inicia sesión con el correo y contraseña iniciales. Después puedes crear usuarios desde el registro normal; las cuentas nuevas empiezan con cero créditos.

Render cobra por los recursos de pago especificados en `render.yaml`. Revisa los planes y costos vigentes antes de confirmar la creación del Blueprint. Si quieres probar primero, cambia los planes desde Render a opciones gratuitas cuando estén disponibles; la base gratuita puede tener límites de tiempo y almacenamiento.

## Operación

- El administrador agrega y desactiva servicios, asigna roles, pausa cuentas y ajusta créditos con un motivo registrado.
- En **Administración → Catálogo**, puede importar hasta 100 servicios desde CSV o JSON con vista previa. Admite `name,category,description,price,eta` o el formato `service_id,name,price,currency,estimated_time` (MXN); para este último se asignan categoría y descripción predeterminadas y se conserva el ID externo. Cuando el formato B2B omite `estimated_time`, el catálogo muestra `Por confirmar`; el ID externo se conserva para identificar duplicados.
- Los operadores pueden revisar solicitudes y actualizar su estado, pero no gestionar usuarios ni el catálogo.
- El administrador puede usar **Verificar firma** para comparar manualmente `X-DocMX-Signature` con un cuerpo crudo. El cálculo HMAC se hace en el navegador y no se envía al servidor.
- Las actas de nacimiento piden CURP; las constancias fiscales piden RFC e IdCIF. La pantalla permite enviar hasta 10 registros en lote como solicitudes separadas, con consentimiento y cobro atómico del total.
- Al crear una solicitud, el saldo se valida y descuenta en la misma transacción que registra el pedido.
- Cada envío de solicitud usa un `external_order_id` idempotente por usuario; reintentar con el mismo folio devuelve la orden existente sin cobrar otra vez.
- Las rutas API exponen `RateLimit-Limit`, `RateLimit-Remaining` y `RateLimit-Reset`, con un límite de 600 solicitudes por ventana de 15 minutos por IP.
- Si un operador marca la solicitud como `Fallida` o `Cancelada`, el saldo se devuelve una sola vez y queda en el historial. `Completada` y `En proceso` no hacen ajustes al saldo.
- El registro está abierto y siempre crea cuentas `user`; el rol de administrador solo se asigna desde la configuración inicial o por un administrador existente.
- La asignación de créditos es manual. No se incluye pasarela de pago, integración con proveedores externos ni carga de documentos.
- `DOCMX_API_BASE` queda registrada como variable de entorno del Blueprint. La aplicación todavía no la consume ni realiza llamadas a ese proveedor.
- El verificador manual no es un receptor de webhooks. Si agregas un receptor, valida la firma del cuerpo crudo en el backend antes de aceptar o procesar cada evento.

## Desarrollo local

Requiere Node.js 20 o superior y PostgreSQL. Copia `.env.example` a `.env`, crea la base, instala dependencias con `npm install` y ejecuta `npm start`. El servidor crea las tablas al iniciar.

## Seguridad y alcance

Este portal es una base para gestionar servicios administrativos legítimos propios. No está conectado al proveedor/API del HTML de referencia. No publiques credenciales en el frontend ni incluyas datos personales sensibles que no sean necesarios. Para producción, revisa la política de privacidad, limita los campos que se solicitan, añade controles de abuso y configura respaldos de PostgreSQL.
