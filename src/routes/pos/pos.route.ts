import { Router } from "express";
import {
  MiddleAuthRoute,
  MiddlePosRoute,
  MiddlePosCashierBlockedRoute,
} from "../../middleware/index.middleware";
import {
  addPosCashMovement,
  cancelPosSale,
  closePosCash,
  completePosSaleByPaymentLink,
  checkPosPaymentLinkRegeneration,
  createPosSale,
  getPosCashSessionById,
  getPosCashStatus,
  getPosProductCosts,
  getPosProductsState,
  getPosQuoteByNumber,
  getPosSaleByFolio,
  getPosSaleById,
  getPosSaleTicket,
  getPosSaleWarrantySheet,
  getPosSerial,
  listInventoryMovements,
  listPosCashiers,
  listPosBranches,
  listPosCashSessionMovements,
  listPosCashSessions,
  listPosSales,
  markPosSerialRma,
  openPosCash,
  registerPosSerial,
  regeneratePosPaymentLink,
  searchPosCustomers,
  searchPosProductsHandler,
  searchPosSerials,
  updatePosProductSerialConfig,
} from "../../controllers/pos/pos.controller";
import {
  listPosPaymentLinks,
  checkPosLinkConsistency,
  refreshPosPaymentLink,
  syncPosPaymentLinks,
} from "../../controllers/pos/posPaymentLinks.controller";
import { registerPosChargeback } from "../../controllers/pos/posChargeback.controller";
import { getReservationForPos } from "../../controllers/reservas/reservas.controller";

const router = Router();

// Callback servidor-a-servidor (pasarela) — antes del middleware de sesión.
router.post("/internal/completeByLink", completePosSaleByPaymentLink);
router.post("/internal/chargeback", registerPosChargeback);

router.use(MiddleAuthRoute, MiddlePosRoute);

router.get("/branches", listPosBranches);
router.get("/cashiers", listPosCashiers);
router.get("/products/search", searchPosProductsHandler);
router.get("/products/costs", getPosProductCosts);
router.get("/products/state", getPosProductsState);
router.get("/quotes/:quoteNumber", getPosQuoteByNumber);
router.get("/reservations/:reference", getReservationForPos);
router.get("/sales/folio/:folio", getPosSaleByFolio);
router.post("/products/:productId/serial-config", updatePosProductSerialConfig);
router.get("/customers/search", searchPosCustomers);
router.post("/sales", createPosSale);
router.get("/sales", listPosSales);
router.get("/sales/:id", getPosSaleById);
router.get("/sales/:id/ticket", getPosSaleTicket);
router.get("/sales/:id/warranty", getPosSaleWarrantySheet);
router.post("/sales/:id/cancel", cancelPosSale);
router.post("/sales/:id/payment-link", regeneratePosPaymentLink);
router.get("/sales/:id/payment-link/check", checkPosPaymentLinkRegeneration);
router.post("/sales/:id/payment-link/refresh", refreshPosPaymentLink);
router.get("/payment-links", listPosPaymentLinks);
router.get("/payment-links/consistency", checkPosLinkConsistency);
router.post("/payment-links/sync", syncPosPaymentLinks);

router.get("/cash/status", getPosCashStatus);
router.post("/cash/open", openPosCash);
router.post("/cash/movements", MiddlePosCashierBlockedRoute, addPosCashMovement);
router.post("/cash/close", closePosCash);
router.get("/cash/sessions", listPosCashSessions);
router.get("/cash/sessions/:id/movements", listPosCashSessionMovements);
router.get("/cash/sessions/:id", getPosCashSessionById);

router.get("/inventory/movements", listInventoryMovements);

router.get("/serials/search", searchPosSerials);
router.get("/serials/:serial", getPosSerial);
router.post("/serials", registerPosSerial);
router.post("/serials/rma", markPosSerialRma);

export default router;
