import axios from "axios";
import { posLinkCode } from "./posLinkCode";
import { prisma } from "../../db/prismaClient";
import {
  applyLinkLineAdjustments,
  type LineAdjustment,
  LinkRevalidationError,
  repriceSaleToCurrent,
  revalidateSaleForNewLink,
} from "./posLinkRevalidate.service";

function resolvePasarelaBaseUrl(): string {
  const configured = process.env.API_URL_PAGOS?.trim().replace(/\/$/, "");
  if (configured) return configured;
  if (
    process.env.NODE_ENV === "local" ||
    !process.env.NODE_ENV ||
    process.env.NODE_ENV === "development"
  ) {
    return "http://localhost:8009/api/v1";
  }
  return "";
}

/**
 * Genera (o regenera) el link de pago (Mercado Pago u OpenPay) de una venta POS pendiente de pago
 * y lo persiste en pos_sales. Idempotente: si ya hay link vigente lo devuelve.
 */
export type PosLinkProvider = "mercadopago" | "openpay";

export async function ensureMercadoPagoLinkForSale(
  idPosSale: number,
  opts: {
    force?: boolean;
    /** Al regenerar con precios cambiados: mantener lo cotizado o actualizar al catálogo vigente. */
    priceMode?: "keep" | "current";
    userId?: number;
    /** Proveedor del link nuevo; por omisión se conserva el de la venta. */
    provider?: PosLinkProvider;
    /** Decisiones del admin sobre líneas sin stock / inactivas: ajustar cantidad o quitar. */
    adjustments?: LineAdjustment[];
  } = {},
) {
  let sale = await prisma.pos_sales.findFirst({
    where: { idPosSale },
    include: {
      items: true,
      payments: true,
      cashier: { select: { email: true } },
    },
  });
  if (!sale) throw new Error("Venta no encontrada");
  if (sale.status !== "pending_payment") {
    throw new Error("Solo ventas pendientes de pago pueden tener link de pago");
  }
  const currentProvider: PosLinkProvider = sale.payments.some(
    (p) => p.method === "openpay_link",
  )
    ? "openpay"
    : "mercadopago";
  const targetProvider: PosLinkProvider = opts.provider ?? currentProvider;
  const switching = targetProvider !== currentProvider;

  // Estado del link actual: uno ya pagado nunca se reemplaza.
  const prevLink = sale.idLinkPago
    ? await prisma.link_pagos.findFirst({
        where: { idLinkPago: Number(sale.idLinkPago) },
        select: { status: true },
      })
    : null;
  const prevStatus = String(prevLink?.status || "");
  if (["paid", "refunded", "charged_back"].includes(prevStatus)) {
    throw new Error(
      "El link actual ya tiene un pago registrado; no se puede generar otro.",
    );
  }

  // Solo se regenera un link vencido o rechazado: uno vigente se reutiliza (no se pierde el rastro de un pago).
  const linkExpired =
    !!sale.paymentLinkExpiresAt &&
    new Date(sale.paymentLinkExpiresAt).getTime() <= Date.now();
  const linkRejected = prevStatus === "failed" || prevStatus === "rejected";
  const replaceable = linkExpired || linkRejected;
  if (switching && sale.paymentLinkUrl && !replaceable) {
    throw new Error(
      "El link actual sigue vigente. Cambia de proveedor cuando venza o sea rechazado.",
    );
  }
  if (sale.paymentLinkUrl && !(opts.force && replaceable)) {
    return {
      paymentLinkUrl: sale.paymentLinkUrl,
      linkReferencia: sale.linkReferencia,
      idLinkPago: sale.idLinkPago,
      paymentLinkExpiresAt: sale.paymentLinkExpiresAt,
    };
  }

  // Regenerar un link vencido: antes se revisa que lo cotizado siga vigente.
  if (sale.paymentLinkUrl) {
    if (opts.adjustments?.length) {
      await applyLinkLineAdjustments(
        idPosSale,
        opts.adjustments,
        opts.userId ?? Number(sale.cashierUserId),
      );
      sale = await prisma.pos_sales.findFirst({
        where: { idPosSale },
        include: {
          items: true,
          payments: true,
          cashier: { select: { email: true } },
        },
      });
      if (!sale) throw new Error("Venta no encontrada");
    }
    const report = await revalidateSaleForNewLink(idPosSale);
    if (report.blocked) {
      throw new LinkRevalidationError(
        "LINK_BLOCKED",
        "Hay productos que ya no están disponibles. Revisa el detalle.",
        report,
      );
    }
    if (report.priceChanged) {
      if (!opts.priceMode) {
        throw new LinkRevalidationError(
          "LINK_PRICE_CHANGED",
          "Cambió el precio de algunos productos desde la cotización.",
          report,
        );
      }
      if (opts.priceMode === "current") {
        await repriceSaleToCurrent(
          idPosSale,
          report,
          opts.userId ?? Number(sale.cashierUserId),
        );
        // Con el total y las líneas ya actualizados.
        sale = await prisma.pos_sales.findFirst({
          where: { idPosSale },
          include: {
            items: true,
            payments: true,
            cashier: { select: { email: true } },
          },
        });
        if (!sale) throw new Error("Venta no encontrada");
      }
    }
  }

  const baseURL = resolvePasarelaBaseUrl();
  const secret = process.env.POS_INTERNAL_SECRET?.trim();
  if (!baseURL) throw new Error("API_URL_PAGOS no está configurada en el servidor");
  if (!secret) throw new Error("POS_INTERNAL_SECRET no está configurada en el servidor");

  const fullName = String(sale.customerName || "").trim();
  const [name, ...rest] = fullName.split(/\s+/).filter(Boolean);

  const isOpenPay = targetProvider === "openpay";
  const endpoint = isOpenPay
    ? "/openpay/linkPayPos"
    : "/mercadopago/linkPayPos";

  let data: any;
  try {
    const response = await axios.post(
      `${baseURL}${endpoint}`,
      {
        name: name || null,
        lastname: rest.join(" ") || null,
        email: sale.customerEmail || null,
        // Correo interno que OpenPay exige aunque el cliente no lo dé (no recibe avisos).
        fallbackEmail: sale.cashier?.email || null,
        phone: sale.customerPhone || null,
        monto: Number(sale.total),
        referenciaPos: sale.folio,
        // Concepto del cobro en OpenPay: el mismo texto de "Notas de la venta" del POS.
        notes: sale.notes || null,
        products: sale.items.map((it) => ({
          idProduct: Number(it.productId),
          name: it.productName,
          price: Number(it.unitPrice),
          quantity: Number(it.quantity),
        })),
      },
      { headers: { "X-POS-Internal-Secret": secret }, timeout: 45000 },
    );
    data = response.data;
  } catch (error: any) {
    throw new Error(
      error?.response?.data?.message ||
        error?.message ||
        "No se pudo generar el link de pago",
    );
  }
  if (!data?.ok || !data?.link) {
    throw new Error(data?.message || "No se pudo generar el link de pago");
  }

  await prisma.$transaction(async (tx) => {
    await tx.pos_sales.update({
      where: { idPosSale },
      data: {
        paymentLinkUrl: String(data.link),
        checkoutLinkUrl: String(data.link),
        linkReferencia: data.referencia ? String(data.referencia) : null,
        idLinkPago: data.idLinkPago != null ? Number(data.idLinkPago) : null,
        paymentLinkExpiresAt: data.expiredAt ? new Date(data.expiredAt) : null,
      },
    });
    if (switching) {
      await tx.pos_payments.updateMany({
        where: {
          posSaleId: idPosSale,
          method: { in: ["mercadopago_link", "openpay_link"] },
        },
        data: {
          method: isOpenPay ? "openpay_link" : "mercadopago_link",
          reference: isOpenPay
            ? "OpenPay · pendiente de pago"
            : "Mercado Pago · pendiente de pago",
        },
      });
    }
  });

  if (sale.paymentLinkUrl) {
    // Auditoría: el link anterior venció y se reemplazó.
    await prisma.pos_sale_events.create({
      data: {
        posSaleId: sale.idPosSale,
        userId: Number(sale.cashierUserId),
        eventType: "payment_link_regenerated",
        payload: {
          previousLinkReferencia: sale.linkReferencia,
          previousIdLinkPago: sale.idLinkPago,
          previousLinkStatus: prevStatus || (linkExpired ? "expired" : null),
          previousProvider: currentProvider,
          newProvider: targetProvider,
          newLinkReferencia: data.referencia ? String(data.referencia) : null,
          priceMode: opts.priceMode ?? null,
        },
      },
    });
    // El link anterior deja de ser válido en la pasarela (best-effort).
    if (sale.linkReferencia) {
      await cancelPaymentLinkOnPasarela(sale.linkReferencia, true);
    }
  }

  return {
    paymentLinkUrl: String(data.link),
    linkReferencia: data.referencia ? String(data.referencia) : null,
    paymentLinkCode: posLinkCode(data.idLinkPago),
    idLinkPago: data.idLinkPago != null ? Number(data.idLinkPago) : null,
  };
}

/** Cancela el link en la pasarela (best-effort) para que ya no se pueda pagar. */
export async function cancelPaymentLinkOnPasarela(
  referencia: string,
  /** El link se reemplazó por uno nuevo (también cierra links rechazados, no solo pendientes). */
  replaced = false,
) {
  const baseURL = resolvePasarelaBaseUrl();
  const secret = process.env.POS_INTERNAL_SECRET?.trim();
  if (!baseURL || !secret || !referencia) return;
  try {
    await axios.post(
      `${baseURL}/internal/cancelPosLink`,
      { referencia, replaced },
      { headers: { "X-POS-Internal-Secret": secret }, timeout: 15000 },
    );
  } catch (error: any) {
    console.error(
      "[pos] No se pudo cancelar el link en la pasarela",
      referencia,
      error?.message,
    );
  }
}

/** Pide a la pasarela consultar al proveedor el estado real del link (sin webhooks). Best-effort. */
export async function syncPaymentLinkOnPasarela(
  referencia: string,
  force = false,
) {
  const baseURL = resolvePasarelaBaseUrl();
  const secret = process.env.POS_INTERNAL_SECRET?.trim();
  if (!baseURL || !secret || !referencia) return;
  try {
    await axios.post(
      `${baseURL}/internal/syncPosLink`,
      { referencia, force },
      { headers: { "X-POS-Internal-Secret": secret }, timeout: 20000 },
    );
  } catch (error: any) {
    console.warn("[pos] No se pudo sincronizar el link", referencia, error?.message);
  }
}
