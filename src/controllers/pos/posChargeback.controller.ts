import crypto from "crypto";
import { Request, Response } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../../db/prismaClient";

/**
 * Callback interno de la pasarela: el proveedor (Mercado Pago / OpenPay) reportó una disputa
 * o un contracargo sobre el pago de un link POS. Se deja constancia en el historial de la venta
 * (eventos `chargeback_dispute` / `chargeback`) y el historial de links lo muestra en rojo.
 * Idempotente por (tipo, paymentId). Autenticado con X-POS-Internal-Secret.
 */
export const registerPosChargeback = async (req: Request, res: Response) => {
  const secret = process.env.POS_INTERNAL_SECRET?.trim();
  const provided = String(req.headers["x-pos-internal-secret"] || "").trim();
  if (
    !secret ||
    provided.length !== secret.length ||
    !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(secret))
  ) {
    return res.status(403).json({ ok: false, message: "No autorizado" });
  }

  const idLinkPago = Number(req.body?.idLinkPago);
  const linkReferencia = String(req.body?.linkReferencia || "").trim();
  const paymentId = String(req.body?.paymentId || "").trim().slice(0, 64);
  const provider = req.body?.provider === "mercadopago" ? "mercadopago" : "openpay";
  const kind = req.body?.kind === "dispute" ? "dispute" : "chargeback";
  if (!Number.isFinite(idLinkPago) && !linkReferencia) {
    return res.status(400).json({ ok: false, message: "Falta idLinkPago o linkReferencia" });
  }

  try {
    let sale = await prisma.pos_sales.findFirst({
      where: Number.isFinite(idLinkPago) ? { idLinkPago } : { linkReferencia },
      select: { idPosSale: true, folio: true, status: true, total: true },
    });
    // El pago pudo hacerse en un link anterior de la misma venta.
    if (!sale && linkReferencia) {
      const ev = await prisma.pos_sale_events.findFirst({
        where: {
          eventType: { in: ["link_payment_confirmed", "payment_link_regenerated"] },
          OR: [
            { payload: { path: "$.linkReferencia", equals: linkReferencia } },
            { payload: { path: "$.previousLinkReferencia", equals: linkReferencia } },
          ],
        },
        select: { posSaleId: true },
      });
      if (ev) {
        sale = await prisma.pos_sales.findFirst({
          where: { idPosSale: ev.posSaleId },
          select: { idPosSale: true, folio: true, status: true, total: true },
        });
      }
    }
    if (!sale) {
      return res.status(404).json({ ok: false, message: "No hay venta POS con ese link" });
    }

    const eventType = kind === "dispute" ? "chargeback_dispute" : "chargeback";
    const dup = paymentId
      ? await prisma.pos_sale_events.findFirst({
          where: {
            posSaleId: sale.idPosSale,
            eventType,
            payload: { path: "$.paymentId", equals: paymentId },
          },
          select: { idPosSaleEvent: true },
        })
      : null;
    if (!dup) {
      await prisma.pos_sale_events.create({
        data: {
          posSaleId: sale.idPosSale,
          userId: null,
          eventType,
          reason:
            kind === "dispute"
              ? "El titular abrió una disputa sobre este pago."
              : "Contracargo: el banco devolvió este cobro al titular.",
          payload: { provider, paymentId, linkReferencia } as Prisma.InputJsonValue,
        },
      });
      // Queda en el log del servidor para que se atienda de inmediato.
      console.error(
        `[CONTRACARGO] ${kind === "dispute" ? "DISPUTA" : "CONTRACARGO"} venta ${sale.folio} (${provider}, pago ${paymentId}). Reúne evidencia y responde al proveedor.`,
      );
    }
    return res.status(200).json({ ok: true, data: { folio: sale.folio, duplicated: !!dup } });
  } catch (error: any) {
    return res.status(500).json({ ok: false, message: error?.message || "No se pudo registrar" });
  }
};
