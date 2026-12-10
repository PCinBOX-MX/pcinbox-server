import { Prisma } from "@prisma/client";
import { prisma } from "../../db/prismaClient";
import {
  computeLineTotal,
  invalidatePosSearchCatalog,
  roundMoney,
} from "./pos.service";
import {
  POS_MANUAL_PRODUCT_SKU,
  POS_MANUAL_SERVICE_SKU,
} from "./posManualProduct.service";
import { POS_STOCK_PROVIDER_ID } from "./posStock.service";

export type RevalIssue = "price_changed" | "unavailable" | "no_stock";

export type RevalLine = {
  idPosSaleItem: number;
  name: string;
  quantity: number;
  /** null = la línea sigue vigente tal cual. */
  issue: RevalIssue | null;
  sku?: string | null;
  image?: string | null;
  /** Descripción del catálogo en texto plano (recortada). */
  description?: string | null;
  /** Precio unitario y total de la línea en la venta. */
  unitPrice?: number;
  lineTotal?: number;
  /** Precio cotizado (el de la venta) y precio vigente hoy en el catálogo. */
  oldPrice?: number;
  newPrice?: number;
  /** Existencia actual en la bodega elegida (solo no_stock). */
  available?: number;
  oldLineTotal?: number;
  newLineTotal?: number;
  /** no_stock con existencia ≥ 1: se puede dejar la cantidad en lo disponible. */
  canAdjust?: boolean;
  /** Total de la línea si se ajusta la cantidad a lo disponible. */
  adjustedLineTotal?: number;
  /** Tiene números de serie asignados: no se ajusta sola, hay que cancelar la venta. */
  locked?: boolean;
};

export type RevalReport = {
  /** Hay algo que impide re-generar el link sin decidir (producto inactivo o sin existencia). */
  blocked: boolean;
  /** Tras quitar/ajustar las líneas con problema todavía queda al menos una línea vigente. */
  viable: boolean;
  /** Algún precio cambió desde la cotización: el admin debe decidir. */
  priceChanged: boolean;
  lines: RevalLine[];
  oldTotal: number;
  /** Total si se actualizaran los precios al catálogo vigente. */
  newTotal: number;
};

export class LinkRevalidationError extends Error {
  constructor(
    public code: "LINK_BLOCKED" | "LINK_PRICE_CHANGED",
    message: string,
    public report: RevalReport,
  ) {
    super(message);
  }
}

export type LineAdjustment = {
  idPosSaleItem: number;
  action: "adjust" | "remove";
};

const EPS = 0.009;

function pickImage(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === "string") {
    const t = value.trim();
    if (!t) return null;
    if (t.startsWith("[") || t.startsWith("{")) {
      try {
        return pickImage(JSON.parse(t));
      } catch {
        return t;
      }
    }
    return t;
  }
  if (Array.isArray(value)) {
    for (const v of value) {
      const r = pickImage(v);
      if (r) return r;
    }
    return null;
  }
  if (typeof value === "object") {
    for (const v of Object.values(value as Record<string, unknown>)) {
      const r = pickImage(v);
      if (r) return r;
    }
  }
  return null;
}

/** Texto plano (sin HTML) y recortado para mostrar en el diálogo. */
function plainDescription(value: unknown, max = 240): string | null {
  const text = String(value ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

/**
 * Revisa si lo cotizado en una venta pendiente sigue siendo válido antes de generar un
 * link nuevo (el anterior venció):
 *  - Catálogo propio: el stock ya quedó reservado al crear la venta, no se vuelve a pedir.
 *  - Proveedores: no se reserva stock, así que se valida que siga habiendo existencia.
 *  - Producto desactivado/eliminado → hay que quitarlo de la venta.
 *  - Sin existencia suficiente → ajustar la cantidad a lo disponible, o quitarlo.
 *  - Precio de catálogo distinto al de la cotización (y sin precio pactado a mano) → decide el admin.
 * Las líneas manuales (servicios, captura libre) y los precios pactados no se tocan.
 * Devuelve TODAS las líneas de la venta (con imagen y descripción) para mostrarlas.
 */
export async function revalidateSaleForNewLink(
  idPosSale: number,
): Promise<RevalReport> {
  const sale = await prisma.pos_sales.findFirst({
    where: { idPosSale },
    include: { items: { orderBy: { idPosSaleItem: "asc" } } },
  });
  if (!sale) throw new Error("Venta no encontrada");

  const isManual = (sku: string | null) =>
    sku === POS_MANUAL_PRODUCT_SKU || sku === POS_MANUAL_SERVICE_SKU;
  const catalogItems = sale.items.filter((it) => !isManual(it.productSku));
  const ids = [...new Set(catalogItems.map((it) => Number(it.productId)))];
  const products = ids.length
    ? await prisma.products.findMany({
        where: { idProduct: { in: ids } },
        select: {
          idProduct: true,
          price: true,
          stock: true,
          active: true,
          providerId: true,
          description: true,
          image_url: true,
        },
      })
    : [];
  const byId = new Map(products.map((p) => [Number(p.idProduct), p]));
  const stockRows = ids.length
    ? await prisma.product_stock.findMany({
        where: { productId: { in: ids } },
        select: { productId: true, branchId: true, stock: true },
      })
    : [];
  const serialRows = catalogItems.length
    ? await prisma.product_serials.findMany({
        where: {
          posSaleItemId: { in: catalogItems.map((it) => it.idPosSaleItem) },
        },
        select: { posSaleItemId: true },
      })
    : [];
  const serialized = new Set(serialRows.map((r) => Number(r.posSaleItemId)));

  const lines: RevalLine[] = [];
  let newTotalDelta = 0;

  for (const it of sale.items) {
    const qty = Number(it.quantity);
    const base: RevalLine = {
      idPosSaleItem: Number(it.idPosSaleItem),
      name: it.productName,
      quantity: qty,
      issue: null,
      sku: it.productSku || null,
      unitPrice: Number(it.unitPrice),
      lineTotal: Number(it.lineTotal),
    };

    if (isManual(it.productSku)) {
      lines.push(base);
      continue;
    }

    const product = byId.get(Number(it.productId));
    const locked = serialized.has(Number(it.idPosSaleItem));
    const extra = {
      image: pickImage(product?.image_url),
      description: plainDescription(product?.description),
      ...(locked ? { locked: true } : {}),
    };

    if (!product || product.active !== 1) {
      lines.push({ ...base, ...extra, issue: "unavailable" });
      continue;
    }

    // Catálogo propio: stock ya reservado. Proveedores: validar existencia actual.
    if (Number(product.providerId) !== POS_STOCK_PROVIDER_ID) {
      const available =
        it.branchId != null
          ? Number(
              stockRows.find(
                (r) =>
                  Number(r.productId) === Number(it.productId) &&
                  Number(r.branchId) === Number(it.branchId),
              )?.stock ?? 0,
            )
          : Number(product.stock);
      if (available < qty) {
        const left = Math.max(0, available);
        const canAdjust = left >= 1 && !locked;
        lines.push({
          ...base,
          ...extra,
          issue: "no_stock",
          available: left,
          canAdjust,
          ...(canAdjust
            ? {
                adjustedLineTotal: computeLineTotal(
                  Number(it.unitPrice),
                  left,
                  Number(it.discountPct),
                ),
              }
            : {}),
        });
        continue;
      }
    }

    // Precio: solo si la línea usaba el precio de catálogo (sin precio pactado).
    const snapshot = it.catalogPriceUnit != null ? Number(it.catalogPriceUnit) : null;
    const unit = Number(it.unitPrice);
    const current = Number(product.price);
    if (
      snapshot != null &&
      Math.abs(unit - snapshot) <= EPS &&
      Math.abs(current - snapshot) > EPS
    ) {
      const discountPct = Number(it.discountPct);
      const oldLineTotal = Number(it.lineTotal);
      const newLineTotal = computeLineTotal(current, qty, discountPct);
      newTotalDelta = roundMoney(newTotalDelta + (newLineTotal - oldLineTotal));
      lines.push({
        ...base,
        ...extra,
        issue: "price_changed",
        oldPrice: unit,
        newPrice: current,
        oldLineTotal,
        newLineTotal,
      });
      continue;
    }

    lines.push({ ...base, ...extra });
  }

  const blockers = lines.filter(
    (l) => l.issue === "unavailable" || l.issue === "no_stock",
  );
  const oldTotal = Number(sale.total);
  return {
    blocked: blockers.length > 0,
    // Con líneas "locked" (series asignadas) nada se resuelve solo.
    viable:
      !lines.some((l) => l.locked && (l.issue === "unavailable" || l.issue === "no_stock")) &&
      lines.some(
        (l) =>
          l.issue === null ||
          l.issue === "price_changed" ||
          (l.issue === "no_stock" && l.canAdjust),
      ),
    priceChanged: lines.some((l) => l.issue === "price_changed"),
    lines,
    oldTotal,
    newTotal: roundMoney(oldTotal + newTotalDelta),
  };
}

/** Recalcula subtotal, descuento, total y el pago único por link (conserva envío/otros cargos). */
async function recalcSaleTotals(
  tx: Prisma.TransactionClient,
  idPosSale: bigint | number,
): Promise<{ oldTotal: number; total: number }> {
  const sale = await tx.pos_sales.findFirst({
    where: { idPosSale },
    include: { payments: true },
  });
  if (!sale) throw new Error("Venta no encontrada");
  const oldTotal = Number(sale.total);
  const extras = roundMoney(
    oldTotal - (Number(sale.subtotal) - Number(sale.discountTotal)),
  );
  const fresh = await tx.pos_sale_items.findMany({ where: { posSaleId: sale.idPosSale } });
  let subtotal = 0;
  let discountTotal = 0;
  for (const it of fresh) {
    const base = roundMoney(Number(it.unitPrice) * Number(it.quantity));
    subtotal = roundMoney(subtotal + base);
    discountTotal = roundMoney(discountTotal + (base - Number(it.lineTotal)));
  }
  const total = roundMoney(subtotal - discountTotal + extras);
  await tx.pos_sales.update({
    where: { idPosSale: sale.idPosSale },
    data: {
      subtotal: new Prisma.Decimal(subtotal),
      discountTotal: new Prisma.Decimal(discountTotal),
      total: new Prisma.Decimal(total),
    },
  });
  // La venta por link tiene un único pago por el total.
  if (sale.payments.length === 1) {
    await tx.pos_payments.update({
      where: { idPosPayment: sale.payments[0]!.idPosPayment },
      data: { amount: new Prisma.Decimal(total) },
    });
  }
  return { oldTotal, total };
}

/**
 * Devuelve al inventario el stock que una línea de catálogo propio tenía apartado y corrige los
 * movimientos originales de la venta (así, si luego se cancela, no se repone dos veces).
 */
async function releaseOwnLineStock(
  tx: Prisma.TransactionClient,
  item: { productId: bigint; branchId: bigint | null },
  quantity: number,
  folio: string,
) {
  if (quantity <= 0) return;
  const productId = Number(item.productId);
  const branchId = item.branchId != null ? Number(item.branchId) : null;

  await tx.products.updateMany({
    where: { idProduct: productId },
    data: { stock: { increment: quantity } },
  });
  if (branchId != null) {
    const row = await tx.product_stock.findFirst({
      where: { productId, branchId },
      select: { idProductStock: true, stock: true },
    });
    if (row) {
      await tx.product_stock.update({
        where: { idProductStock: row.idProductStock },
        data: { stock: Number(row.stock ?? 0) + quantity },
      });
    } else {
      await tx.product_stock.create({ data: { productId, branchId, stock: quantity } });
    }
  }

  let remaining = quantity;
  const moves = await tx.inventory_movements.findMany({
    where: {
      refType: "pos_sale",
      refId: folio,
      reason: "pos_sale",
      productId,
      branchId,
      delta: { lt: 0 },
    },
    orderBy: { idInventoryMovement: "asc" },
  });
  for (const m of moves) {
    if (remaining <= 0) break;
    const mag = Math.abs(Number(m.delta));
    const take = Math.min(mag, remaining);
    await tx.inventory_movements.update({
      where: { idInventoryMovement: m.idInventoryMovement },
      data: {
        delta: -(mag - take),
        note: `${m.note ? `${m.note} · ` : ""}Ajustado al regenerar link`.slice(0, 255),
      },
    });
    remaining -= take;
  }
}

/**
 * Aplica las decisiones del admin sobre líneas con problema antes de regenerar el link:
 *  - "adjust": deja la cantidad en lo disponible (solo líneas sin existencia suficiente).
 *  - "remove": quita la línea de la venta (devuelve el stock apartado si era catálogo propio).
 * Todo se revalida en el servidor; lo que no corresponda se rechaza.
 */
export async function applyLinkLineAdjustments(
  idPosSale: number,
  adjustments: LineAdjustment[],
  userId: number,
): Promise<void> {
  const report = await revalidateSaleForNewLink(idPosSale);
  const decisions = new Map(adjustments.map((a) => [a.idPosSaleItem, a.action]));
  const changes: Array<Record<string, unknown>> = [];

  await prisma.$transaction(async (tx) => {
    const sale = await tx.pos_sales.findFirst({
      where: { idPosSale },
      include: { items: true },
    });
    if (!sale || sale.status !== "pending_payment") {
      throw new Error("La venta ya no está pendiente de pago");
    }
    const owned = new Map(
      (
        await tx.products.findMany({
          where: {
            idProduct: { in: sale.items.map((i) => i.productId) },
            providerId: POS_STOCK_PROVIDER_ID,
          },
          select: { idProduct: true },
        })
      ).map((p) => [Number(p.idProduct), true]),
    );

    for (const line of report.lines) {
      const action = decisions.get(line.idPosSaleItem);
      if (!action) continue;
      if (line.issue !== "unavailable" && line.issue !== "no_stock") {
        throw new Error(`La línea «${line.name}» no necesita ajuste.`);
      }
      if (line.locked) {
        throw new Error(
          `«${line.name}» tiene números de serie asignados; cancela la venta y crea una nueva.`,
        );
      }
      const item = sale.items.find(
        (i) => Number(i.idPosSaleItem) === line.idPosSaleItem,
      );
      if (!item) continue;

      if (action === "adjust") {
        if (line.issue !== "no_stock" || !line.canAdjust || !line.available) {
          throw new Error(`No se puede ajustar la cantidad de «${line.name}».`);
        }
        await tx.pos_sale_items.update({
          where: { idPosSaleItem: item.idPosSaleItem },
          data: {
            quantity: line.available,
            lineTotal: new Prisma.Decimal(
              computeLineTotal(Number(item.unitPrice), line.available, Number(item.discountPct)),
            ),
          },
        });
        changes.push({
          name: line.name,
          action: "adjust",
          from: line.quantity,
          to: line.available,
        });
      } else {
        if (owned.get(Number(item.productId))) {
          await releaseOwnLineStock(tx, item, Number(item.quantity), sale.folio);
        }
        await tx.pos_sale_items.delete({ where: { idPosSaleItem: item.idPosSaleItem } });
        changes.push({ name: line.name, action: "remove", quantity: line.quantity });
      }
    }

    if (changes.length === 0) return;
    const left = await tx.pos_sale_items.count({ where: { posSaleId: sale.idPosSale } });
    if (left === 0) {
      throw new Error("La venta se quedaría sin productos. Cancélala desde el historial.");
    }
    const { oldTotal, total } = await recalcSaleTotals(tx, sale.idPosSale);
    await tx.pos_sale_events.create({
      data: {
        posSaleId: sale.idPosSale,
        userId,
        eventType: "payment_link_adjusted",
        payload: { oldTotal, newTotal: total, changes } as Prisma.InputJsonValue,
      },
    });
  });

  if (changes.length > 0) invalidatePosSearchCatalog();
}

/**
 * Actualiza la venta pendiente a los precios de catálogo vigentes (solo líneas con
 * `price_changed`) y recalcula subtotal, descuento, total y el pago por link.
 * Conserva envío/otros cargos y deja evento de auditoría.
 */
export async function repriceSaleToCurrent(
  idPosSale: number,
  report: RevalReport,
  userId: number,
): Promise<void> {
  const changed = report.lines.filter((l) => l.issue === "price_changed");
  if (changed.length === 0) return;

  await prisma.$transaction(async (tx) => {
    const sale = await tx.pos_sales.findFirst({
      where: { idPosSale },
      include: { items: true, payments: true },
    });
    if (!sale || sale.status !== "pending_payment") {
      throw new Error("La venta ya no está pendiente de pago");
    }
    const oldTotal = Number(sale.total);
    const extras = roundMoney(
      oldTotal - (Number(sale.subtotal) - Number(sale.discountTotal)),
    );

    for (const line of changed) {
      const item = sale.items.find(
        (i) => Number(i.idPosSaleItem) === line.idPosSaleItem,
      );
      if (!item || line.newPrice == null) continue;
      await tx.pos_sale_items.update({
        where: { idPosSaleItem: item.idPosSaleItem },
        data: {
          unitPrice: new Prisma.Decimal(line.newPrice),
          catalogPriceUnit: new Prisma.Decimal(line.newPrice),
          lineTotal: new Prisma.Decimal(
            computeLineTotal(line.newPrice, Number(item.quantity), Number(item.discountPct)),
          ),
        },
      });
    }

    const fresh = await tx.pos_sale_items.findMany({ where: { posSaleId: sale.idPosSale } });
    let subtotal = 0;
    let discountTotal = 0;
    for (const it of fresh) {
      const base = roundMoney(Number(it.unitPrice) * Number(it.quantity));
      subtotal = roundMoney(subtotal + base);
      discountTotal = roundMoney(discountTotal + (base - Number(it.lineTotal)));
    }
    const total = roundMoney(subtotal - discountTotal + extras);

    await tx.pos_sales.update({
      where: { idPosSale: sale.idPosSale },
      data: {
        subtotal: new Prisma.Decimal(subtotal),
        discountTotal: new Prisma.Decimal(discountTotal),
        total: new Prisma.Decimal(total),
      },
    });
    // La venta por link tiene un único pago por el total.
    if (sale.payments.length === 1) {
      await tx.pos_payments.update({
        where: { idPosPayment: sale.payments[0]!.idPosPayment },
        data: { amount: new Prisma.Decimal(total) },
      });
    }
    await tx.pos_sale_events.create({
      data: {
        posSaleId: sale.idPosSale,
        userId,
        eventType: "payment_link_repriced",
        payload: {
          oldTotal,
          newTotal: total,
          lines: changed.map((l) => ({
            name: l.name,
            oldPrice: l.oldPrice,
            newPrice: l.newPrice,
            quantity: l.quantity,
          })),
        } as Prisma.InputJsonValue,
      },
    });
  });
}
