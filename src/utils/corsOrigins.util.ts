/**
 * Con `credentials: true`, cada origen permitido puede hacer peticiones con la cookie de sesión.
 * Los orígenes de desarrollo (localhost, red local, túneles ngrok) no deben aceptarse en
 * QA/producción: un subdominio ngrok liberado puede ser registrado por un tercero.
 * Para permitirlos a propósito: CORS_ALLOW_DEV_ORIGINS=true. Extras explícitos: CORS_EXTRA_ORIGINS=a,b
 */
const DEV_ORIGIN =
  /^https?:\/\/(localhost|127\.0\.0\.1|192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3})(:\d+)?$|^https:\/\/[a-z0-9-]+\.ngrok(-free)?\.(app|dev|io)$/i;

function isLocalEnv(): boolean {
  const env = String(process.env.NODE_ENV || "").trim().toLowerCase();
  return !env || env === "local" || env === "development" || env === "dev";
}

export function filterAllowedOrigins(origins: string[]): string[] {
  const allowDev =
    isLocalEnv() || String(process.env.CORS_ALLOW_DEV_ORIGINS || "").toLowerCase() === "true";
  const extras = String(process.env.CORS_EXTRA_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
  return [...origins, ...extras].filter((o) => allowDev || !DEV_ORIGIN.test(o));
}
