import crypto from "crypto";

/**
 * Código de verificación de 6 dígitos de un link de pago POS.
 *
 * Se obtiene del id del link (idLinkPago) con una permutación con llave (red de Feistel de
 * 20 bits + "cycle walking") sobre 0..999999. Una permutación es biyectiva: dos links cuyos ids
 * difieran en menos de 1,000,000 NUNCA comparten código. Sin la llave (POS_INTERNAL_SECRET)
 * no se puede predecir el código de un link.
 * Debe ser idéntico en pcinbox-server (services/pos/posLinkCode.ts) y en
 * server-pasarela-de-pagos (utils/posPagoAccess.util.ts).
 */
const CODE_SPACE = 1_000_000;

function feistelRound(key: string, round: number, half: number): number {
  const mac = crypto.createHmac("sha256", key).update(`pos-code-v2:${round}:${half}`).digest();
  return mac.readUInt16BE(0) & 1023;
}

function permute20(key: string, n: number): number {
  let l = (n >> 10) & 1023;
  let r = n & 1023;
  for (let round = 0; round < 4; round++) {
    const next = l ^ feistelRound(key, round, r);
    l = r;
    r = next;
  }
  return (l << 10) | r;
}

export function posCodeFromId(key: string, idLinkPago: number): string {
  let x = Math.abs(Math.trunc(idLinkPago)) % CODE_SPACE;
  do {
    x = permute20(key, x);
  } while (x >= CODE_SPACE);
  return String(x).padStart(6, "0");
}

/** Código del link (null si falta el secreto o el id). */
export function posLinkCode(
  idLinkPago: number | bigint | string | null | undefined,
): string | null {
  const key = String(process.env.POS_INTERNAL_SECRET || "").trim();
  const id = Number(idLinkPago);
  if (!key || !Number.isFinite(id) || id <= 0) return null;
  return posCodeFromId(key, id);
}
