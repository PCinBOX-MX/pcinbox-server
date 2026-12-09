import { NextFunction, Request, Response, Router } from "express";
import multer from "multer";
import {
  createQuote,
  createAdminQuote,
  archiveAdminQuote,
  getAdminQuoteImport,
  getAdminQuoteProductAvailability,
  getAdminQuoteCostSummary,
  listAdminQuotes,
  markAdminQuoteImported,
  searchAdminQuoteProducts,
  streamAdminQuote,
  unlinkAdminQuoteImport,
} from "../../controllers/cotizaciones/cotizaciones.controller";
import {
  addAdminQuoteCartLine,
  clearAdminQuoteCart,
  getAdminQuoteCart,
  removeAdminQuoteCartLine,
  replaceAdminQuoteCart,
  mergeAdminQuoteCart,
  syncAdminQuoteCartLive,
  updateAdminQuoteCartQuantity,
} from "../../controllers/cotizaciones/adminQuoteCart.controller";
import {
  MiddleAuthRoute,
  MiddleQuotesRoute,
  MiddleAdminOnlyRoute,
} from "../../middleware/index.middleware";
import {
  createTemporaryQuoteName,
  ensureQuoteStorage,
  getQuoteTempDirectory,
  MAX_QUOTE_FILE_SIZE,
} from "../../services/quoteStorage.service";

const router = Router();

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => {
      void ensureQuoteStorage()
        .then(() => callback(null, getQuoteTempDirectory()))
        .catch((error) => callback(error, ""));
    },
    filename: (_req, _file, callback) =>
      callback(null, createTemporaryQuoteName()),
  }),
  limits: {
    files: 1,
    fileSize: MAX_QUOTE_FILE_SIZE,
    fieldSize: 64 * 1024,
    fields: 10,
  },
  fileFilter: (_req, file, callback) => {
    if (file.mimetype !== "application/pdf") {
      callback(new Error("Solo se permiten archivos PDF"));
      return;
    }
    callback(null, true);
  },
});

const uploadQuotePdf = (req: Request, res: Response, next: NextFunction) => {
  upload.single("file")(req, res, (error: unknown) => {
    if (!error) {
      next();
      return;
    }

    const isLimit = error instanceof multer.MulterError;
    res.status(400).json({
      ok: false,
      message: isLimit
        ? "El PDF excede el límite permitido o la solicitud es inválida"
        : error instanceof Error
          ? error.message
          : "No fue posible recibir el PDF",
    });
  });
};

router.post("/", MiddleAuthRoute, uploadQuotePdf, createQuote);
router.get(
  "/admin/products/search",
  MiddleAuthRoute,
  MiddleQuotesRoute,
  searchAdminQuoteProducts,
);
router.get(
  "/admin/products/availability",
  MiddleAuthRoute,
  MiddleQuotesRoute,
  getAdminQuoteProductAvailability,
);
router.get(
  "/admin/import/:quoteNumber",
  MiddleAuthRoute,
  MiddleQuotesRoute,
  getAdminQuoteImport,
);
router.post(
  "/admin/import/:quoteNumber",
  MiddleAuthRoute,
  MiddleQuotesRoute,
  markAdminQuoteImported,
);
router.post(
  "/admin/import/:quoteNumber/unlink",
  MiddleAuthRoute,
  MiddleQuotesRoute,
  unlinkAdminQuoteImport,
);
router.get("/admin/cart", MiddleAuthRoute, MiddleQuotesRoute, getAdminQuoteCart);
router.post(
  "/admin/cart/replace",
  MiddleAuthRoute,
  MiddleQuotesRoute,
  replaceAdminQuoteCart,
);
router.post(
  "/admin/cart/merge",
  MiddleAuthRoute,
  MiddleQuotesRoute,
  mergeAdminQuoteCart,
);
router.post(
  "/admin/cart/live",
  MiddleAuthRoute,
  MiddleQuotesRoute,
  syncAdminQuoteCartLive,
);
router.post(
  "/admin/cart/lines",
  MiddleAuthRoute,
  MiddleQuotesRoute,
  addAdminQuoteCartLine,
);
router.post(
  "/admin/cart/lines/quantity",
  MiddleAuthRoute,
  MiddleQuotesRoute,
  updateAdminQuoteCartQuantity,
);
router.delete(
  "/admin/cart/lines/:idProduct",
  MiddleAuthRoute,
  MiddleQuotesRoute,
  removeAdminQuoteCartLine,
);
router.delete("/admin/cart", MiddleAuthRoute, MiddleQuotesRoute, clearAdminQuoteCart);
router.post(
  "/admin",
  MiddleAuthRoute,
  MiddleQuotesRoute,
  uploadQuotePdf,
  createAdminQuote,
);
router.get("/admin", MiddleAuthRoute, MiddleQuotesRoute, listAdminQuotes);
router.get(
  "/admin/:id/cost-summary",
  MiddleAuthRoute,
  MiddleQuotesRoute,
  getAdminQuoteCostSummary,
);
router.get(
  "/admin/:id/content",
  MiddleAuthRoute,
  MiddleQuotesRoute,
  streamAdminQuote,
);
router.delete(
  "/admin/:id",
  MiddleAuthRoute,
  MiddleAdminOnlyRoute,
  archiveAdminQuote,
);

export default router;
