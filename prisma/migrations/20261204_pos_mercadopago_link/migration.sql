-- POS: link de pago Mercado Pago como método de pago de ventas pendientes
ALTER TABLE `pos_payments`
  MODIFY COLUMN `method` ENUM(
    'efectivo_sucursal',
    'tarjeta_sucursal',
    'tarjeta_credito_sucursal',
    'tarjeta_debito_sucursal',
    'transferencia_bancaria',
    'openpay_link',
    'mercadopago_link',
    'otro'
  ) NOT NULL;

ALTER TABLE `pos_sales`
  ADD COLUMN `paymentLinkExpiresAt` DATETIME NULL AFTER `paymentLinkUrl`;

-- Motivo legible del último rechazo de un link de pago
ALTER TABLE `link_pagos`
  ADD COLUMN `failureReason` VARCHAR(500) NULL;

-- Detalle de cómo pagó el cliente (tarjeta/marca/últimos 4, saldo, transferencia, efectivo)
ALTER TABLE `link_pagos`
  ADD COLUMN `payMethodDetail` VARCHAR(255) NULL;
