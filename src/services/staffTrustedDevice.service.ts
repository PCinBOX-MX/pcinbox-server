import crypto from "crypto";
import { prisma } from "../db/prismaClient";

/** Días que un navegador verificado queda como habitual antes de pedir código otra vez. */
export function trustedDeviceDays(): number {
  const n = Number(process.env.STAFF_TRUSTED_DEVICE_DAYS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 7;
}

/** Máximo de navegadores de confianza por cuenta (se descartan los más antiguos). */
const MAX_TRUSTED_PER_USER = 5;

function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

/** ¿Este navegador (llave secreta emitida por el servidor) sigue siendo de confianza para la cuenta? */
export async function isTrustedDevice(
  idUser: bigint,
  rawToken: unknown,
): Promise<boolean> {
  const token = String(rawToken ?? "").trim();
  if (!/^[a-f0-9]{64}$/.test(token)) return false;
  const row = await prisma.staff_trusted_devices.findFirst({
    where: {
      idUser,
      tokenHash: hashToken(token),
      expiresAt: { gt: new Date() },
    },
    select: { id: true },
  });
  if (!row) return false;
  await prisma.staff_trusted_devices
    .update({ where: { id: row.id }, data: { lastUsedAt: new Date() } })
    .catch(() => {});
  return true;
}

/** Marca este navegador como habitual: devuelve la llave (solo se entrega una vez). */
export async function issueTrustedDevice(
  idUser: bigint,
  meta: { userAgent?: string; clientIp?: string },
) {
  const token = crypto.randomBytes(32).toString("hex");
  const days = trustedDeviceDays();
  await prisma.staff_trusted_devices.create({
    data: {
      idUser,
      tokenHash: hashToken(token),
      userAgent: String(meta.userAgent || "").slice(0, 255) || null,
      clientIp: String(meta.clientIp || "").slice(0, 64) || null,
      expiresAt: new Date(Date.now() + days * 24 * 60 * 60 * 1000),
    },
  });

  // Limpieza: vencidos fuera y, si hay demasiados, se descartan los más antiguos.
  await prisma.staff_trusted_devices
    .deleteMany({ where: { idUser, expiresAt: { lte: new Date() } } })
    .catch(() => {});
  const all = await prisma.staff_trusted_devices.findMany({
    where: { idUser },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (all.length > MAX_TRUSTED_PER_USER) {
    await prisma.staff_trusted_devices
      .deleteMany({
        where: { id: { in: all.slice(MAX_TRUSTED_PER_USER).map((r) => r.id) } },
      })
      .catch(() => {});
  }
  return { token, days };
}

/** Revoca todos los navegadores de confianza de una cuenta. */
export async function revokeTrustedDevices(idUser: bigint) {
  await prisma.staff_trusted_devices.deleteMany({ where: { idUser } });
}
