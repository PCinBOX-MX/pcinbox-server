import { Prisma } from "@prisma/client";
import { prisma } from "../../db/prismaClient";
import {
  cancelPaymentLinkOnPasarela,
  syncPaymentLinkOnPasarela,
} from "./posPaymentLink.service";
import { restorePosStock } from "./posStock.service";
import { releaseSerialsOnCancel } from "./posSerial.service";
import { invalidatePosSearchCatalog } from "./pos.service";

/**
 * Cancela automáticamente las ventas POS por link de pago que llevan demasiado tiempo
 * "pendientes de pago" (por omisión 24 h desde que se crearon), para liberar el stock apartado.
 *
 * Nunca cancela si:
 *  - el link actual sigue vigente (p.ej. se regeneró hace minutos),
 *  - la pasarela/proveedor reporta un pago (se consulta antes) o la venta ya cambió de estado.
 * Si aun así llegara un pago tardío, la pasarela lo reembolsa automáticamente (venta cancelada).
 */

const HOURS = Number(process.env.POS_PENDING_AUTOCANCEL_HOURS ?? 24);
const INTERVAL_MS = 10 * 60 * 1000;
const BATCH = 25;
const AUTO_REASON = (h: number) =>
  `Cancelada automáticamente: el link de pago no se pagó en ${h} horas.`;

async function cancelOne(idPosSale: bigint): Promise<boolean> {
  const sale = await prisma.pos_sales.findFirst({
    where: { idPosSale },
    select: { linkReferencia: true, idLinkPago: true, status: true },
  });
  if (!sale || sale.status !== "pending_payment") return false;

  // Antes de cancelar se confirma con la pasarela/proveedor que no haya un pago en camino.
  if (sale.linkReferencia) {
    await syncPaymentLinkOnPasarela(String(sale.linkReferencia), true);
  }
  if (sale.idLinkPago != null) {
    const link = await prisma.link_pagos.findFirst({
      where: { idLinkPago: Number(sale.idLinkPago) },
      select: { status: true },
    });
    const st = String(link?.status || "");
    if (["paid", "refunded", "charged_back"].includes(st)) return false;
  }

  const cancelled = await prisma.$transaction(async (tx) => {
    const fresh = await tx.pos_sales.findFirst({
      where: { idPosSale },
      include: { items: true },
    });
    if (!fresh || fresh.status !== "pending_payment") return false;

    const claimed = await tx.pos_sales.updateMany({
      where: { idPosSale, status: "pending_payment" },
      data: {
        status: "cancelled",
        cancelReason: AUTO_REASON(HOURS),
        cancelledAt: new Date(),
      },
    });
    if (claimed.count === 0) return false; // otra instancia / un pago llegó primero

    // Solo se devuelve el stock que esta venta sí descontó.
    const taken = await tx.inventory_movements.findMany({
      where: {
        refType: "pos_sale",
        refId: fresh.folio,
        reason: "pos_sale",
        delta: { lt: 0 },
      },
      select: { productId: true, branchId: true, delta: true },
    });
    const stockLines = taken.map((m) => ({
      productId: Number(m.productId),
      quantity: Math.abs(Number(m.delta)),
      branchId: m.branchId != null ? Number(m.branchId) : null,
    }));
    if (stockLines.length > 0) {
      await restorePosStock(tx, stockLines, Number(fresh.cashierUserId), fresh.folio);
    }
    await releaseSerialsOnCancel(tx, fresh.idPosSale);
    await tx.pos_sale_events.create({
      data: {
        posSaleId: fresh.idPosSale,
        userId: fresh.cashierUserId,
        eventType: "cancelled",
        reason: AUTO_REASON(HOURS),
        payload: {
          previousStatus: "pending_payment",
          auto: true,
          afterHours: HOURS,
        } as Prisma.InputJsonValue,
      },
    });
    return true;
  });

  if (!cancelled) return false;
  invalidatePosSearchCatalog();
  // Se invalida el link en la pasarela para que ya no se pueda pagar.
  if (sale.linkReferencia) {
    await cancelPaymentLinkOnPasarela(String(sale.linkReferencia));
  }
  console.log(`[pos-autocancel] venta ${String(idPosSale)} cancelada (sin pago en ${HOURS} h)`);
  return true;
}

/** Una pasada: cancela hasta BATCH ventas vencidas. Devuelve cuántas canceló. */
export async function cancelStalePendingSales(): Promise<number> {
  if (!Number.isFinite(HOURS) || HOURS <= 0) return 0;
  const now = new Date();
  const cutoff = new Date(now.getTime() - HOURS * 60 * 60 * 1000);
  const candidates = await prisma.pos_sales.findMany({
    where: {
      status: "pending_payment",
      createdAt: { lt: cutoff },
      // Solo si el link actual ya venció (o nunca se generó): uno vigente no se toca.
      OR: [{ paymentLinkExpiresAt: null }, { paymentLinkExpiresAt: { lt: now } }],
    },
    orderBy: { idPosSale: "asc" },
    take: BATCH,
    select: { idPosSale: true },
  });
  let n = 0;
  for (const c of candidates) {
    try {
      if (await cancelOne(c.idPosSale)) n += 1;
    } catch (error: any) {
      console.error("[pos-autocancel] error con venta", String(c.idPosSale), error?.message);
    }
  }
  return n;
}

let timer: NodeJS.Timeout | null = null;

export function startStalePendingJob(): void {
  if (timer || !Number.isFinite(HOURS) || HOURS <= 0) return;
  const run = () => {
    void cancelStalePendingSales().catch((e) =>
      console.error("[pos-autocancel] falló la pasada", e?.message),
    );
  };
  setTimeout(run, 60_000).unref?.();
  timer = setInterval(run, INTERVAL_MS);
  timer.unref?.();
  console.log(`[pos-autocancel] activo: cancela ventas por link sin pagar a las ${HOURS} h`);
}

export function stopStalePendingJob(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
