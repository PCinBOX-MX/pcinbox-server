-- Rol "cashier": cajero del POS (ve solo su propio historial de cobros).
ALTER TABLE `users`
  MODIFY COLUMN `role` ENUM('customer', 'provider', 'admin', 'support', 'cashier') NOT NULL DEFAULT 'customer';
