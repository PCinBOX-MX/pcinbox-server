import crypto from "crypto";

/**
 * Código de verificación de 6 dígitos de un link de pago POS.
 * Debe coincidir exactamente con server-pasarela-de-pagos (utils/posPagoAccess.util.ts):
 * HMAC-SHA256(POS_INTERNAL_SECRET, "pos-link-code:" + referencia) -> primeros 4 bytes mod 10^6.
 * No se guarda en BD; el cajero se lo da al cliente por separado del link.
 */
export function posLinkCode(
  referencia: string | null | undefined,
): string | null {
  const secret = String(process.env.POS_INTERNAL_SECRET || "").trim();
  const ref = String(referencia || "").trim();
  if (!secret || !ref) return null;
  const mac = crypto
    .createHmac("sha256", secret)
    .update(`pos-link-code:${ref}`)
    .digest();
  return String(mac.readUInt32BE(0) % 1_000_000).padStart(6, "0");
}
