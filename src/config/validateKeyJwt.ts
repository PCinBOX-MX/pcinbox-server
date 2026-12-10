import "./loadEnv";

const MIN_LENGTH = 32;
const PLACEHOLDERS = new Set(["change-me", "changeme", "secret", "password", "test"]);

/**
 * KEY_JWT firma/verifica los JWT: una clave corta o de ejemplo se adivina por fuerza bruta.
 * Falla al arrancar en vez de funcionar de forma insegura.
 * Generar: node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
 */
const key = String(process.env.KEY_JWT || "").trim();
if (key.length < MIN_LENGTH || PLACEHOLDERS.has(key.toLowerCase())) {
  console.error(
    `[security] KEY_JWT inválida: debe tener al menos ${MIN_LENGTH} caracteres y no ser un valor de ejemplo. ` +
      "Genera una con: node -e \"console.log(require('crypto').randomBytes(64).toString('hex'))\"",
  );
  process.exit(1);
}
