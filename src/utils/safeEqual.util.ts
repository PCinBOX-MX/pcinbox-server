import { createHash, timingSafeEqual } from "crypto";

/** Compara secretos en tiempo constante (sin filtrar longitud ni contenido por tiempos). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}
