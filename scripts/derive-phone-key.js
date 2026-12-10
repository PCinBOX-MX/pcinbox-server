#!/usr/bin/env node
/**
 * Imprime COTIZACIONES_PHONE_ENCRYPTION_KEY equivalente a la clave que hoy se deriva de KEY_JWT.
 * Ejecutar ANTES de rotar KEY_JWT, con el KEY_JWT ACTUAL:
 *   KEY_JWT='valor-actual' node scripts/derive-phone-key.js
 * (misma derivación que src/services/quotePhoneCrypto.service.ts)
 */
const { createHash } = require("crypto");

const jwt = String(process.env.KEY_JWT || "").trim();
if (!jwt) {
  console.error("Falta KEY_JWT en el entorno (usa el valor ACTUAL, antes de rotar).");
  process.exit(1);
}
const hex = createHash("sha256").update(`pcinbox-quote-phone-v1:${jwt}`).digest("hex");
console.log(`COTIZACIONES_PHONE_ENCRYPTION_KEY=${hex}`);
