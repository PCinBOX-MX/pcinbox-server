import { prisma } from "../../db/prismaClient";

/**
 * Revisión estricta de consistencia entre ventas POS por link de pago y el estado real
 * de cada link en la pasarela (tabla link_pagos). Solo LEE; nunca modifica datos.
 *
 * Detecta, entre otros, una venta marcada pagada por un link ajeno, de otro proveedor,
 * inexistente o no pagado (el caso de la venta 20), cobros sin venta y ventas sin reflejar su pago.
 */

export type ConsistencySeverity = "critical" | "warning";

export type ConsistencyIssue = {
  severity: ConsistencySeverity;
  code: string;
  idPosSale: number | null;
  folio: string | null;
  linkReferencia: string | null;
  detail: string;
};

export type ConsistencyReport = {
  ok: boolean;
  days: number;
  checkedSales: number;
  checkedLinks: number;
  critical: number;
  warnings: number;
  issues: ConsistencyIssue[];
  generatedAt: string;
};

const LINK_METHODS = ["mercadopago_link", "openpay_link"] as const;
/** Margen para no marcar como error un pago que el webhook todavía está reflejando. */
const GRACE_MS = 10 * 60 * 1000;

const providerOfRef = (ref: string): "mercadopago" | "openpay" =>
  /^MPL-/.test(ref) ? "mercadopago" : "openpay";

const chunk = <T,>(arr: T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

const payloadOf = (p: unknown): Record<string, any> =>
  p && typeof p === "object" ? (p as Record<string, any>) : {};

export async function runPosLinkConsistencyCheck(
  daysInput = 30,
): Promise<ConsistencyReport> {
  const days = Math.min(365, Math.max(1, Math.floor(Number(daysInput) || 30)));
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const now = Date.now();
  const issues: ConsistencyIssue[] = [];
  const add = (
    severity: ConsistencySeverity,
    code: string,
    sale: { idPosSale: bigint | number; folio: string } | null,
    linkReferencia: string | null,
    detail: string,
  ) =>
    issues.push({
      severity,
      code,
      idPosSale: sale ? Number(sale.idPosSale) : null,
      folio: sale ? sale.folio : null,
      linkReferencia,
      detail,
    });

  // Ventas por link tocadas en la ventana.
  const sales = await prisma.pos_sales.findMany({
    where: {
      updatedAt: { gte: since },
      OR: [
        { payments: { some: { method: { in: LINK_METHODS as any } } } },
        { linkReferencia: { not: null } },
      ],
    },
    select: {
      idPosSale: true,
      folio: true,
      status: true,
      total: true,
      linkReferencia: true,
      idLinkPago: true,
      updatedAt: true,
      payments: { select: { method: true } },
    },
  });

  // Eventos de confirmación y de regeneración (para conocer todos los links legítimos de cada venta).
  const eventsBySale = new Map<string, { confirmed: any[]; previous: string[] }>();
  for (const part of chunk(sales.map((s) => s.idPosSale), 500)) {
    const events = await prisma.pos_sale_events.findMany({
      where: {
        posSaleId: { in: part },
        eventType: { in: ["link_payment_confirmed", "payment_link_regenerated"] },
      },
      select: { posSaleId: true, eventType: true, payload: true },
    });
    for (const e of events) {
      const k = String(e.posSaleId);
      const slot = eventsBySale.get(k) || { confirmed: [], previous: [] };
      const p = payloadOf(e.payload);
      if (e.eventType === "link_payment_confirmed") slot.confirmed.push(p);
      else if (p.previousLinkReferencia) slot.previous.push(String(p.previousLinkReferencia));
      eventsBySale.set(k, slot);
    }
  }

  // Estado real de todos los links implicados.
  const refs = new Set<string>();
  for (const s of sales) {
    if (s.linkReferencia) refs.add(s.linkReferencia);
    const ev = eventsBySale.get(String(s.idPosSale));
    ev?.previous.forEach((r) => refs.add(r));
    ev?.confirmed.forEach((p) => p.linkReferencia && refs.add(String(p.linkReferencia)));
  }
  const linkByRef = new Map<string, any>();
  for (const part of chunk([...refs], 500)) {
    const rows = await prisma.link_pagos.findMany({
      where: { referencia: { in: part } },
    });
    rows.forEach((r) => r.referencia && linkByRef.set(r.referencia, r));
  }

  const completedByConfirmedRef = new Map<string, number[]>();

  for (const s of sales) {
    const ev = eventsBySale.get(String(s.idPosSale)) || { confirmed: [], previous: [] };
    const legit = new Set<string>([
      ...(s.linkReferencia ? [s.linkReferencia] : []),
      ...ev.previous,
    ]);
    const methods = new Set(s.payments.map((p) => String(p.method)));
    const isLinkSale = LINK_METHODS.some((m) => methods.has(m)) || legit.size > 0;
    if (!isLinkSale) continue;

    if (s.status === "completed") {
      const confirmed = ev.confirmed.map((p) => String(p.linkReferencia || "")).filter(Boolean);
      if (!confirmed.length) {
        // Venta cobrada por link sin evidencia de qué link la pagó.
        if (LINK_METHODS.some((m) => methods.has(m))) {
          add("warning", "SIN_CONFIRMACION", s, s.linkReferencia,
            "Venta pagada por link sin registro de qué link la confirmó.");
        }
        continue;
      }
      if (confirmed.length > 1) {
        add("critical", "CONFIRMADA_VARIAS_VECES", s, confirmed.join(", "),
          "La venta tiene más de una confirmación de pago por link.");
      }
      for (const ref of confirmed) {
        (completedByConfirmedRef.get(ref) || completedByConfirmedRef.set(ref, []).get(ref)!)
          .push(Number(s.idPosSale));
        if (!legit.has(ref)) {
          add("critical", "LINK_AJENO", s, ref,
            `Se confirmó con un link que no pertenece a esta venta (links propios: ${[...legit].join(", ") || "ninguno"}).`);
          continue;
        }
        const link = linkByRef.get(ref);
        if (!link) {
          add("critical", "LINK_NO_EXISTE", s, ref, "El link que confirmó el pago no existe en la pasarela.");
          continue;
        }
        const refProv = providerOfRef(ref);
        const claimed = ev.confirmed.find((p) => String(p.linkReferencia) === ref)?.provider;
        if (claimed && String(claimed) !== refProv) {
          add("critical", "PROVEEDOR_NO_COINCIDE", s, ref,
            `El pago se confirmó como ${claimed} pero el link es de ${refProv}.`);
        }
        // El método registrado debe ser el del link que realmente cobró.
        const wantMethod = refProv === "openpay" ? "openpay_link" : "mercadopago_link";
        if (!methods.has(wantMethod)) {
          add("critical", "METODO_NO_COINCIDE", s, ref,
            `El link que cobró es de ${refProv} pero el pago de la venta quedó como ${[...methods].join(", ") || "sin método"}.`);
        }
        if (link.status !== "paid") {
          const reverted = ["refunded", "charged_back"].includes(String(link.status));
          add(reverted ? "warning" : "critical",
            reverted ? "LINK_REVERTIDO" : "LINK_NO_PAGADO", s, ref,
            reverted
              ? `La venta está pagada pero el link figura ${link.status}.`
              : `La venta está pagada pero el link figura "${link.status}" en la pasarela.`);
        } else if (!link.transactionMP && !link.transactionOP) {
          add("warning", "SIN_TRANSACCION", s, ref, "Link pagado sin id de transacción del proveedor.");
        }
        const monto = Number(link.monto);
        if (Number.isFinite(monto) && Math.abs(monto - Number(s.total)) > 0.01) {
          add("critical", "MONTO_DISTINTO", s, ref,
            `El link cobró ${monto.toFixed(2)} y la venta es de ${Number(s.total).toFixed(2)}.`);
        }
      }
    } else if (s.status === "pending_payment" || s.status === "cancelled") {
      // Un link propio ya pagado que la venta no refleja.
      for (const ref of legit) {
        const link = linkByRef.get(ref);
        if (!link || link.status !== "paid") continue;
        const paidAt = link.updatedAt ? new Date(link.updatedAt).getTime() : 0;
        if (now - paidAt < GRACE_MS) continue;
        add("critical",
          s.status === "cancelled" ? "CANCELADA_CON_COBRO" : "PAGADO_SIN_REFLEJAR", s, ref,
          s.status === "cancelled"
            ? "La venta está cancelada pero el link fue cobrado: falta el reembolso."
            : "El link ya figura pagado pero la venta sigue pendiente de pago.");
      }
    }
  }

  // Un mismo link no puede haber pagado dos ventas.
  for (const [ref, ids] of completedByConfirmedRef) {
    const uniq = [...new Set(ids)];
    if (uniq.length > 1) {
      add("critical", "LINK_EN_VARIAS_VENTAS", null, ref,
        `El mismo link confirmó ${uniq.length} ventas (ids ${uniq.join(", ")}).`);
    }
  }

  // Cobros sin venta: link POS pagado que ninguna venta reconoce.
  const paidLinks = await prisma.link_pagos.findMany({
    where: {
      status: "paid",
      description: { startsWith: "Pago POS" },
      updatedAt: { gte: since },
    },
    select: { referencia: true, updatedAt: true, monto: true },
  });
  const unknown = paidLinks.filter(
    (l) =>
      l.referencia &&
      !refs.has(l.referencia) &&
      now - (l.updatedAt ? new Date(l.updatedAt).getTime() : 0) >= GRACE_MS,
  );
  for (const part of chunk(unknown.map((l) => l.referencia as string), 100)) {
    const bySale = await prisma.pos_sales.findMany({
      where: { linkReferencia: { in: part } },
      select: { linkReferencia: true },
    });
    const known = new Set(bySale.map((x) => x.linkReferencia));
    for (const ref of part) {
      if (known.has(ref)) continue;
      const viaEvent = await prisma.pos_sale_events.findFirst({
        where: {
          eventType: "payment_link_regenerated",
          payload: { path: "$.previousLinkReferencia", equals: ref },
        },
        select: { posSaleId: true },
      });
      if (!viaEvent) {
        add("critical", "COBRO_SIN_VENTA", null, ref,
          "Link POS pagado que ninguna venta reconoce: dinero cobrado sin venta.");
      }
    }
  }

  const critical = issues.filter((i) => i.severity === "critical").length;
  return {
    ok: critical === 0,
    days,
    checkedSales: sales.length,
    checkedLinks: linkByRef.size + paidLinks.length,
    critical,
    warnings: issues.length - critical,
    issues,
    generatedAt: new Date().toISOString(),
  };
}

// ---- Revisión periódica (solo registra; no modifica nada) ----
const INTERVAL_MS = 15 * 60 * 1000;
const reported = new Set<string>();
let timer: NodeJS.Timeout | null = null;

async function runAndLog() {
  const report = await runPosLinkConsistencyCheck(7);
  for (const i of report.issues) {
    if (i.severity !== "critical") continue;
    const key = `${i.code}|${i.idPosSale}|${i.linkReferencia}`;
    if (reported.has(key)) continue;
    reported.add(key);
    console.error(
      `[pos-consistencia] CRÍTICO ${i.code} venta=${i.folio ?? "-"} link=${i.linkReferencia ?? "-"}: ${i.detail}`,
    );
  }
}

export function startLinkConsistencyJob(): void {
  if (timer) return;
  const run = () =>
    void runAndLog().catch((e) =>
      console.error("[pos-consistencia] falló la revisión", e?.message),
    );
  setTimeout(run, 90_000).unref?.();
  timer = setInterval(run, INTERVAL_MS);
  timer.unref?.();
  console.log("[pos-consistencia] activa: revisa cada 15 min que ventas y links coincidan");
}

export function stopLinkConsistencyJob(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
