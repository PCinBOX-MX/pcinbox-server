import { Response } from "express";
import CustomRequestI from "../../interfaces/customrequest.interface";
import { posOwnScopeUserId } from "../../utils/posScope.util";
import { Prisma } from "@prisma/client";
import { prisma } from "../../db/prismaClient";
import { syncPaymentLinkOnPasarela } from "../../services/pos/posPaymentLink.service";
import { posLinkCode } from "../../services/pos/posLinkCode";
import { runPosLinkConsistencyCheck } from "../../services/pos/posLinkConsistency.service";

const LINK_METHODS = ["mercadopago_link", "openpay_link"] as const;
const LINK_STATUSES = ["pending", "paid", "expired", "cancelled", "no_link"] as const;
type LinkStatus = (typeof LINK_STATUSES)[number];

const PAY_METHOD_LABEL: Record<string, string> = {
  tarjeta_de_credito: "Tarjeta de crédito",
  tarjeta_de_debito: "Tarjeta de débito",
  transferencia_bancaria: "Transferencia bancaria",
  oxxo: "Efectivo en establecimiento",
  mercadopago: "Saldo en cuenta de Mercado Pago",
};

/** Día calendario (CDMX, sin horario de verano) → instante. */
function mxDay(value: unknown, endOfDay: boolean): Date | null {
  const raw = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const d = new Date(`${raw}T${endOfDay ? "23:59:59" : "00:00:00"}-06:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

function statusClause(status: LinkStatus, now: Date): Prisma.pos_salesWhereInput {
  switch (status) {
    case "paid":
      return { status: "completed" };
    case "cancelled":
      return { status: "cancelled" };
    case "expired":
      return { status: "pending_payment", paymentLinkExpiresAt: { lte: now } };
    case "no_link":
      return { status: "pending_payment", paymentLinkUrl: null };
    case "pending":
    default:
      return {
        status: "pending_payment",
        paymentLinkUrl: { not: null },
        OR: [
          { paymentLinkExpiresAt: null },
          { paymentLinkExpiresAt: { gt: now } },
        ],
      };
  }
}

function deriveStatus(
  sale: { status: string; paymentLinkUrl: string | null; paymentLinkExpiresAt: Date | null },
  now: Date,
): LinkStatus {
  if (sale.status === "completed") return "paid";
  if (sale.status === "cancelled") return "cancelled";
  if (!sale.paymentLinkUrl) return "no_link";
  if (sale.paymentLinkExpiresAt && sale.paymentLinkExpiresAt <= now) return "expired";
  return "pending";
}

const linkInclude = {
  payments: { select: { method: true, amount: true } },
  cashier: { select: { name: true, lastname: true } },
} satisfies Prisma.pos_salesInclude;

type SaleRow = Prisma.pos_salesGetPayload<{ include: typeof linkInclude }>;

function serializeLinkRow(
  sale: SaleRow,
  link: {
    status: string | null;
    pay_method: string | null;
    payMethodDetail: string | null;
    payment_plan?: number | null;
    failureReason: string | null;
    updatedAt: Date | null;
  } | null,
  now: Date,
  chargeback: "chargeback" | "dispute" | null = null,
) {
  // Pago que llegó con la venta ya cancelada: reembolsado o pendiente de reembolso manual.
  const lateAlert =
    sale.status === "cancelled" && link
      ? link.status === "paid"
        ? "unrefunded"
        : link.status === "refunded"
          ? "refunded"
          : null
      : null;
  const provider = sale.payments.some((p) => p.method === "openpay_link")
    ? "openpay"
    : "mercadopago";
  const linkStatus = deriveStatus(sale, now);
  // Se puede generar otro link (incluso con el otro proveedor) si el actual venció o fue rechazado.
  const lastAttemptFailed = link?.status === "failed" || link?.status === "rejected";
  const canReplace =
    sale.status === "pending_payment" &&
    !!sale.paymentLinkUrl &&
    (linkStatus === "expired" || lastAttemptFailed);
  return {
    idPosSale: Number(sale.idPosSale),
    folio: sale.folio,
    customerName: sale.customerName,
    customerEmail: sale.customerEmail,
    customerPhone: sale.customerPhone,
    total: Number(sale.total),
    provider,
    linkStatus,
    canReplace,
    lateAlert,
    saleStatus: sale.status,
    paymentLinkUrl: sale.paymentLinkUrl,
    linkReferencia: sale.linkReferencia,
    paymentLinkCode: linkStatus === "pending" ? posLinkCode(sale.idLinkPago) : null,
    /** Pagos (meses) del cobro con tarjeta: 1 = una sola exhibición; mayor a 1 = a meses. */
    installments: link?.payment_plan != null ? Number(link.payment_plan) : null,
    /** Contracargo confirmado o disputa abierta por el titular sobre el pago. */
    chargeback:
      link?.status === "charged_back" ? "chargeback" : chargeback,
    createdAt: sale.createdAt.toISOString(),
    expiresAt: sale.paymentLinkExpiresAt
      ? sale.paymentLinkExpiresAt.toISOString()
      : null,
    paidAt:
      linkStatus === "paid" && link?.updatedAt
        ? link.updatedAt.toISOString()
        : null,
    payMethodLabel: link?.pay_method
      ? PAY_METHOD_LABEL[String(link.pay_method)] || null
      : null,
    /** Detalle: tarjeta/marca/últimos 4, saldo, transferencia o efectivo. */
    payMethodDetail: link?.payMethodDetail || null,
    /** Motivo (ya traducido) del último intento rechazado. */
    failureReason: linkStatus === "paid" ? null : link?.failureReason || null,
    cashierName:
      [sale.cashier?.name, sale.cashier?.lastname].filter(Boolean).join(" ") ||
      null,
  };
}

/** Historial de links de pago generados desde el POS (paginado en servidor). */
/** Revisión de consistencia ventas POS ↔ links de la pasarela (solo lectura). */
export const checkPosLinkConsistency = async (req: CustomRequestI, res: Response) => {
  if (posOwnScopeUserId(req) != null) {
    return res.status(403).json({
      ok: false,
      message: "No tienes permisos para esta revisión.",
    });
  }
  try {
    const report = await runPosLinkConsistencyCheck(Number(req.query.days) || 30);
    return res.status(200).json({ ok: true, data: report });
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "No se pudo revisar la consistencia",
    });
  }
};

export const listPosPaymentLinks = async (req: CustomRequestI, res: Response) => {
  try {
    const now = new Date();
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const provider = String(req.query.provider || "");
    const status = String(req.query.status || "") as LinkStatus;
    const q = String(req.query.q || "").trim().replace(/^#/, "").slice(0, 80);
    const from = mxDay(req.query.from, false);
    const to = mxDay(req.query.to, true);
    const minAmount = Number(req.query.minAmount);
    const maxAmount = Number(req.query.maxAmount);

    const methods =
      provider === "mercadopago"
        ? ["mercadopago_link"]
        : provider === "openpay"
          ? ["openpay_link"]
          : [...LINK_METHODS];

    // Filtros comunes (sin estatus) para que los contadores respeten búsqueda/fechas/proveedor.
    const common: Prisma.pos_salesWhereInput[] = [
      { payments: { some: { method: { in: methods as any } } } },
    ];
    const scope = posOwnScopeUserId(req);
    if (scope != null) common.push({ cashierUserId: scope });
    if (q) {
      common.push({
        OR: [
          { folio: { contains: q } },
          { customerName: { contains: q } },
          { customerEmail: { contains: q } },
          { customerPhone: { contains: q } },
          { linkReferencia: { contains: q } },
        ],
      });
    }
    if (from || to) {
      common.push({
        createdAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) },
      });
    }
    if (Number.isFinite(minAmount) && minAmount > 0) {
      common.push({ total: { gte: minAmount } });
    }
    if (Number.isFinite(maxAmount) && maxAmount > 0) {
      common.push({ total: { lte: maxAmount } });
    }

    const where: Prisma.pos_salesWhereInput = {
      AND: [
        ...common,
        ...((LINK_STATUSES as readonly string[]).includes(status)
          ? [statusClause(status, now)]
          : []),
      ],
    };

    const [total, rows, ...counts] = await Promise.all([
      prisma.pos_sales.count({ where }),
      prisma.pos_sales.findMany({
        where,
        include: linkInclude,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
      ...LINK_STATUSES.map((s) =>
        prisma.pos_sales.count({
          where: { AND: [...common, statusClause(s, now)] },
        }),
      ),
      prisma.pos_sales.aggregate({
        where: { AND: [...common, statusClause("paid", now)] },
        _sum: { total: true },
      }),
    ]);

    const paidAgg = counts[LINK_STATUSES.length] as { _sum: { total: unknown } };
    const summary: Record<string, number> = {};
    LINK_STATUSES.forEach((s, i) => {
      summary[s] = Number(counts[i]);
    });

    const linkIds = rows
      .map((r) => r.idLinkPago)
      .filter((id): id is number => id != null);
    const links = linkIds.length
      ? await prisma.link_pagos.findMany({
          where: { idLinkPago: { in: linkIds } },
          select: {
            idLinkPago: true,
            status: true,
            pay_method: true,
            payMethodDetail: true,
            payment_plan: true,
            failureReason: true,
            updatedAt: true,
          },
        })
      : [];
    const linkById = new Map(links.map((l) => [l.idLinkPago, l]));
    const cbEvents = rows.length
      ? await prisma.pos_sale_events.findMany({
          where: {
            posSaleId: { in: rows.map((r) => r.idPosSale) },
            eventType: { in: ["chargeback", "chargeback_dispute"] },
          },
          select: { posSaleId: true, eventType: true },
        })
      : [];
    const cbBySale = new Map<string, "chargeback" | "dispute">();
    for (const e of cbEvents) {
      const key = String(e.posSaleId);
      if (e.eventType === "chargeback" || !cbBySale.has(key)) {
        cbBySale.set(key, e.eventType === "chargeback" ? "chargeback" : "dispute");
      }
    }

    // Pagos recibidos de ventas canceladas que siguen sin reembolsarse (respeta los filtros comunes).
    const cancelledIds = (
      await prisma.pos_sales.findMany({
        where: { AND: [...common, { status: "cancelled", idLinkPago: { not: null } }] },
        select: { idLinkPago: true },
        take: 1000,
      })
    ).map((r) => r.idLinkPago as number);
    const unrefunded = cancelledIds.length
      ? await prisma.link_pagos.count({
          where: { idLinkPago: { in: cancelledIds }, status: "paid" },
        })
      : 0;

    return res.json({
      ok: true,
      data: rows.map((r) =>
        serializeLinkRow(
          r,
          r.idLinkPago != null ? linkById.get(r.idLinkPago) || null : null,
          now,
          cbBySale.get(String(r.idPosSale)) ?? null,
        ),
      ),
      summary: {
        ...summary,
        paidAmount: Number(paidAgg?._sum?.total || 0),
        unrefunded,
      },
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "No se pudo cargar el historial de links",
    });
  }
};

/**
 * Consulta al proveedor el estado real del link y devuelve la fila actualizada.
 * Si ya se pagó, la pasarela confirma la venta POS en este mismo flujo.
 */
export const refreshPosPaymentLink = async (req: CustomRequestI, res: Response) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return res.status(400).json({ ok: false, message: "ID inválido" });
    }
    const before = await prisma.pos_sales.findFirst({
      where: {
        idPosSale: id,
        ...(posOwnScopeUserId(req) != null
          ? { cashierUserId: posOwnScopeUserId(req)! }
          : {}),
      },
      select: { linkReferencia: true, status: true },
    });
    if (!before) {
      return res.status(404).json({ ok: false, message: "Venta no encontrada" });
    }
    if (before.linkReferencia &&
      (before.status === "pending_payment" || before.status === "cancelled")) {
      await syncPaymentLinkOnPasarela(before.linkReferencia, true);
    }
    const sale = await prisma.pos_sales.findFirst({
      where: { idPosSale: id },
      include: linkInclude,
    });
    const link = sale?.idLinkPago
      ? await prisma.link_pagos.findFirst({
          where: { idLinkPago: sale.idLinkPago },
          select: {
            status: true,
            pay_method: true,
            payMethodDetail: true,
            failureReason: true,
            updatedAt: true,
          },
        })
      : null;
    return res.json({
      ok: true,
      data: serializeLinkRow(sale!, link, new Date()),
    });
  } catch (error: any) {
    return res.status(400).json({
      ok: false,
      message: error?.message || "No se pudo actualizar el link",
    });
  }
};

/**
 * Sincroniza con el proveedor los links pendientes (los indicados en `ids` o, sin ids,
 * los pendientes de las últimas 48 h). Máx. 50 por llamada, 5 consultas en paralelo.
 */
export const syncPosPaymentLinks = async (req: CustomRequestI, res: Response) => {
  try {
    const rawIds: unknown[] = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = rawIds
      .map((v) => Number(v))
      .filter((n) => Number.isSafeInteger(n) && n > 0)
      .slice(0, 50);
    const force = req.body?.force === true;

    const rows = await prisma.pos_sales.findMany({
      where: {
        status: "pending_payment",
        linkReferencia: { not: null },
        ...(posOwnScopeUserId(req) != null
          ? { cashierUserId: posOwnScopeUserId(req)! }
          : {}),
        ...(ids.length
          ? { idPosSale: { in: ids } }
          : { createdAt: { gte: new Date(Date.now() - 48 * 3600 * 1000) } }),
      },
      select: { linkReferencia: true },
      orderBy: { createdAt: "desc" },
      take: 50,
    });

    const refs = rows.map((r) => String(r.linkReferencia));
    let cursor = 0;
    const worker = async () => {
      while (cursor < refs.length) {
        const ref = refs[cursor++];
        if (ref) await syncPaymentLinkOnPasarela(ref, force);
      }
    };
    await Promise.all(Array.from({ length: Math.min(5, refs.length) }, worker));

    return res.json({ ok: true, synced: refs.length });
  } catch (error: any) {
    return res.status(500).json({
      ok: false,
      message: error?.message || "No se pudo sincronizar",
    });
  }
};
