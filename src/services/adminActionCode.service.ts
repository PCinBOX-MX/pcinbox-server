import crypto from "crypto";
import bcrypt from "bcrypt";
import { prisma } from "../db/prismaClient";
import { dispatchTemplateEmail } from "./mail-dispatch.service";

/**
 * Código de verificación que se envía al correo del ADMIN para autorizar el alta de
 * cajeros y clientes. Se valida (y se consume) en server-proveedores al crear el usuario.
 */
export const ADMIN_CODE_PURPOSE_CREATE_USER = "create_user";
export const ADMIN_CODE_TTL_MINUTES = 10;
const COOLDOWN_SECONDS = 60;
const MAX_SENDS_PER_HOUR = 5;
const TEMPLATE_ID = "verification-code";

function maskEmail(email: string): string {
  const [user = "", domain = ""] = String(email).split("@");
  return `${user.slice(0, 2)}${"*".repeat(Math.max(1, user.length - 2))}@${domain}`;
}

export async function requestAdminActionCode(admin: {
  idUser: bigint;
  email: string;
  name: string;
  lastname: string | null;
}, purpose = ADMIN_CODE_PURPOSE_CREATE_USER) {
  const now = new Date();
  const last = await prisma.admin_action_codes.findFirst({
    where: { idUser: admin.idUser, purpose },
    orderBy: { id: "desc" },
    select: { lastSentAt: true },
  });
  if (last) {
    const elapsed = (now.getTime() - last.lastSentAt.getTime()) / 1000;
    if (elapsed < COOLDOWN_SECONDS) {
      const wait = Math.ceil(COOLDOWN_SECONDS - elapsed);
      return {
        ok: false as const,
        status: 429,
        retryAfterSeconds: wait,
        message: `Espera ${wait} segundos para solicitar otro código.`,
      };
    }
  }
  const sentLastHour = await prisma.admin_action_codes.count({
    where: {
      idUser: admin.idUser,
      purpose,
      createdAt: { gte: new Date(now.getTime() - 60 * 60_000) },
    },
  });
  if (sentLastHour >= MAX_SENDS_PER_HOUR) {
    return {
      ok: false as const,
      status: 429,
      retryAfterSeconds: 3600,
      message: "Solicitaste demasiados códigos. Intenta de nuevo en una hora.",
    };
  }

  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
  const row = await prisma.admin_action_codes.create({
    data: {
      idUser: admin.idUser,
      purpose,
      codeHash: await bcrypt.hash(code, 10),
      lastSentAt: now,
      expiresAt: new Date(now.getTime() + ADMIN_CODE_TTL_MINUTES * 60_000),
    },
    select: { id: true },
  });

  const dryRun =
    process.env.STAFF_LOGIN_EMAIL_DRY_RUN === "true" &&
    process.env.NODE_ENV !== "production";
  if (!dryRun) {
    try {
      const result = await dispatchTemplateEmail(
        admin.email,
        "Código para dar de alta usuarios — PCinBOX",
        TEMPLATE_ID,
        {
          NAME: `${admin.name} ${admin.lastname || ""}`.trim(),
          EMAIL: admin.email,
          CODE: code,
          EXPIRES_MINUTES: String(ADMIN_CODE_TTL_MINUTES),
        },
      );
      if (result?.status === 400) {
        throw new Error(result.error || "No se pudo enviar el correo");
      }
    } catch (e) {
      await prisma.admin_action_codes.delete({ where: { id: row.id } }).catch(() => {});
      return {
        ok: false as const,
        status: 502,
        message: "No pudimos enviar el código al correo. Intenta de nuevo en un momento.",
      };
    }
  }

  return {
    ok: true as const,
    status: 200,
    data: {
      email: maskEmail(admin.email),
      expiresInMinutes: ADMIN_CODE_TTL_MINUTES,
      cooldownSeconds: COOLDOWN_SECONDS,
    },
  };
}
