import crypto from "crypto";
import { prisma } from "../db/prismaClient";
import { hasPassword, verifyPassword, writeErrorLogs } from "./index.service";
import { dispatchTemplateEmail } from "./mail-dispatch.service";
import { trustedDeviceDays } from "./staffTrustedDevice.service";

/**
 * Roles del panel que confirman un código por correo al iniciar sesión.
 * El cajero entra solo con usuario y contraseña (puede no tener correo).
 */
const STAFF_2FA_ROLES = new Set(["admin"]);

export const STAFF_CODE_TTL_MINUTES = 10;
export const STAFF_MAX_RESENDS = 3;
export const STAFF_RESEND_COOLDOWN_SECONDS = 60;
export const STAFF_MAX_VERIFY_ATTEMPTS = 5;
/**
 * Tope de correos con código (envío inicial + reenvíos) en 24 h. Protege la cuota de
 * Resend (100/día). Ajustables por variable de entorno.
 */
function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}
const LIMIT_PER_DEVICE = () => envInt("STAFF_CODE_MAX_PER_DEVICE_24H", 3);
const LIMIT_PER_IP = () => envInt("STAFF_CODE_MAX_PER_IP_24H", 6);
const LIMIT_PER_USER = () => envInt("STAFF_CODE_MAX_PER_USER_24H", 4);
const LIMIT_GLOBAL = () => envInt("STAFF_CODE_MAX_GLOBAL_24H", 30);
const QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Bloqueo por intentos fallidos: al agotar los intentos de un código, la cuenta y el
 * dispositivo quedan bloqueados este tiempo (solo en ese dispositivo). Vive en la base de datos: recargar el
 * navegador, borrar datos, reiniciar el equipo o cerrar la app NO lo reinicia.
 */
const LOCK_MINUTES = () => envInt("STAFF_CODE_LOCK_MINUTES", 15);

function lockMessage(retryAfterSeconds: number): string {
  const mins = Math.ceil(retryAfterSeconds / 60);
  return `Demasiados intentos fallidos. Acceso bloqueado temporalmente. Intenta de nuevo en ${mins} minuto${mins === 1 ? "" : "s"}.`;
}

/** Segundos que faltan para que termine el bloqueo vigente (0 si no hay). */
async function activeLockSeconds(scope: {
  idUser: bigint;
  deviceHash: string | null;
}): Promise<number> {
  const lockMs = LOCK_MINUTES() * 60_000;
  const last = await prisma.staff_login_codes.findFirst({
    where: {
      lockedAt: { gte: new Date(Date.now() - lockMs) },
      // Solo ese dispositivo en esa cuenta: bloquear un equipo no afecta a los demás
      // dispositivos de la misma cuenta (sin deviceId, solo a los que tampoco lo envían).
      idUser: scope.idUser,
      deviceHash: scope.deviceHash,
    },
    orderBy: { lockedAt: "desc" },
    select: { lockedAt: true },
  });
  if (!last?.lockedAt) return 0;
  return Math.max(0, Math.ceil((last.lockedAt.getTime() + lockMs - Date.now()) / 1000));
}

async function lockChallenge(id: bigint) {
  const now = new Date();
  await prisma.staff_login_codes
    .updateMany({
      where: { id },
      data: { consumedAt: now, lockedAt: now },
    })
    .catch(() => {});
}

type SendScope = {
  idUser?: bigint;
  deviceHash?: string | null;
  clientIp?: string | null;
};

/** Correos enviados en las últimas 24 h (1 por desafío + sus reenvíos). */
async function countSends(scope: SendScope): Promise<number> {
  const agg = await prisma.staff_login_codes.aggregate({
    where: {
      createdAt: { gte: new Date(Date.now() - QUOTA_WINDOW_MS) },
      ...(scope.idUser != null ? { idUser: scope.idUser } : {}),
      ...(scope.deviceHash ? { deviceHash: scope.deviceHash } : {}),
      ...(scope.clientIp ? { clientIp: scope.clientIp } : {}),
    },
    _count: { _all: true },
    _sum: { resendCount: true },
  });
  return agg._count._all + (agg._sum.resendCount ?? 0);
}

const QUOTA_MESSAGE =
  "Alcanzaste el límite de códigos de verificación en 24 horas. Inténtalo más tarde o pide ayuda a un administrador.";

/** Devuelve un error si enviar otro correo excede algún tope (dispositivo, IP, cuenta o global). */
async function checkSendQuota(scope: {
  idUser: bigint;
  deviceHash: string | null;
  clientIp: string | null;
}) {
  // Solo el admin recibe código de inicio de sesión: sin tope diario por defecto.
  // Siguen vigentes la espera de 60 s, 3 reenvíos por código, 5 intentos y el bloqueo.
  // Para volver a activar los topes: STAFF_CODE_QUOTA_ENABLED=true.
  if (String(process.env.STAFF_CODE_QUOTA_ENABLED || "").toLowerCase() !== "true") {
    return { ok: true as const };
  }
  const [device, ip, user, global] = await Promise.all([
    scope.deviceHash ? countSends({ deviceHash: scope.deviceHash }) : Promise.resolve(0),
    scope.clientIp ? countSends({ clientIp: scope.clientIp }) : Promise.resolve(0),
    countSends({ idUser: scope.idUser }),
    countSends({}),
  ]);
  if (
    (scope.deviceHash && device >= LIMIT_PER_DEVICE()) ||
    (scope.clientIp && ip >= LIMIT_PER_IP()) ||
    user >= LIMIT_PER_USER() ||
    global >= LIMIT_GLOBAL()
  ) {
    return { ok: false as const, status: 429, message: QUOTA_MESSAGE };
  }
  return { ok: true as const };
}

export function hashDevice(deviceId: unknown): string | null {
  const v = String(deviceId ?? "").trim().slice(0, 200);
  if (!v) return null;
  return crypto.createHash("sha256").update(v).digest("hex");
}
const VERIFY_TEMPLATE_ID = "verification-code";

export function staffLoginRequiresCode(role: string | null | undefined): boolean {
  if (String(process.env.STAFF_LOGIN_2FA || "").toLowerCase() === "off") {
    return false;
  }
  return STAFF_2FA_ROLES.has(String(role || ""));
}

function generateCode(): string {
  return String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
}

export function maskEmail(email: string): string {
  const [user = "", domain = ""] = String(email).split("@");
  const head = user.slice(0, 2);
  return `${head}${"*".repeat(Math.max(1, user.length - 2))}@${domain}`;
}

async function sendCodeEmail(user: {
  email: string;
  name: string;
  lastname: string | null;
}, code: string) {
  // Solo para pruebas locales: no envía el correo (jamás aplica en producción).
  if (
    process.env.STAFF_LOGIN_EMAIL_DRY_RUN === "true" &&
    process.env.NODE_ENV !== "production"
  ) {
    return;
  }
  const result = await dispatchTemplateEmail(
    user.email,
    "Código de inicio de sesión — PCinBOX",
    VERIFY_TEMPLATE_ID,
    {
      NAME: `${user.name} ${user.lastname || ""}`.trim(),
      EMAIL: user.email,
      CODE: code,
      EXPIRES_MINUTES: String(STAFF_CODE_TTL_MINUTES),
    },
  );
  if (result?.status === 400) {
    throw new Error(result.error || "No se pudo enviar el correo");
  }
}

type ChallengeUser = {
  idUser: bigint;
  email: string;
  name: string;
  lastname: string | null;
};

/** Cuentas con un inicio de sesión en curso en este proceso (evita envíos duplicados en paralelo). */
const startingUsers = new Set<string>();

const IN_PROGRESS = {
  ok: false as const,
  status: 409,
  message: "Ya hay una solicitud en curso. Espera un momento e inténtalo de nuevo.",
};

export async function startStaffLoginChallenge(
  user: ChallengeUser,
  client?: { deviceId?: unknown; clientIp?: string },
) {
  const deviceHash = hashDevice(client?.deviceId);
  const clientIp = String(client?.clientIp || "").trim().slice(0, 64) || null;
  const startKey = user.idUser.toString();
  if (startingUsers.has(startKey)) return IN_PROGRESS;
  startingUsers.add(startKey);
  try {
    return await startStaffLoginChallengeInner(user, deviceHash, clientIp);
  } finally {
    startingUsers.delete(startKey);
  }
}

async function startStaffLoginChallengeInner(
  user: ChallengeUser,
  deviceHash: string | null,
  clientIp: string | null,
) {
  const lockLeft = await activeLockSeconds({ idUser: user.idUser, deviceHash });
  if (lockLeft > 0) {
    return {
      ok: false as const,
      status: 429,
      message: lockMessage(lockLeft),
      retryAfterSeconds: lockLeft,
    };
  }
  const quota = await checkSendQuota({ idUser: user.idUser, deviceHash, clientIp });
  if (!quota.ok) return quota;

  const code = generateCode();
  const challengeId = crypto.randomBytes(24).toString("hex");
  const now = new Date();

  await prisma.staff_login_codes.updateMany({
    where: { idUser: user.idUser, consumedAt: null },
    data: { consumedAt: now },
  });
  const row = await prisma.staff_login_codes.create({
    data: {
      challengeId,
      idUser: user.idUser,
      codeHash: await hasPassword(code),
      deviceHash,
      clientIp,
      lastSentAt: now,
      expiresAt: new Date(now.getTime() + STAFF_CODE_TTL_MINUTES * 60_000),
    },
  });

  try {
    await sendCodeEmail(user, code);
  } catch (error: any) {
    writeErrorLogs(`staffLogin send: ${error?.message || error}`);
    await prisma.staff_login_codes.delete({ where: { id: row.id } }).catch(() => {});
    return {
      ok: false as const,
      status: 500,
      message: "No se pudo enviar el código de verificación. Intenta de nuevo.",
    };
  }

  return {
    ok: true as const,
    status: 200,
    data: {
      challengeId,
      email: maskEmail(user.email),
      expiresInMinutes: STAFF_CODE_TTL_MINUTES,
      cooldownSeconds: STAFF_RESEND_COOLDOWN_SECONDS,
      maxResends: STAFF_MAX_RESENDS,
      trustDays: trustedDeviceDays(),
    },
  };
}

const INVALID_CHALLENGE = {
  ok: false as const,
  status: 400,
  message: "La verificación expiró o no es válida. Inicia sesión de nuevo.",
};

export async function resendStaffLoginChallenge(challengeIdRaw: string) {
  const challengeId = String(challengeIdRaw || "").trim();
  if (!challengeId) return INVALID_CHALLENGE;

  const row = await prisma.staff_login_codes.findUnique({ where: { challengeId } });
  if (!row || row.consumedAt || row.expiresAt <= new Date()) return INVALID_CHALLENGE;

  const resendLock = await activeLockSeconds({
    idUser: row.idUser,
    deviceHash: row.deviceHash,
  });
  if (resendLock > 0) {
    return {
      ok: false as const,
      status: 429,
      message: lockMessage(resendLock),
      retryAfterSeconds: resendLock,
    };
  }

  if (row.resendCount >= STAFF_MAX_RESENDS) {
    return {
      ok: false as const,
      status: 400,
      message: "Alcanzaste el máximo de reenvíos. Inicia sesión de nuevo.",
    };
  }
  const elapsed = (Date.now() - row.lastSentAt.getTime()) / 1000;
  if (elapsed < STAFF_RESEND_COOLDOWN_SECONDS) {
    const wait = Math.ceil(STAFF_RESEND_COOLDOWN_SECONDS - elapsed);
    return {
      ok: false as const,
      status: 429,
      message: `Espera ${wait} segundos antes de pedir otro código.`,
      retryAfterSeconds: wait,
    };
  }

  const user = await prisma.users.findFirst({
    where: { idUser: row.idUser, active: 1 },
    select: { idUser: true, email: true, name: true, lastname: true },
  });
  if (!user) return INVALID_CHALLENGE;

  const quota = await checkSendQuota({
    idUser: row.idUser,
    deviceHash: row.deviceHash,
    clientIp: row.clientIp,
  });
  if (!quota.ok) return quota;

  const code = generateCode();
  // Reclama el reenvío de forma atómica (evita dobles envíos concurrentes).
  const claimed = await prisma.staff_login_codes.updateMany({
    where: { id: row.id, consumedAt: null, resendCount: row.resendCount },
    data: {
      codeHash: await hasPassword(code),
      resendCount: { increment: 1 },
      verifyAttempts: 0,
      lastSentAt: new Date(),
    },
  });
  if (claimed.count === 0) return IN_PROGRESS;

  try {
    await sendCodeEmail(user, code);
  } catch (error: any) {
    writeErrorLogs(`staffLogin resend: ${error?.message || error}`);
    return {
      ok: false as const,
      status: 500,
      message: "No se pudo enviar el código de verificación. Intenta de nuevo.",
    };
  }
  return {
    ok: true as const,
    status: 200,
    message: `Enviamos un nuevo código a ${maskEmail(user.email)}`,
    data: {
      cooldownSeconds: STAFF_RESEND_COOLDOWN_SECONDS,
      resendsRemaining: STAFF_MAX_RESENDS - (row.resendCount + 1),
    },
  };
}

export async function verifyStaffLoginChallenge(
  challengeIdRaw: string,
  codeRaw: string,
) {
  const challengeId = String(challengeIdRaw || "").trim();
  const code = String(codeRaw || "").replace(/\s+/g, "");
  if (!challengeId || !/^\d{6}$/.test(code)) {
    return {
      ok: false as const,
      status: 400,
      message: "Ingresa el código de 6 dígitos.",
    };
  }

  const row = await prisma.staff_login_codes.findUnique({ where: { challengeId } });
  if (!row || row.consumedAt || row.expiresAt <= new Date()) return INVALID_CHALLENGE;

  const verifyLock = await activeLockSeconds({
    idUser: row.idUser,
    deviceHash: row.deviceHash,
  });
  if (verifyLock > 0) {
    return {
      ok: false as const,
      status: 429,
      message: lockMessage(verifyLock),
      retryAfterSeconds: verifyLock,
    };
  }

  // Una sola verificación a la vez por desafío (también entre instancias): las peticiones
  // en paralelo se rechazan SIN contar como intento.
  const leaseNow = new Date();
  const lease = await prisma.staff_login_codes.updateMany({
    where: {
      id: row.id,
      consumedAt: null,
      OR: [{ verifyingUntil: null }, { verifyingUntil: { lt: leaseNow } }],
    },
    data: { verifyingUntil: new Date(leaseNow.getTime() + 15_000) },
  });
  if (lease.count === 0) {
    return {
      ok: false as const,
      status: 409,
      message: "Ya hay una verificación en curso. Espera un momento.",
    };
  }

  try {
    // El intento se cuenta ANTES de comparar: las pruebas en paralelo no se saltan el límite.
    const counted = await prisma.staff_login_codes.updateMany({
      where: {
        id: row.id,
        consumedAt: null,
        verifyAttempts: { lt: STAFF_MAX_VERIFY_ATTEMPTS },
      },
      data: { verifyAttempts: { increment: 1 } },
    });
    if (counted.count === 0) {
      await lockChallenge(row.id);
      const secs = LOCK_MINUTES() * 60;
      return {
        ok: false as const,
        status: 429,
        message: lockMessage(secs),
        retryAfterSeconds: secs,
      };
    }

    const fresh = await prisma.staff_login_codes.findUnique({ where: { id: row.id } });
    const matches = await verifyPassword(code, (fresh ?? row).codeHash);
    if (!matches) {
      const used = fresh?.verifyAttempts ?? row.verifyAttempts + 1;
      const remaining = Math.max(0, STAFF_MAX_VERIFY_ATTEMPTS - used);
      if (remaining === 0) {
        await lockChallenge(row.id);
        const secs = LOCK_MINUTES() * 60;
        return {
          ok: false as const,
          status: 429,
          message: lockMessage(secs),
          retryAfterSeconds: secs,
        };
      }
      return {
        ok: false as const,
        status: 400,
        message: `Código incorrecto. Te quedan ${remaining} intento${remaining === 1 ? "" : "s"}.`,
      };
    }

    // De un solo uso: solo una petición puede consumirlo.
    const consumed = await prisma.staff_login_codes.updateMany({
      where: { id: row.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (consumed.count === 0) return INVALID_CHALLENGE;

    return { ok: true as const, status: 200, idUser: row.idUser };
  } finally {
    await prisma.staff_login_codes
      .updateMany({ where: { id: row.id }, data: { verifyingUntil: null } })
      .catch(() => {});
  }
}
