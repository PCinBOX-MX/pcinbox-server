import { prisma } from "../../db/prismaClient";
import { Request, Response } from "express";
import jwt from "jsonwebtoken";
import {
  hasPassword,
  signPayload,
  verifyPassword,
  writeErrorLogs,
} from "./../../services/index.service";
import { SendEmailWelcomeUser } from "../../services/sendgrid.service";
import { DateTime } from "luxon";
import { uploadPhotoUser, getPhotoUserAWS, deletePhotoUserAWS } from "./../../imagekit/imagekit";
import "../../config/loadEnv";
import CustomRequestI from "./../../interfaces/customrequest.interface";
import { dispatchTemplateEmail } from "../../services/mail-dispatch.service";
import { hasUserPhone, maskUserPhone, buildPhoneReminderState } from "../../utils/phoneMask.util";
import {
  confirmRegisterVerificationCode,
  requestRegisterVerificationCode,
  resendRegisterVerificationCode,
} from "../../services/registerEmailVerification.service";
import { resolveClientIp } from "../../utils/http-rate-limiter.util";
import { safeEqual } from "../../utils/safeEqual.util";
import {
  clearAuthCookie,
  setAuthCookie,
} from "../../utils/authCookie.util";
import {
  isTrustedDevice,
  issueTrustedDevice,
} from "../../services/staffTrustedDevice.service";
import {
  resendStaffLoginChallenge,
  startStaffLoginChallenge,
  staffLoginRequiresCode,
  verifyStaffLoginChallenge,
} from "../../services/staffLoginVerification.service";

const fechaLocal = DateTime.now().setZone("America/Mexico_City");

type LoginUser = {
  idUser: bigint;
  email: string;
  role: string;
  name: string;
  lastname: string | null;
};

/** Respuesta de sesión iniciada (token a 3 días + datos básicos). */
async function buildLoginSuccess(user: LoginUser) {
  const token = signPayload(
    {
      email: user.email,
      idUser: user.idUser.toString(),
      rol: user.role,
    },
    "3d",
  );
  const totalFavorites = await prisma.favorites.count({
    where: { userId: Number(user.idUser), active: 1 },
  });
  return {
    ok: true,
    message: "Logueado!!",
    data: {
      token,
      email: user.email,
      name: user.name,
      lastname: user.lastname,
      idUser: user.idUser.toString(),
      role: user.role,
      totalFavorites,
    },
  };
}

/** Paso 2 del login de admin/cajero: valida el código y entrega el token. */
export const LoginVerifyCode = async (req: Request, res: Response) => {
  try {
    const { challengeId, code, trustDevice } = req.body || {};
    const result = await verifyStaffLoginChallenge(challengeId, code);
    if (!result.ok) {
      if ("retryAfterSeconds" in result) {
        res.setHeader("Retry-After", String(result.retryAfterSeconds));
      }
      return res.status(result.status).json({ ok: false, message: result.message });
    }
    const user = await prisma.users.findFirst({
      where: { idUser: result.idUser, active: 1 },
      select: {
        idUser: true,
        email: true,
        role: true,
        name: true,
        lastname: true,
      },
    });
    if (!user || !staffLoginRequiresCode(user.role)) {
      return res.status(403).json({
        ok: false,
        message: "La cuenta ya no está disponible. Inicia sesión de nuevo.",
      });
    }
    const success = await buildLoginSuccess(user);
    setAuthCookie(res, success.data.token);
    // "Recordar este navegador": el servidor emite la llave del dispositivo habitual.
    if (trustDevice === true) {
      try {
        const trust = await issueTrustedDevice(user.idUser, {
          userAgent: String(req.headers["user-agent"] || ""),
          clientIp: resolveClientIp(req),
        });
        (success.data as Record<string, unknown>).trustToken = trust.token;
        (success.data as Record<string, unknown>).trustDays = trust.days;
      } catch (error: any) {
        writeErrorLogs(`issueTrustedDevice: ${error?.message || error}`);
      }
    }
    return res.status(200).json(success);
  } catch (error: any) {
    writeErrorLogs(`LoginVerifyCode: ${error?.message || error}`);
    return res.status(500).json({ ok: false, message: "Error interno del servidor" });
  }
};

/**
 * Valida la sesión contra el servidor y devuelve el rol real de la cuenta.
 * El panel la usa antes de pintar cualquier página protegida (un token inventado
 * en el navegador no pasa).
 */
export const SessionInfo = async (req: CustomRequestI, res: Response) => {
  try {
    const userId = Number(req.idUser);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return res.status(401).json({ ok: false, message: "Sesión inválida" });
    }
    const user = await prisma.users.findFirst({
      where: { idUser: userId, active: 1 },
      select: { role: true },
    });
    if (!user) {
      return res.status(401).json({ ok: false, message: "Sesión inválida" });
    }
    return res.status(200).json({ ok: true, role: user.role });
  } catch {
    return res.status(500).json({ ok: false, message: "Error interno del servidor" });
  }
};

export const LoginResendCode = async (req: Request, res: Response) => {
  try {
    const result = await resendStaffLoginChallenge(req.body?.challengeId);
    if (!result.ok) {
      if (result.status === 429 && "retryAfterSeconds" in result) {
        res.setHeader("Retry-After", String(result.retryAfterSeconds));
      }
      return res.status(result.status).json({ ok: false, message: result.message });
    }
    return res.status(200).json({ ok: true, message: result.message, data: result.data });
  } catch (error: any) {
    writeErrorLogs(`LoginResendCode: ${error?.message || error}`);
    return res.status(500).json({ ok: false, message: "Error interno del servidor" });
  }
};

export const Login = async (req: Request, res: Response) => {
  try {
    const { email: rawLogin, password, deviceId, trustToken } = req.body;
    // Acepta correo o nombre de usuario (los cajeros entran con su usuario).
    const email = String(rawLogin ?? "").trim();

    if (!email || !password) {
      return res
        .status(400)
        .json({ ok: false, message: "Faltan campos en el body json" });
    }

    const slcUser = await prisma.users.findFirst({
      select: {
        idUser: true,
        password: true,
        email: true,
        role: true,
        name: true,
        lastname: true,
      },
      where: {
        OR: [{ email: email }, { username: email.toLowerCase() }],
        active: 1,
      },
    });

    if (!slcUser) {
      return res.status(403).json({
        ok: false,
        message: `La cuenta ${email} no existe en el sistema o se eliminó`,
      });
    }

    if (!slcUser.password) {
      return res.status(400).json({
        ok: false,
        message: `El usuario ${slcUser.email} no tiene contraseña`,
      });
    }
    //Verificamos que si este correcta su password
    const veryPass: boolean = await verifyPassword(password, slcUser.password!);

    if (!veryPass) {
      return res.status(400).json({
        ok: false,
        message: "La contraseña o el correo electrónico son incorrectos",
      });
    }

    // Admin y cajero: el acceso se completa con un código enviado al correo.
    // Navegador habitual (llave emitida por el servidor y vigente): entra sin código.
    // Un navegador nuevo, otro equipo, modo privado o datos borrados no la tienen.
    const trusted =
      staffLoginRequiresCode(slcUser.role) &&
      (await isTrustedDevice(slcUser.idUser, trustToken));

    if (staffLoginRequiresCode(slcUser.role) && !trusted) {
      const challenge = await startStaffLoginChallenge(
        {
          idUser: slcUser.idUser,
          email: slcUser.email,
          name: slcUser.name,
          lastname: slcUser.lastname,
        },
        { deviceId, clientIp: resolveClientIp(req) },
      );
      if (!challenge.ok) {
        if ("retryAfterSeconds" in challenge) {
          res.setHeader("Retry-After", String(challenge.retryAfterSeconds));
        }
        return res
          .status(challenge.status)
          .json({ ok: false, message: challenge.message });
      }
      return res.status(200).json({
        ok: true,
        requiresVerification: true,
        message: `Enviamos un código de verificación a ${challenge.data.email}`,
        data: challenge.data,
      });
    }

    const success = await buildLoginSuccess(slcUser);
    setAuthCookie(res, success.data.token);
    return res.status(200).json(success);
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      error: error.message,
      message: "Error interno del servidor",
    });
  }
};

/**
 * Paso 1 del registro: valida datos, NO crea la cuenta, envía código al correo.
 * (Reemplaza la creación directa anterior.)
 */
function setRetryAfterHeader(
  res: Response,
  data: unknown,
): void {
  if (
    data &&
    typeof data === "object" &&
    typeof (data as { retryAfterSeconds?: number }).retryAfterSeconds ===
      "number"
  ) {
    res.setHeader(
      "Retry-After",
      String((data as { retryAfterSeconds: number }).retryAfterSeconds),
    );
  }
}

export const Register = async (req: Request, res: Response) => {
  try {
    const { name, lastname, email, password, phone, deviceId } = req.body || {};
    const result = await requestRegisterVerificationCode({
      name,
      lastname,
      email,
      password,
      phone,
      clientIp: resolveClientIp(req),
      deviceId,
    });

    if (result.status === 429) {
      setRetryAfterHeader(res, result.data);
    }

    return res.status(result.status).json({
      ok: result.ok,
      message: result.message,
      ...(result.data ? { data: result.data } : {}),
      needsEmailVerification: result.ok,
    });
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      error: error.message,
      message: "Error interno del servidor",
    });
  }
};

export const ResendRegisterCode = async (req: Request, res: Response) => {
  try {
    const { email, deviceId } = req.body || {};
    const result = await resendRegisterVerificationCode(email, {
      clientIp: resolveClientIp(req),
      deviceId,
    });

    if (result.status === 429) {
      setRetryAfterHeader(res, result.data);
    }

    return res.status(result.status).json({
      ok: result.ok,
      message: result.message,
      ...(result.data ? { data: result.data } : {}),
    });
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      error: error.message,
      message: "Error interno del servidor",
    });
  }
};

/** Paso 2: valida el código y crea la cuenta. */
export const ConfirmRegister = async (req: Request, res: Response) => {
  try {
    const { email, code } = req.body || {};
    const result = await confirmRegisterVerificationCode({ email, code });
    return res.status(result.status).json({
      ok: result.ok,
      message: result.message,
      ...(result.data ? { data: result.data } : {}),
    });
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      error: error.message,
      message: "Error interno del servidor",
    });
  }
};

/**
 * Esta ruta NO recibe ni valida un token de Google: confía en que quien llama ya verificó
 * la identidad con Google. Por eso solo la puede invocar el servidor Next del cliente
 * (callback de NextAuth), que presenta un secreto compartido (GOOGLE_LOGIN_SECRET).
 * Sin ese secreto cualquiera podría pedir una sesión para cualquier correo.
 */
function isTrustedGoogleLoginCaller(req: Request): boolean {
  const secret = process.env.GOOGLE_LOGIN_SECRET?.trim() || "";
  if (secret.length < 32) return false; // sin configurar (o débil): cerrado
  const provided = String(req.headers["x-google-login-secret"] || "").trim();
  return Boolean(provided) && safeEqual(provided, secret);
}

export const LoginGoogle = async (req: Request, res: Response) => {
  try {
    if (!isTrustedGoogleLoginCaller(req)) {
      return res.status(403).json({ ok: false, message: "No autorizado" });
    }

    const { email, name } = req.body;

    if (!email || !name) {
      return res
        .status(400)
        .json({ ok: false, message: "Faltan campos en el body json" });
    }

    let slcUser = null;

    slcUser = await prisma.users.findFirst({
      where: {
        email: email,
      },
      select: {
        idUser: true,
        role: true,
        email: true,
        name: true,
        lastname: true,
        active: true,
      },
    });

    if (!slcUser) {
      slcUser = await prisma.users.create({
        data: {
          email: email,
          name: name,
          password: null,
          lastname: null,
        },
        select: {
          idUser: true,
          role: true,
          email: true,
          name: true,
          lastname: true,
          active: true,
        },
      });

      try {
        await dispatchTemplateEmail(
          email,
          "Bienvenido a PCinBOX",
          "welcome-email-1",
          {
            NAME: name,
          },
        );
        // await SendEmailWelcomeUser(
        //   `${name}`,

        //   email,
        // );
      } catch (error: any) {
        //Notificar cuando no se haya enviado el correo
        writeErrorLogs(error);
      }
    } else if (slcUser.active == 0) {
      return res.status(400).json({
        ok: false,
        message: `La cuenta ${slcUser.email} se desvinculó y ya no se podrá usar`,
      });
    }

    // Esta ruta no valida un token de Google: nunca debe emitir sesión de personal.
    if (
      slcUser.role === "admin" ||
      slcUser.role === "support" ||
      slcUser.role === "cashier"
    ) {
      return res.status(403).json({
        ok: false,
        message: "Esta cuenta debe iniciar sesión con correo y contraseña.",
      });
    }

    let sendToken = null;

    //Generamos el token y dura 3 dias
    sendToken = signPayload(
      {
        email,
        idUser: slcUser.idUser.toString(),
        rol: slcUser.role,
      },
      "3d",
    );

    // Obtener total de favoritos
    const totalFavorites = await prisma.favorites.count({
      where: {
        userId: Number(slcUser.idUser),
        active: 1,
      },
    });

    setAuthCookie(res, sendToken);

    return res
      .status(200)

      .json({
        ok: true,
        message: "Logueado!!",
        data: {
          token: sendToken,
          email: slcUser.email,
          name: slcUser.name,
          lastname: slcUser.lastname,
          idUser: Number(slcUser.idUser.toString()),
          active: slcUser.active,
          totalFavorites,
        },
      });
  } catch (error: any) {
    writeErrorLogs(`LoginGoogle: ${error?.message || error}`);
    const isDev =
      !process.env.NODE_ENV ||
      process.env.NODE_ENV === "local" ||
      process.env.NODE_ENV === "development";
    return res.status(500).json({
      ok: false,
      error: error?.message || "Error desconocido",
      message: isDev
        ? error?.message || "Error interno del servidor"
        : "Error interno del servidor",
    });
  }
};

export const getPhone = async (req: CustomRequestI, res: Response) => {
  try {
    const user = await prisma.users.findUnique({
      where: {
        idUser: Number(req.idUser),
      },
      select: {
        phone: true,
        password: true,
        phonePromptDismissedAt: true,
      },
    });

    if (!user) {
      return res.status(404).json({
        ok: false,
        message: "Usuario no encontrado",
      });
    }

    const phone = user.phone?.trim() || null;
    const hasPhone = hasUserPhone(phone);
    const isGoogleAccount = user.password === null;
    const reminder = buildPhoneReminderState({
      isGoogleAccount,
      hasPhone,
      dismissedAt: user.phonePromptDismissedAt,
    });

    return res.status(200).json({
      ok: true,
      message: "Teléfono obtenido correctamente",
      data: {
        hasPhone,
        // Nunca devolver el teléfono en claro en lecturas (solo máscara).
        phoneMasked: maskUserPhone(phone),
        isGoogleAccount,
        reminderDue: reminder.reminderDue,
        reminderAvailableAt: reminder.reminderAvailableAt,
      },
    });
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      message: "Error interno del servidor",
      error: error.message,
    });
  }
};

export const dismissPhonePrompt = async (req: CustomRequestI, res: Response) => {
  try {
    const user = await prisma.users.findUnique({
      where: {
        idUser: Number(req.idUser),
      },
      select: {
        idUser: true,
        phone: true,
        password: true,
      },
    });

    if (!user) {
      return res.status(404).json({
        ok: false,
        message: "Usuario no encontrado",
      });
    }

    const now = new Date();
    await prisma.users.update({
      where: { idUser: user.idUser },
      data: { phonePromptDismissedAt: now },
    });

    const hasPhone = hasUserPhone(user.phone);
    const isGoogleAccount = user.password === null;
    const reminder = buildPhoneReminderState({
      isGoogleAccount,
      hasPhone,
      dismissedAt: now,
    });

    return res.status(200).json({
      ok: true,
      message: "Recordatorio pospuesto",
      data: {
        reminderDue: reminder.reminderDue,
        reminderAvailableAt: reminder.reminderAvailableAt,
      },
    });
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      message: "Error interno del servidor",
      error: error.message,
    });
  }
};

export const updatePhone = async (req: CustomRequestI, res: Response) => {
  try {
    const phone =
      typeof req.body?.phone === "string"
        ? req.body.phone.trim().replace(/\s+/g, " ")
        : "";

    if (!/^\+\d{1,3} \d{10}$/.test(phone)) {
      return res.status(400).json({
        ok: false,
        message:
          "El teléfono debe incluir una LADA válida y 10 dígitos, por ejemplo: +52 4771234567",
      });
    }

    const user = await prisma.users.findUnique({
      where: {
        idUser: Number(req.idUser),
      },
      select: {
        idUser: true,
      },
    });

    if (!user) {
      return res.status(404).json({
        ok: false,
        message: "Usuario no encontrado",
      });
    }

    const updatedUser = await prisma.users.update({
      where: {
        idUser: user.idUser,
      },
      data: {
        phone,
        phonePromptDismissedAt: null,
      },
      select: {
        phone: true,
      },
    });

    const saved = updatedUser.phone?.trim() || phone;

    return res.status(200).json({
      ok: true,
      message: "Teléfono actualizado correctamente",
      data: {
        hasPhone: true,
        // El cliente ya conoce el valor que envió; no lo re-exponemos en claro.
        phoneMasked: maskUserPhone(saved),
        reminderDue: false,
        reminderAvailableAt: null,
      },
    });
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      message: "Error interno del servidor",
      error: error.message,
    });
  }
};

export const uploadPhoto = async (req: CustomRequestI, res: Response) => {
  try {
    const file = (req as any).file;

    if (!file)
      return res.status(400).json({ ok: false, message: "Foto no subida" });

    const result = await uploadPhotoUser(file, req.idUser);

    if (result) {
      return res.status(200).json({
        ok: true,
        message: "Foto actualizada correctamente",
        data: {
          rutaImg: result,
        },
      });
    }
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      message: "Error interno del servidor",
      error: error.message,
    });
  }
};

export const getPhotoUser = async (req: CustomRequestI, res: Response) => {
  try {
    const result = await getPhotoUserAWS(req.idUser);

    if (!result) {
      return res.status(200).json({
        ok: false,
        message: "Sin imagen",
        data: {
          rutaImg: "",
        },
      });
    }

    if (result) {
      return res.status(200).json({
        ok: true,
        message: "Imagen obtenida",
        data: {
          rutaImg: result,
        },
      });
    }
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      message: "Error interno del servidor",
      error: error.message,
    });
  }
};

export const ChangePassword = async (req: CustomRequestI, res: Response) => {
  try {
    const { currentPassword, newPassword } = req.body;

    const findPassHas = await prisma.users.findFirst({
      where: {
        idUser: req.idUser,
      },
      select: {
        password: true,
      },
    });

    if (!findPassHas?.password) {
      return res
        .status(400)
        .json({ ok: false, message: "Contrasena no encontrada" });
    }

    let verifyCurrentPass = await verifyPassword(
      currentPassword,
      findPassHas.password,
    );

    if (!verifyCurrentPass) {
      return res
        .status(400)
        .json({ ok: false, message: "La contraseña actual es incorrecta" });
    }
    const createdAt = DateTime.now()
      .setZone("America/Mexico_City", { keepLocalTime: true })
      .toJSDate();

    let newPasswordInsert = await hasPassword(newPassword);

    const insertNewPass = await prisma.users.update({
      where: {
        idUser: req.idUser,
      },
      data: {
        password: newPasswordInsert,
      },
    });

    if (insertNewPass) {
      await prisma.changepassword.create({
        data: {
          userId: req.idUser,
          createdAt: createdAt,
        },
      });

      return res.status(200).json({
        ok: true,
        message: "Contraseña actualizada correctamente.",
      });
    }
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      message: "Error interno del servidor",
      error: error.message,
    });
  }
};

export const deletePhoto = async (req: CustomRequestI, res: Response) => {
  try {
    await deletePhotoUserAWS(req.idUser);

    return res.status(200).json({
      ok: true,
      message: "Foto eliminada correctamente",
      data: {
        rutaImg: "",
      },
    });
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      message: "Error interno del servidor",
      error: error.message,
    });
  }
};

/**
 * Emite un JWT corto en JSON para Bearer en APIs cross-origin (pasarela).
 * Requiere cookie/Bearer ya válidos (MiddleAuthRoute). No usar localStorage.
 */
export const mintAccessToken = async (req: CustomRequestI, res: Response) => {
  try {
    const userId = Number(req.idUser);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return res.status(401).json({ ok: false, message: "Sesión inválida" });
    }

    const user = await prisma.users.findFirst({
      where: { idUser: userId, active: 1 },
      select: { idUser: true, email: true, role: true },
    });
    if (!user?.email) {
      return res.status(401).json({ ok: false, message: "Usuario no encontrado" });
    }

    const token = signPayload(
      {
        email: user.email,
        idUser: user.idUser.toString(),
        rol: user.role,
      },
      "2h",
    );

    return res.status(200).json({
      ok: true,
      data: { token },
    });
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      message: "Error interno del servidor",
      error: error?.message,
    });
  }
};

/**
 * Intercambia un JWT válido (p. ej. tras Google/NextAuth) por cookie httpOnly.
 * El token del body no debe persistirse en localStorage del cliente.
 */
export const establishAuthCookie = async (req: Request, res: Response) => {
  try {
    const token = String(req.body?.token || "").trim();
    if (!token || token === "null" || token === "undefined") {
      return res.status(400).json({ ok: false, message: "Token requerido" });
    }

    const secret = process.env.KEY_JWT || "";
    const decoded: any = jwt.verify(token, secret);
    if (!decoded?.idUser && !decoded?.email) {
      return res.status(401).json({ ok: false, message: "Token inválido" });
    }

    setAuthCookie(res, token);
    return res.status(200).json({ ok: true, message: "Cookie de sesión establecida" });
  } catch (error: any) {
    return res.status(401).json({
      ok: false,
      message: "Token inválido o expirado",
      error: error?.message,
    });
  }
};

/**
 * Sesión actual desde JWT/cookie + rol fresco de DB.
 * No confiar en `adminRole` / `idUser` del localStorage del cliente.
 */
export const getSession = async (req: CustomRequestI, res: Response) => {
  try {
    const userId = Number(req.idUser);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      return res.status(401).json({ ok: false, message: "Sesión inválida" });
    }

    const user = await prisma.users.findFirst({
      where: { idUser: userId, active: 1 },
      select: {
        idUser: true,
        email: true,
        name: true,
        lastname: true,
        role: true,
        password: true,
      },
    });

    if (!user) {
      return res.status(401).json({ ok: false, message: "Usuario no encontrado" });
    }

    return res.status(200).json({
      ok: true,
      data: {
        idUser: user.idUser.toString(),
        email: user.email,
        name: user.name,
        lastname: user.lastname,
        role: user.role,
        // Cuentas Google no tienen password local.
        authGoogle: !user.password,
      },
    });
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      message: "Error interno del servidor",
      error: error.message,
    });
  }
};

/** Limpia cookie httpOnly (el cliente también debe borrar localStorage). */
export const Logout = async (_req: Request, res: Response) => {
  clearAuthCookie(res);
  return res.status(200).json({ ok: true, message: "Sesión cerrada" });
};

export const removeAccount = async (req: CustomRequestI, res: Response) => {
  try {
    const { pass } = req.body;

    const slcUser = await prisma.users.findFirst({
      where: {
        idUser: Number(req.idUser),
      },
    });

    if (!slcUser) {
      return res.status(400).json({
        ok: false,
        message: "Usuario no encontrado con el id " + req.idUser,
      });
    }

    if (pass != "") {
      if (!slcUser.password) {
        return res.status(400).json({
          ok: false,
          message: "Esta cuenta fue creada con Google y no tiene contraseña. Intente desvincularla sin enviar contraseña.",
        });
      }
      const veryPass: boolean = await verifyPassword(pass, slcUser.password);

      if (!veryPass) {
        return res.status(400).json({
          ok: false,
          message:
            "La contraseña no coincide con la cuenta, intentelo de nuevo",
        });
      }
      await prisma.users.update({
        where: {
          idUser: Number(req.idUser),
        },
        data: {
          active: 0,
        },
      });

      clearAuthCookie(res);
      return res.status(200).json({
        ok: true,
        message: "Cuenta eliminada correctamente",
      });
    } else {
      await prisma.users.update({
        where: {
          idUser: Number(req.idUser),
        },
        data: {
          active: 0,
        },
      });

      clearAuthCookie(res);
      return res.status(200).json({
        ok: true,
        message: "Cuenta eliminada correctamente",
      });
    }
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      message: "Error interno del servidor",
      error: error.mesage,
    });
  }
};
