# Rotación de KEY_JWT

`KEY_JWT` firma/verifica los JWT y debe ser **idéntica** en pcinbox-server, server-proveedores
y server-pasarela-de-pagos. Los clientes Next (pcinbox-client / pcinbox_admin) no la usan.
Generar: `node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"` (una por entorno).

## Efectos
- Todas las sesiones activas se cierran (los usuarios deben volver a iniciar sesión).
- Si `COTIZACIONES_PHONE_ENCRYPTION_KEY` está vacía, pcinbox-server deriva de `KEY_JWT` la clave que
  cifra los teléfonos de cotizaciones: rotar sin fijarla deja esos teléfonos ilegibles.

## Pasos en cada entorno (local / QA / prod)
1. En pcinbox-server, con el KEY_JWT **actual**: `KEY_JWT='<actual>' node scripts/derive-phone-key.js`
   y pegar la línea resultante en el `.env` de pcinbox-server (si ya hay una clave fijada, no hacer nada).
2. Cambiar `KEY_JWT` por el valor nuevo en los TRES servidores.
3. Reiniciar los tres (PM2) casi al mismo tiempo, para que no haya ventana con claves distintas.
4. Probar: login, una cotización con teléfono guardado, y una llamada entre servidores (pasarela ↔ proveedores).
